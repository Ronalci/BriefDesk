import { Domain, EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk';
import { normalizeConversationMode, normalizeConversationName } from '../connection-display.mjs';
import { writeMediaAttachment } from '../db/vault.mjs';
import { createFeishuDocumentTitleResolver } from '../feishu-documents.mjs';
import { feishuClient } from '../feishu.mjs';
import {
  DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
  extractAttachmentText,
  isCandidateParseableAttachment,
} from '../lib/attachment-parser.mjs';

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractPostContent(postBody) {
  if (!postBody || typeof postBody !== 'object') return { text: '', attachments: [] };
  const localized =
    postBody.zh_cn ||
    postBody.en_us ||
    postBody.ja_jp ||
    (Array.isArray(postBody.content) ? postBody : Object.values(postBody).find((v) => v && Array.isArray(v.content)));
  if (!localized || typeof localized !== 'object') return { text: '', attachments: [] };

  const lines = [];
  const attachments = [];
  if (localized.title) lines.push(String(localized.title).trim());
  for (const paragraph of localized.content || []) {
    if (!Array.isArray(paragraph)) continue;
    const parts = [];
    for (const el of paragraph) {
      if (!el || typeof el !== 'object') continue;
      if (el.tag === 'text' && el.text) parts.push(el.text);
      else if (el.tag === 'a') parts.push(el.text ? `${el.text} (${el.href || ''})` : el.href || '');
      else if (el.tag === 'at') parts.push(`@${el.user_name || el.user_id || '成员'}`);
      else if (el.tag === 'img') {
        parts.push('[图片]');
        attachments.push({
          filename: '',
          contentType: 'image',
          imageKey: el.image_key || el.imageKey || null,
          parsed: false,
          status: 'unparsed',
          reason: 'feishu_binary_or_media_not_auto_parsed',
        });
      } else if (el.tag === 'media') {
        parts.push('[视频]');
        attachments.push({
          filename: el.file_name || el.fileName || '',
          contentType: 'video',
          fileKey: el.file_key || el.fileKey || null,
          imageKey: el.image_key || el.imageKey || null,
          parsed: false,
          status: 'unparsed',
          reason: 'feishu_binary_or_media_not_auto_parsed',
        });
      } else if (el.tag === 'file') {
        const filename = el.file_name || el.fileName || '';
        parts.push(filename ? `[文件: ${filename}]` : '[文件]');
        attachments.push({
          filename,
          contentType: 'file',
          fileKey: el.file_key || el.fileKey || null,
          parsed: false,
          status: 'unparsed',
          reason: 'feishu_binary_or_media_not_auto_parsed',
        });
      }
    }
    const line = parts.join('').trim();
    if (line) lines.push(line);
  }
  return { text: lines.join('\n').trim(), attachments };
}

export function extractFeishuMessageText(message) {
  const msgType = message?.msg_type || message?.message_type || 'text';
  const rawContent = message?.body?.content ?? message?.content ?? '';
  const parsed = parseJsonSafe(rawContent);
  const attachments = [];
  let text = '';

  if (msgType === 'text') {
    text = typeof parsed?.text === 'string' ? parsed.text : String(rawContent || '');
    for (const mention of message?.mentions || []) {
      if (mention?.key && mention?.name) {
        text = text.replaceAll(mention.key, `@${mention.name}`);
      }
    }
  } else if (msgType === 'post') {
    const post = extractPostContent(parsed);
    text = post.text;
    attachments.push(...post.attachments);
  } else if (msgType === 'file' || msgType === 'image' || msgType === 'audio' || msgType === 'media' || msgType === 'sticker') {
    const filename = parsed?.file_name || parsed?.name || '';
    attachments.push({
      filename,
      contentType: msgType,
      fileKey: parsed?.file_key || parsed?.image_key || null,
      parsed: false,
      status: 'unparsed',
      reason: 'feishu_binary_or_media_not_auto_parsed',
    });
    const labelMap = { file: '文件', image: '图片', audio: '语音', media: '视频', sticker: '表情' };
    text = filename
      ? `[飞书${labelMap[msgType] || msgType}: ${filename}]`
      : `[飞书${labelMap[msgType] || msgType}]`;
  } else if (msgType === 'interactive') {
    const title = parsed?.header?.title?.content || parsed?.title || '';
    text = title ? `[卡片] ${title}` : '[飞书卡片消息]';
  } else if (msgType === 'share_chat') {
    text = parsed?.chat_name ? `[分享群聊] ${parsed.chat_name}` : '[飞书分享群聊]';
  } else {
    text = parsed?.text || parsed?.title || `[飞书 ${msgType} 消息]`;
  }

  return {
    msgType,
    text: String(text || '').trim(),
    attachments,
  };
}

export function normalizeFeishuSender(rawItem, { defaultTenantKey = '', userProfile = null } = {}) {
  const sender = rawItem?.sender || {};
  const senderType = sender.sender_type || 'user';
  const tenantKey = rawItem?.tenant_key || sender.tenant_key || defaultTenantKey || '';

  const openId =
    sender.sender_id?.open_id ||
    (sender.id_type === 'open_id' ? sender.id : null) ||
    (!sender.id_type && sender.id ? sender.id : null) ||
    userProfile?.open_id ||
    null;
  const unionId =
    sender.sender_id?.union_id ||
    (sender.id_type === 'union_id' ? sender.id : null) ||
    userProfile?.union_id ||
    null;
  const userId =
    sender.sender_id?.user_id ||
    (sender.id_type === 'user_id' ? sender.id : null) ||
    userProfile?.user_id ||
    null;

  const nativeId = openId || userId || unionId || sender.open_bot_id || sender.id || 'unknown';
  const displayName =
    userProfile?.name ||
    sender.sender_name ||
    sender.sender_i18n_names?.zh_cn ||
    sender.sender_i18n_names?.en_us ||
    '';

  const attrs = [];
  if (unionId) {
    attrs.push({ type: 'union_id', rawValue: unionId, authority: 'authoritative', source: 'feishu' });
  }
  if (userId) {
    attrs.push({ type: 'user_id', rawValue: userId, authority: 'authoritative', source: 'feishu' });
  }
  if (openId) {
    attrs.push({ type: 'open_id', rawValue: openId, authority: 'authoritative', source: 'feishu' });
  }
  if (userProfile) {
    for (const emailVal of [userProfile.enterprise_email, userProfile.email]) {
      if (emailVal) {
        attrs.push({ type: 'email', rawValue: emailVal, authority: 'authoritative', source: 'feishu_contact' });
      }
    }
    if (userProfile.mobile) {
      attrs.push({ type: 'phone', rawValue: userProfile.mobile, authority: 'authoritative', source: 'feishu_contact' });
    }
    if (userProfile.name) {
      attrs.push({ type: 'name', rawValue: userProfile.name, authority: 'authoritative', source: 'feishu_contact' });
    }
    if (userProfile.en_name) {
      attrs.push({ type: 'en_name', rawValue: userProfile.en_name, authority: 'authoritative', source: 'feishu_contact' });
    }
    if (userProfile.job_title) {
      attrs.push({ type: 'title', rawValue: userProfile.job_title, authority: 'authoritative', source: 'feishu_contact' });
    }
  } else if (displayName) {
    attrs.push({ type: 'name', rawValue: displayName, authority: 'observed', source: 'feishu_message' });
  }

  return {
    channel: 'feishu',
    tenantKey,
    nativeId,
    displayName: displayName || nativeId,
    senderType,
    attrs,
  };
}

function normalizeChatsConfig(chats) {
  const map = new Map();
  const entries =
    chats instanceof Map
      ? [...chats.entries()]
      : Array.isArray(chats)
        ? chats.map((c) => [c.chatId, c])
        : Object.entries(chats || {});

  for (const [chatId, cfg] of entries) {
    if (!chatId || !cfg) continue;
    map.set(chatId, {
      chatId,
      connectionId: cfg.connectionId || `conn_feishu_${chatId}`,
      tenantKey: cfg.tenantKey || '',
      displayName: cfg.displayName || cfg.name || null,
      chatMode: normalizeConversationMode(cfg.chatMode || cfg.chat_mode || cfg.mode) || null,
      projectId: cfg.projectId || null,
      projectName: cfg.projectName || cfg.name || null,
      sinceMs: cfg.sinceMs ?? (cfg.since ? Date.parse(cfg.since) : 0),
      lookbackDays: cfg.lookbackDays ?? 7,
      historyInvisibleBeforeMs: cfg.historyInvisibleBeforeMs ?? null,
      allowedScope: cfg.allowedScope || 'default',
    });
  }
  return map;
}

export function createFeishuCollector({
  store,
  client = null,
  appId = null,
  appSecret = null,
  baseUrl = null,
  chats,
  overlapMs = 5 * 60_000,
  resolveUserProfile = null,
  autoFetchUserInfo = false,
  downloadAttachment = null,
  parseAttachments = false,
  now = () => Date.now(),
  wsClientFactory = null,
} = {}) {
  if (!store) throw new Error('store is required');
  const feishu = client || feishuClient({ appId, appSecret, ...(baseUrl ? { baseUrl } : {}) });
  const chatConfigs = normalizeChatsConfig(chats);
  const profileCache = new Map();
  const chatMetadataCache = new Map();
  const documentTitles = createFeishuDocumentTitleResolver({ vaultDir: store.vaultDir, now });
  const activeRealtimeIds = new Set();
  let wsClient = null;
  let realtimeState = 'idle'; // idle | connecting | connected | stopped | error
  let realtimeStartedAt = null;
  let realtimeLastEventAt = null;
  let realtimeLastError = null;

  function buildConnectionObj(chat) {
    return {
      id: chat.connectionId,
      channel: 'feishu',
      tenantKey: chat.tenantKey,
      displayName: chat.displayName || chat.connectionId,
      scope: { chatId: chat.chatId, sinceMs: chat.sinceMs, lookbackDays: chat.lookbackDays },
    };
  }

  function buildProjectObj(chat) {
    if (!chat.projectId) return null;
    return {
      id: chat.projectId,
      name: chat.projectName || chat.displayName || chat.chatId,
    };
  }

  function persistChatName(chat) {
    if ((!chat.chatName && !chat.chatMode) || typeof store.rememberConversationName !== 'function') return;
    try {
      store.rememberConversationName({
        connectionId: chat.connectionId,
        channel: 'feishu',
        conversationId: chat.chatId,
        displayName: chat.chatName,
        chatMode: chat.chatMode,
      });
    } catch {
      // Message sync still succeeds if the optional label cache cannot be written.
    }
  }

  async function resolveChatContext(chat) {
    const configuredName = normalizeConversationName(chat.displayName, [chat.chatId]);
    const cached = chatMetadataCache.get(chat.chatId);
    const cachedUsable = cached && (!cached.retryAfter || cached.retryAfter > Date.now());
    if (cachedUsable) {
      chat.chatName = configuredName || cached.name || null;
      chat.chatMode = chat.chatMode || cached.mode || null;
      return chat;
    }
    if (configuredName && chat.chatMode) {
      chat.chatName = configuredName;
      return chat;
    }
    if (cached) chatMetadataCache.delete(chat.chatId);
    if (typeof feishu.getChatInfo !== 'function') {
      chat.chatName = configuredName || chat.chatName || null;
      return chat;
    }
    try {
      const info = await feishu.getChatInfo(chat.chatId);
      const name = normalizeConversationName(
        info?.name || info?.chat_name || info?.chatName,
        [chat.chatId],
      );
      const mode = normalizeConversationMode(info?.chat_mode || info?.chat_type || info?.chatMode);
      chatMetadataCache.set(chat.chatId, { name: name || null, mode: mode || null });
      chat.chatName = configuredName || name || null;
      chat.chatMode = mode || chat.chatMode || null;
      persistChatName(chat);
    } catch (error) {
      chat.chatName = configuredName || chat.chatName || null;
      if (error?.code === 99991672 || error?.status === 403 || error?.status === 404) {
        chatMetadataCache.set(chat.chatId, {
          name: chat.chatName,
          mode: chat.chatMode || null,
          retryAfter: Date.now() + 5 * 60_000,
        });
      }
    }
    return chat;
  }

  async function lookupUserProfile(rawItem, chat) {
    const sender = rawItem?.sender || {};
    const senderType = sender.sender_type || 'user';
    if (senderType !== 'user') return null;

    const openId =
      sender.sender_id?.open_id ||
      (sender.id_type === 'open_id' ? sender.id : null) ||
      (!sender.id_type && sender.id ? sender.id : null) ||
      null;
    const userId =
      sender.sender_id?.user_id ||
      (sender.id_type === 'user_id' ? sender.id : null) ||
      null;
    const unionId =
      sender.sender_id?.union_id ||
      (sender.id_type === 'union_id' ? sender.id : null) ||
      null;
    const tenantKey = rawItem?.tenant_key || sender.tenant_key || chat.tenantKey || '';
    const cacheKey = `${tenantKey}:${openId || userId || unionId || ''}`;
    if (!openId && !userId && !unionId) return null;
    if (profileCache.has(cacheKey)) return profileCache.get(cacheKey);

    let profile = null;
    if (typeof resolveUserProfile === 'function') {
      profile = await resolveUserProfile({ openId, userId, unionId, tenantKey, senderType });
    } else if (autoFetchUserInfo && openId && typeof feishu.getUserInfo === 'function') {
      profile = await feishu.getUserInfo(openId, 'open_id');
    }
    profileCache.set(cacheKey, profile || null);
    return profile || null;
  }

  async function buildSourceFromMessage(rawItem, chat) {
    const msg = rawItem?.message || rawItem;
    const messageId = msg?.message_id;
    if (!messageId) return null;

    const userProfile = await lookupUserProfile(rawItem, chat);
    const sender = normalizeFeishuSender(rawItem, { defaultTenantKey: chat.tenantKey, userProfile });
    const extracted = extractFeishuMessageText(msg);
    const createTimeMs = Number(msg.create_time);
    const occurredAt = Number.isFinite(createTimeMs) && createTimeMs > 0
      ? new Date(createTimeMs).toISOString()
      : new Date(now()).toISOString();
    const isUpdated = Boolean(msg.updated) || (Boolean(msg.update_time) && msg.update_time !== msg.create_time);
    if (!msg.deleted) {
      await documentTitles.resolveLinks({
        connectionId: chat.connectionId,
        text: extracted.text,
        client: feishu,
      });
    }

    const parsedAttachmentTexts = [];
    const shouldTryAttachments =
      !msg.deleted &&
      extracted.attachments.length > 0 &&
      (typeof downloadAttachment === 'function' ||
        (parseAttachments && typeof feishu.downloadMessageResource === 'function'));

    if (shouldTryAttachments) {
      for (const att of extracted.attachments) {
        if (att.parsed || !att.fileKey) continue;
        if (att.contentType !== 'file' && !isCandidateParseableAttachment(att.filename, att.contentType)) {
          continue;
        }
        try {
          const downloaded =
            typeof downloadAttachment === 'function'
              ? await downloadAttachment({ messageId, chatId: msg.chat_id || chat.chatId, attachment: att })
              : await feishu.downloadMessageResource(messageId, att.fileKey, 'file');
          const buf = Buffer.isBuffer(downloaded)
            ? downloaded
            : Buffer.isBuffer(downloaded?.buffer)
              ? downloaded.buffer
              : null;
          if (!buf || buf.length === 0) continue;

          if (store.vaultDir) {
            const stored = await writeMediaAttachment(store.vaultDir, {
              channel: 'feishu',
              scopeId: msg.chat_id || chat.chatId,
              filename: att.filename || `${att.fileKey}.bin`,
              content: buf,
            });
            att.mediaPath = stored.relativePath;
            att.sizeBytes = stored.bytes;
          }

          const parsed = extractAttachmentText({
            buffer: buf,
            filename: att.filename,
            contentType: downloaded?.contentType || '',
            maxTextBytes: DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
          });
          if (parsed.ok) {
            att.parsed = true;
            att.status = 'parsed';
            att.format = parsed.format;
            att.truncated = parsed.truncated;
            att.originalTextBytes = parsed.originalBytes;
            delete att.reason;
            const label = parsed.truncated ? `附件原文(${parsed.format}·保留头尾)` : `附件原文(${parsed.format})`;
            parsedAttachmentTexts.push(`[${label}: ${att.filename || att.fileKey}]\n${parsed.text}`);
          } else {
            att.reason = parsed.reason || att.reason;
          }
        } catch {
          // Keep attachment honestly marked unparsed on download error
        }
      }
    }

    const combinedText = [extracted.text || `[飞书 ${extracted.msgType} 消息]`, ...parsedAttachmentTexts]
      .filter(Boolean)
      .join('\n\n');
    const unparsedAttachments = extracted.attachments.filter((att) => !att.parsed);

    return {
      nativeId: messageId,
      channel: 'feishu',
      occurredAt,
      allowedScope: chat.allowedScope,
      retracted: Boolean(msg.deleted),
      sender,
      text: combinedText,
      metadata: {
        chatId: msg.chat_id || chat.chatId,
        ...(chat.chatName ? { chatName: chat.chatName } : {}),
        ...(chat.chatMode ? { chatMode: chat.chatMode } : {}),
        rootId: msg.root_id || null,
        parentId: msg.parent_id || null,
        threadId: msg.thread_id || null,
        msgType: extracted.msgType,
        createTime: msg.create_time || null,
        updateTime: isUpdated ? (msg.update_time || null) : null,
        updated: isUpdated,
        deleted: Boolean(msg.deleted),
        attachments: extracted.attachments,
        unparsedAttachments,
        hasUnparsedAttachments: unparsedAttachments.length > 0,
      },
    };
  }

  async function backfillChat(chatId, { endMs = now(), sinceMs, overlapMs: overrideOverlapMs } = {}) {
    const chat = chatConfigs.get(chatId);
    if (!chat) {
      throw new Error(`未批准的飞书群: ${chatId}`);
    }

    await resolveChatContext(chat);
    const connection = buildConnectionObj(chat);
    const project = buildProjectObj(chat);
    const prevCursor = store.getSyncCursor(chat.connectionId, chatId);
    const prevState = prevCursor?.parsedValue || null;
    const previousWatermarkMs = prevState?.watermarkMs ?? null;
    const effectiveOverlapMs = overrideOverlapMs ?? overlapMs;
    const windowEndMs = endMs;
    const fallbackStartMs = sinceMs ?? chat.sinceMs ?? (windowEndMs - chat.lookbackDays * 86_400_000);
    const rawStartMs = previousWatermarkMs != null
      ? previousWatermarkMs - effectiveOverlapMs
      : fallbackStartMs;
    const windowStartMs = Math.max(chat.sinceMs || 0, rawStartMs);

    let history;
    try {
      history = await feishu.readHistory(
        chatId,
        { startMs: windowStartMs, endMs: windowEndMs },
        { withSenderName: true },
      );
    } catch (error) {
      const partialPages = error?.partialPagesFetched || 0;
      const isRevoked = Boolean(error?.revoked);
      const coverageStatus = isRevoked ? 'gap' : partialPages > 0 ? 'partial' : 'gap';
      const connectionStatus = isRevoked ? 'revoked' : 'error';

      store.setSyncCursor({
        connection,
        scopeKey: chatId,
        value: {
          ...(prevState || {}),
          chatId,
          watermarkMs: previousWatermarkMs,
          overlapMs: effectiveOverlapMs,
          lastAttemptEndMs: windowEndMs,
          failedWindow: { startMs: windowStartMs, endMs: windowEndMs },
          pagesFetchedBeforeError: partialPages,
          lastError: error instanceof Error ? error.message : String(error),
        },
        coverageStatus,
        connectionStatus,
        nowMs: windowEndMs,
      });

      return {
        ok: false,
        chatId,
        connectionId: chat.connectionId,
        coverageStatus,
        watermarkMs: previousWatermarkMs,
        attemptedWindow: { startMs: windowStartMs, endMs: windowEndMs },
        revoked: isRevoked,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const activeSources = [];
    const deletedItems = [];
    for (const item of history.messages) {
      if (item.deleted) {
        deletedItems.push(item);
      } else {
        const src = await buildSourceFromMessage(item, chat);
        if (src) activeSources.push(src);
      }
    }

    let retractedCount = 0;
    const unseenDeletedSources = [];
    for (const item of deletedItems) {
      const retractRes = store.retractSource({
        connectionId: chat.connectionId,
        nativeId: item.message_id,
        nowMs: windowEndMs,
      });
      if (retractRes.found) {
        retractedCount += retractRes.retractedCount;
      } else {
        const src = await buildSourceFromMessage(item, chat);
        if (src) unseenDeletedSources.push(src);
      }
    }

    const invisibleHistoryGap =
      chat.historyInvisibleBeforeMs != null && windowStartMs < chat.historyInvisibleBeforeMs;
    const coverageStatus = history.partial || invisibleHistoryGap ? 'partial' : 'complete';
    const nextWatermarkMs = previousWatermarkMs != null
      ? Math.max(previousWatermarkMs, windowEndMs)
      : windowEndMs;

    const nextCursorValue = JSON.stringify({
      chatId,
      watermarkMs: nextWatermarkMs,
      overlapMs: effectiveOverlapMs,
      lastWindowStartMs: windowStartMs,
      lastWindowEndMs: windowEndMs,
      pagesFetched: history.pagesFetched ?? 1,
      fetchedCount: history.messages.length,
      ...(invisibleHistoryGap ? { invisibleBeforeMs: chat.historyInvisibleBeforeMs } : {}),
    });

    const ingestResult = await store.ingestSources({
      connection,
      project,
      sources: [...activeSources, ...unseenDeletedSources],
      cursor: {
        scopeKey: chatId,
        value: nextCursorValue,
        coverageStatus,
      },
      enqueueIfAllDuplicate: false,
      nowMs: windowEndMs,
    });
    persistChatName(chat);

    const createdCount = ingestResult.sources.filter((s) => s.created).length;
    const deduplicatedCount = ingestResult.sources.length - createdCount;

    return {
      ok: true,
      chatId,
      connectionId: chat.connectionId,
      coverageStatus,
      watermarkMs: nextWatermarkMs,
      window: { startMs: windowStartMs, endMs: windowEndMs },
      pagesFetched: history.pagesFetched ?? 1,
      fetchedCount: history.messages.length,
      createdCount,
      deduplicatedCount,
      retractedCount: retractedCount + unseenDeletedSources.length,
      ingestResult,
    };
  }

  async function handleRealtimeEvent(rawEvent) {
    const event = rawEvent?.event ?? rawEvent;
    if (!event) return { ignored: true, reason: 'empty_event' };

    // Handle recall payload if dispatched here
    if (event.event_type === 'im.message.recalled_v1' || event.recall_time) {
      return handleRecallEvent(event);
    }

    const message = event.message;
    const chatId = message?.chat_id;
    const messageId = message?.message_id;
    if (!chatId || !messageId) return { ignored: true, reason: 'missing_ids' };

    const chat = chatConfigs.get(chatId);
    if (!chat) return { ignored: true, reason: 'unapproved_chat' };
    if (activeRealtimeIds.has(messageId)) return { ignored: true, reason: 'in_flight_duplicate' };

    activeRealtimeIds.add(messageId);
    try {
      await resolveChatContext(chat);
      const src = await buildSourceFromMessage(event, chat);
      if (!src) return { ignored: true, reason: 'unparseable_message' };

      // Do NOT advance historical sync_cursor watermark on live events so reconnect backfill still closes offline gaps
      const ingestResult = await store.ingestSources({
        connection: buildConnectionObj(chat),
        project: buildProjectObj(chat),
        sources: [src],
        cursor: null,
        enqueueIfAllDuplicate: false,
        nowMs: Number(message.create_time) || now(),
      });
      persistChatName(chat);

      const created = ingestResult.sources[0]?.created ?? false;
      return {
        ok: true,
        chatId,
        messageId,
        created,
        deduplicated: !created,
        ingestResult,
      };
    } finally {
      activeRealtimeIds.delete(messageId);
    }
  }

  function handleRecallEvent(rawEvent) {
    const event = rawEvent?.event ?? rawEvent;
    const messageId = event?.message_id;
    if (!messageId) return { ignored: true, reason: 'missing_message_id' };

    const targetChats = event.chat_id && chatConfigs.has(event.chat_id)
      ? [chatConfigs.get(event.chat_id)]
      : [...chatConfigs.values()];

    let totalRetracted = 0;
    let totalInvalidated = 0;
    const matchedConnections = [];

    for (const chat of targetChats) {
      const res = store.retractSource({
        connectionId: chat.connectionId,
        nativeId: messageId,
        nowMs: Number(event.recall_time) || now(),
      });
      if (res.found) {
        totalRetracted += res.retractedCount;
        totalInvalidated += res.invalidatedWorkItems;
        matchedConnections.push(chat.connectionId);
      }
    }

    return {
      ok: true,
      messageId,
      retractedCount: totalRetracted,
      invalidatedWorkItems: totalInvalidated,
      matchedConnections,
    };
  }

  async function syncAll(options = {}) {
    const results = [];
    for (const chatId of chatConfigs.keys()) {
      results.push(await backfillChat(chatId, options));
    }
    return results;
  }

  async function startRealtime({
    WSClientClass = WSClient,
    EventDispatcherClass = EventDispatcher,
    backfillOnStart = true,
  } = {}) {
    if (wsClient && realtimeState === 'connected') {
      return { wsClient, eventDispatcher: null, backfillResults: [] };
    }
    realtimeState = 'connecting';
    realtimeLastError = null;

    const eventDispatcher = new EventDispatcherClass({}).register({
      'im.message.receive_v1': (data) => {
        realtimeLastEventAt = new Date(now()).toISOString();
        return handleRealtimeEvent(data);
      },
      'im.message.recalled_v1': (data) => {
        realtimeLastEventAt = new Date(now()).toISOString();
        return handleRecallEvent(data);
      },
    });

    try {
      if (typeof wsClientFactory === 'function') {
        wsClient = await wsClientFactory({ eventDispatcher });
      } else {
        if (!appId || !appSecret) {
          throw new Error('启动飞书长连接需要 appId 和 appSecret');
        }
        const resolvedDomain =
          typeof baseUrl === 'string' && /larksuite\.com/i.test(baseUrl)
            ? Domain.Lark
            : Domain.Feishu;
        wsClient = new WSClientClass({
          appId,
          appSecret,
          domain: resolvedDomain,
          loggerLevel: LoggerLevel.warn,
        });
      }

      await wsClient.start({ eventDispatcher });
      realtimeState = 'connected';
      realtimeStartedAt = new Date(now()).toISOString();
      const backfillResults = backfillOnStart ? await syncAll() : [];
      return { wsClient, eventDispatcher, backfillResults };
    } catch (error) {
      realtimeState = 'error';
      realtimeLastError = error instanceof Error ? error.message : String(error);
      wsClient = null;
      throw error;
    }
  }

  async function stopRealtime() {
    const active = wsClient;
    wsClient = null;
    realtimeState = 'stopped';
    if (active) {
      try {
        if (typeof active.close === 'function') {
          await active.close({ force: true });
        } else if (typeof active.stop === 'function') {
          await active.stop();
        }
      } catch {
        // ignore close errors on shutdown
      }
    }
    return getRealtimeStatus();
  }

  function getRealtimeStatus() {
    return {
      active: realtimeState === 'connected' || realtimeState === 'connecting',
      state: realtimeState,
      startedAt: realtimeStartedAt,
      lastEventAt: realtimeLastEventAt,
      lastError: realtimeLastError,
    };
  }

  return {
    backfillChat,
    syncAll,
    handleRealtimeEvent,
    handleRecallEvent,
    startRealtime,
    stopRealtime,
    getRealtimeStatus,
    getWsClient: () => wsClient,
    getApprovedChats: () => [...chatConfigs.values()],
  };
}
