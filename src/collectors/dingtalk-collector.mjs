import { writeMediaAttachment } from '../db/vault.mjs';
import { createDingTalkStreamConnection, dingtalkClient } from '../dingtalk.mjs';
import {
  DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
  extractAttachmentText,
  isCandidateParseableAttachment,
} from '../lib/attachment-parser.mjs';

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeIdSet(values) {
  if (!values) return null;
  const list = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(/[\n,，;；]+/)
      : [];
  const cleaned = list.map((v) => cleanString(String(v || ''))).filter(Boolean);
  return cleaned.length > 0 ? new Set(cleaned) : null;
}

/**
 * Extract readable text and honest unparsed-attachment metadata from a DingTalk Stream message payload.
 */
export function extractDingTalkMessageText(payload) {
  const msgtype = cleanString(payload?.msgtype || payload?.msgType || 'text').toLowerCase() || 'text';
  const attachments = [];
  const coverageGaps = [];
  let text = '';

  if (msgtype === 'text') {
    text = cleanString(payload?.text?.content || payload?.content?.text || '');
  } else if (msgtype === 'markdown') {
    const title = cleanString(payload?.markdown?.title || payload?.content?.title || '');
    const body = cleanString(payload?.markdown?.text || payload?.content?.text || '');
    text = [title, body].filter(Boolean).join('\n');
  } else if (msgtype === 'richtext') {
    const rich = Array.isArray(payload?.content?.richText) ? payload.content.richText : [];
    const parts = [];
    for (const item of rich) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text.trim());
      } else if (item.type === 'picture' || item.downloadCode) {
        const filename = cleanString(item.fileName || item.name || '');
        const kind = item.type === 'picture' ? 'image' : 'file';
        parts.push(filename ? `[钉钉附件: ${filename}]` : kind === 'image' ? '[图片]' : '[文件]');
        attachments.push({
          filename,
          contentType: kind,
          downloadCode: item.downloadCode || null,
          parsed: false,
          status: 'unparsed',
          reason: 'dingtalk_binary_or_media_not_auto_parsed',
        });
        coverageGaps.push(`未解析钉钉附件: ${filename || kind}`);
      }
    }
    text = parts.join('\n').trim();
  } else if (['picture', 'file', 'audio', 'video'].includes(msgtype)) {
    const content = payload?.content && typeof payload.content === 'object' ? payload.content : {};
    const filename = cleanString(content.fileName || content.name || '');
    const labelMap = { picture: '图片', file: '文件', audio: '语音', video: '视频' };
    attachments.push({
      filename,
      contentType: msgtype === 'picture' ? 'image' : msgtype,
      downloadCode: content.downloadCode || null,
      parsed: false,
      status: 'unparsed',
      reason: 'dingtalk_binary_or_media_not_auto_parsed',
    });
    coverageGaps.push(`未解析钉钉${labelMap[msgtype] || msgtype}${filename ? `: ${filename}` : ''}`);
    text = filename ? `[钉钉${labelMap[msgtype] || msgtype}: ${filename}]` : `[钉钉${labelMap[msgtype] || msgtype}]`;
  } else {
    text = cleanString(payload?.text?.content || payload?.content?.text || `[钉钉 ${msgtype} 消息]`);
  }

  if (Array.isArray(payload?.atUsers) && payload.atUsers.length > 0 && text) {
    // Preserve readable text without altering verbatim body; mentions are also kept in metadata.
  }

  return {
    msgtype,
    text: text.trim(),
    attachments,
    coverageGaps,
  };
}

export function normalizeDingTalkSender(payload, { defaultTenantKey = '' } = {}) {
  const staffId = cleanString(payload?.senderStaffId);
  const dingtalkId = cleanString(payload?.senderId);
  const unionId = cleanString(payload?.senderUnionId);
  const displayName = cleanString(payload?.senderNick) || staffId || dingtalkId || '未知成员';
  const tenantKey = cleanString(payload?.senderCorpId || payload?.chatbotCorpId || defaultTenantKey);
  const nativeId = staffId || dingtalkId || unionId || 'unknown';

  const attrs = [];
  if (staffId) {
    attrs.push({ type: 'dingtalk_staff_id', rawValue: staffId, authority: 'authoritative', source: 'dingtalk' });
  }
  if (unionId) {
    attrs.push({ type: 'union_id', rawValue: unionId, authority: 'authoritative', source: 'dingtalk' });
  }
  if (dingtalkId && dingtalkId !== staffId) {
    attrs.push({ type: 'dingtalk_id', rawValue: dingtalkId, authority: 'authoritative', source: 'dingtalk' });
  }

  return {
    channel: 'dingtalk',
    tenantKey,
    nativeId,
    displayName,
    kind: payload?.isAdmin === undefined && !staffId && !dingtalkId ? 'bot' : 'person',
    attrs,
  };
}

/**
 * Read-only DingTalk Stream Mode Collector.
 * Receives real-time group & direct robot messages over DingTalk Stream WebSocket
 * with zero public webhook endpoint required.
 */
export function createDingTalkCollector({
  store,
  connectionConfig = {},
  client = null,
  streamFactory = null,
  downloadAttachment = null,
  fetchRequest = fetch,
  WebSocketImpl = globalThis.WebSocket,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('store is required');

  const connectionId = connectionConfig.id || 'conn_dingtalk_default';
  const displayName = cleanString(connectionConfig.displayName) || '钉钉 Stream';
  const auth = connectionConfig.auth || connectionConfig.credential || {};
  const clientId = cleanString(auth.clientId || connectionConfig.clientId);
  const clientSecret = cleanString(auth.clientSecret || connectionConfig.clientSecret);
  const apiOrigin = cleanString(auth.apiOrigin || auth.baseUrl || connectionConfig.apiOrigin);
  const tenantKey = cleanString(connectionConfig.tenantKey || auth.corpId || connectionConfig.scope?.corpId);
  const allowedScope = cleanString(connectionConfig.allowedScope || connectionConfig.scope?.allowedScope) || 'default';
  const approvedConversationIds = normalizeIdSet(
    connectionConfig.conversationIds ?? connectionConfig.scope?.conversationIds,
  );
  const activeMessageIds = new Set();

  const resolvedClient =
    client ||
    dingtalkClient({
      clientId,
      clientSecret,
      ...(apiOrigin ? { apiOrigin } : {}),
      fetchRequest,
      sleep,
      now,
    });

  let streamConn = null;
  let lastStreamStatus = {
    active: false,
    state: 'idle',
    startedAt: null,
    lastEventAt: null,
    lastPingAt: null,
    lastError: null,
    reconnectAttempt: 0,
  };

  function buildConnectionObj() {
    return {
      id: connectionId,
      channel: 'dingtalk',
      tenantKey,
      displayName,
      scope: {
        ...(connectionConfig.scope || {}),
        provider: 'dingtalk',
        realtime: connectionConfig.scope?.realtime !== false,
      },
    };
  }

  function buildProjectObj(payload) {
    const projectName =
      cleanString(connectionConfig.projectName || connectionConfig.scope?.defaultProjectName) ||
      cleanString(payload?.conversationTitle) ||
      displayName;
    if (!projectName) return null;
    const convId = cleanString(payload?.conversationId) || 'default';
    return {
      id: connectionConfig.projectId || `proj_dt_${connectionId}_${convId.slice(0, 16)}`,
      name: projectName,
    };
  }

  async function handleStreamMessage(payload) {
    if (!payload || typeof payload !== 'object') {
      return { ignored: true, reason: 'empty_payload' };
    }

    const msgId = cleanString(payload.msgId || payload.messageId);
    const conversationId = cleanString(payload.conversationId);
    if (!msgId || !conversationId) {
      return { ignored: true, reason: 'missing_ids' };
    }

    if (approvedConversationIds && !approvedConversationIds.has(conversationId)) {
      return { ignored: true, reason: 'unapproved_conversation', conversationId };
    }

    if (activeMessageIds.has(msgId)) {
      return { ignored: true, reason: 'in_flight_duplicate', msgId };
    }

    activeMessageIds.add(msgId);
    try {
      const extracted = extractDingTalkMessageText(payload);
      if (!extracted.text && extracted.attachments.length === 0) {
        return { ignored: true, reason: 'empty_content', msgId };
      }

      const occurredAtMs = Number(payload.createAt) || now();
      const conversationType = String(payload.conversationType || '') === '1' ? 'p2p' : 'group';
      const conversationTitle = cleanString(payload.conversationTitle) || null;
      const sender = normalizeDingTalkSender(payload, { defaultTenantKey: tenantKey });

      const parsedAttachmentTexts = [];
      const finalCoverageGaps = [];
      if (typeof downloadAttachment === 'function' && extracted.attachments.length > 0) {
        for (const att of extracted.attachments) {
          if (att.parsed || !att.downloadCode || !isCandidateParseableAttachment(att.filename, att.contentType)) {
            finalCoverageGaps.push(`未解析钉钉附件: ${att.filename || att.contentType}`);
            continue;
          }
          try {
            const downloaded = await downloadAttachment({ msgId, conversationId, attachment: att, payload });
            const buf = Buffer.isBuffer(downloaded)
              ? downloaded
              : Buffer.isBuffer(downloaded?.buffer)
                ? downloaded.buffer
                : null;
            if (!buf || buf.length === 0) {
              finalCoverageGaps.push(`未解析钉钉附件: ${att.filename || att.contentType}`);
              continue;
            }
            if (store.vaultDir) {
              const stored = await writeMediaAttachment(store.vaultDir, {
                channel: 'dingtalk',
                scopeId: conversationId,
                filename: att.filename || `${att.downloadCode}.bin`,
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
              parsedAttachmentTexts.push(`[${label}: ${att.filename || att.downloadCode}]\n${parsed.text}`);
            } else {
              att.reason = parsed.reason || att.reason;
              finalCoverageGaps.push(`未解析钉钉附件: ${att.filename || att.contentType}`);
            }
          } catch {
            finalCoverageGaps.push(`未解析钉钉附件: ${att.filename || att.contentType}`);
          }
        }
      } else {
        finalCoverageGaps.push(...extracted.coverageGaps);
      }

      const combinedText = [extracted.text, ...parsedAttachmentTexts].filter(Boolean).join('\n\n');
      const unparsedAttachments = extracted.attachments.filter((a) => !a.parsed);

      const source = {
        nativeId: msgId,
        version: 1,
        channel: 'dingtalk',
        occurredAt: new Date(occurredAtMs).toISOString(),
        allowedScope,
        sender,
        text: combinedText,
        metadata: {
          conversationId,
          chatId: conversationId,
          chatName: conversationTitle,
          chatMode: conversationType,
          msgType: extracted.msgtype,
          robotCode: cleanString(payload.robotCode) || null,
          isInAtList: Boolean(payload.isInAtList),
          attachments: extracted.attachments,
          unparsedAttachments,
          coverageGaps: finalCoverageGaps,
        },
        rawPayload: payload,
        hasUnparsedAttachments: unparsedAttachments.length > 0,
      };

      const ingestResult = await store.ingestSources({
        connection: buildConnectionObj(),
        project: buildProjectObj(payload),
        sources: [source],
        cursor: {
          scopeKey: conversationId,
          value: JSON.stringify({
            lastMsgId: msgId,
            lastCreateAtMs: occurredAtMs,
            conversationTitle,
            conversationType,
            mode: 'stream',
          }),
          coverageStatus: finalCoverageGaps.length > 0 ? 'partial' : 'complete',
        },
        enqueueIfAllDuplicate: false,
        nowMs: occurredAtMs,
      });

      const created = ingestResult.sources?.[0]?.created ?? false;
      return {
        ok: true,
        conversationId,
        msgId,
        created,
        deduplicated: !created,
        coverageGaps: finalCoverageGaps,
        ingestResult,
      };
    } finally {
      activeMessageIds.delete(msgId);
    }
  }

  async function startRealtime() {
    if (streamConn) {
      const current = streamConn.getStatus?.() || lastStreamStatus;
      if (current.active) return { stream: streamConn, status: current };
    }

    const subscriptions = [
      { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
    ];

    streamConn =
      typeof streamFactory === 'function'
        ? await streamFactory({
            client: resolvedClient,
            subscriptions,
            onCallback: (payload) => handleStreamMessage(payload),
            onStatusChange: (status) => {
              lastStreamStatus = status;
            },
          })
        : createDingTalkStreamConnection({
            client: resolvedClient,
            subscriptions,
            onCallback: (payload) => handleStreamMessage(payload),
            onStatusChange: (status) => {
              lastStreamStatus = status;
            },
            WebSocketImpl,
            sleep,
            now,
          });

    const status = await streamConn.start();
    lastStreamStatus = status;
    return { stream: streamConn, status };
  }

  async function stopRealtime() {
    if (!streamConn) {
      lastStreamStatus = { ...lastStreamStatus, active: false, state: 'stopped' };
      return lastStreamStatus;
    }
    const target = streamConn;
    streamConn = null;
    lastStreamStatus = await target.stop();
    return lastStreamStatus;
  }

  /**
   * Polling-safe health & connectivity check for DingTalk Stream connections.
   * DingTalk Stream delivers messages via WebSocket push, so manual/scheduled sync
   * verifies OAuth + Stream gateway readiness without throwing errors.
   */
  async function syncAll({ nowMs = now() } = {}) {
    try {
      await resolvedClient.authorize(false);
      const status = getRealtimeStatus();
      store.setSyncCursor({
        connectionId,
        scopeKey: 'dingtalk_stream',
        value: JSON.stringify({
          mode: 'stream',
          state: status.state,
          checkedAt: new Date(nowMs).toISOString(),
          lastEventAt: status.lastEventAt,
        }),
        coverageStatus: 'complete',
        connectionStatus: 'active',
        nowMs,
      });
      return {
        ok: true,
        connectionId,
        channel: 'dingtalk',
        mode: 'stream',
        streamState: status.state,
        coverageStatus: 'complete',
        fetchedCount: 0,
        createdCount: 0,
        deduplicatedCount: 0,
        retractedCount: 0,
      };
    } catch (error) {
      const revoked = Boolean(error?.revoked);
      return {
        ok: false,
        connectionId,
        channel: 'dingtalk',
        revoked,
        coverageStatus: 'gap',
        error: error instanceof Error ? error.message : String(error),
        fetchedCount: 0,
        createdCount: 0,
        deduplicatedCount: 0,
        retractedCount: 0,
      };
    }
  }

  function getRealtimeStatus() {
    return streamConn?.getStatus?.() || lastStreamStatus;
  }

  return {
    handleStreamMessage,
    startRealtime,
    stopRealtime,
    syncAll,
    getRealtimeStatus,
    getClient: () => resolvedClient,
  };
}
