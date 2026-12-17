export const WECOM_SEQ_SCOPE = 'wecom_seq';

const DEFAULT_WECOM_API_ORIGIN = 'https://qyapi.weixin.qq.com';
const REVOKED_WECOM_ERRCODES = new Set([40001, 40014, 41001, 48002, 60011, 60020, 40096, 40097]);
const TOKEN_EXPIRED_ERRCODES = new Set([40014, 42001]);
const RATE_LIMIT_ERRCODES = new Set([45009, -1]);
const NOT_FOUND_ERRCODES = new Set([60111, 84061, 40098]);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return null;
}

function normalizePhoneValue(raw) {
  return String(raw || '')
    .trim()
    .replace(/[\s()-]/g, '');
}

function normalizeMsgTimeMs(rawTime, fallbackMs) {
  const num = Number(rawTime);
  if (!Number.isFinite(num) || num <= 0) return fallbackMs;
  return num < 1e12 ? num * 1_000 : num;
}

export class WecomApiError extends Error {
  constructor(
    message,
    {
      status = null,
      code = null,
      retryable = false,
      rateLimited = false,
      tokenInvalid = false,
      revoked = false,
      retryAfterMs = null,
    } = {},
  ) {
    super(message);
    this.name = 'WecomApiError';
    this.status = status;
    this.code = code;
    this.errcode = code;
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.tokenInvalid = tokenInvalid;
    this.revoked = revoked;
    this.retryAfterMs = retryAfterMs;
  }
}

function classifyWecomError(error) {
  if (!error) return error;
  if (error instanceof WecomApiError) return error;
  const status = Number(error.status ?? error.statusCode ?? 0) || null;
  const code = error.errcode != null ? Number(error.errcode) : error.code != null && !Number.isNaN(Number(error.code)) ? Number(error.code) : null;
  const msg = String(error.message || '');
  const is429 = status === 429 || (code != null && RATE_LIMIT_ERRCODES.has(code));
  const is5xx = status != null && status >= 500;
  const is401 = status === 401 || (code != null && TOKEN_EXPIRED_ERRCODES.has(code));
  const isRevoked =
    Boolean(error.revoked) ||
    status === 403 ||
    (code != null && REVOKED_WECOM_ERRCODES.has(code)) ||
    /revoked|no permission|unauthorized|forbidden/i.test(msg);

  const retryable = Boolean(error.retryable) || is429 || is5xx;
  return new WecomApiError(msg || '企业微信接口调用失败', {
    status,
    code: code ?? error.code ?? null,
    retryable,
    rateLimited: is429,
    tokenInvalid: is401,
    revoked: isRevoked,
    retryAfterMs: error.retryAfterMs ?? null,
  });
}

export function createWecomClient({
  corpId = null,
  corpSecret = null,
  archiveSecret = null,
  sidecarUrl = null,
  sidecarToken = null,
  apiOrigin = DEFAULT_WECOM_API_ORIGIN,
  fetchRequest = fetch,
  sleep = defaultSleep,
  maxRetries = 3,
  baseRetryMs = 200,
  maxRetryMs = 10_000,
  requestTimeoutMs = sidecarUrl ? 35_000 : 8_000,
  now = () => Date.now(),
  fetchSeqMessages: customFetchSeqMessages = null,
  getExternalContact: customGetExternalContact = null,
  getInternalUser: customGetInternalUser = null,
} = {}) {
  let cachedToken = null;
  let pendingToken = null;

  async function requestWithRetry(fn) {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (err?.name === 'AssertionError' || err?.code === 'ERR_ASSERTION') {
          throw err;
        }
        const classified = err instanceof WecomApiError ? err : classifyWecomError(err);
        const isNetwork = !(err instanceof WecomApiError) && err?.status == null && err?.errcode == null && !err?.revoked && err?.code !== 'wecom_msgaudit_adapter_required';
        const shouldRetry = classified.retryable || isNetwork;
        if (!shouldRetry || attempt >= maxRetries) {
          throw classified;
        }
        const backoff = Math.min(maxRetryMs, baseRetryMs * (2 ** attempt));
        const waitMs = classified.retryAfterMs != null ? Math.min(maxRetryMs, classified.retryAfterMs) : backoff;
        attempt += 1;
        await sleep(waitMs);
      }
    }
  }

  async function qyapiGet(path, query = {}, { skipToken = false } = {}) {
    return requestWithRetry(async () => {
      for (let authAttempt = 0; authAttempt < (skipToken ? 1 : 2); authAttempt += 1) {
        const accessToken = skipToken ? null : await getAccessToken(authAttempt > 0);
        const url = new URL(path, apiOrigin);
        if (accessToken) url.searchParams.set('access_token', accessToken);
        for (const [k, v] of Object.entries(query)) {
          if (v != null) url.searchParams.set(k, String(v));
        }

        const response = await fetchRequest(url, {
          method: 'GET',
          signal: AbortSignal.timeout(requestTimeoutMs),
        });

        let parsed = null;
        try {
          parsed = await response.json();
        } catch {
          parsed = null;
        }

        if (!response.ok) {
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), now());
          const errcode = parsed?.errcode != null ? Number(parsed.errcode) : null;
          const is429 = response.status === 429 || (errcode != null && RATE_LIMIT_ERRCODES.has(errcode));
          const is5xx = response.status >= 500;
          const is401 = response.status === 401 || (errcode != null && TOKEN_EXPIRED_ERRCODES.has(errcode));
          const isRevoked = response.status === 403 || (errcode != null && REVOKED_WECOM_ERRCODES.has(errcode));

          if (!skipToken && is401 && authAttempt === 0) {
            cachedToken = null;
            continue;
          }
          throw new WecomApiError(
            `企业微信接口 HTTP ${response.status}${errcode != null ? ` (errcode ${errcode})` : ''}`,
            {
              status: response.status,
              code: errcode,
              retryable: is429 || is5xx,
              rateLimited: is429,
              tokenInvalid: is401,
              revoked: isRevoked || is401,
              retryAfterMs,
            },
          );
        }

        if (parsed && parsed.errcode !== undefined && parsed.errcode !== 0) {
          const code = Number(parsed.errcode);
          if (NOT_FOUND_ERRCODES.has(code)) {
            return null;
          }
          if (!skipToken && TOKEN_EXPIRED_ERRCODES.has(code) && authAttempt === 0) {
            cachedToken = null;
            continue;
          }
          const isRateLimit = RATE_LIMIT_ERRCODES.has(code);
          const isRevoked = REVOKED_WECOM_ERRCODES.has(code) || TOKEN_EXPIRED_ERRCODES.has(code);
          throw new WecomApiError(`企业微信 API 错误 (${code}): ${parsed.errmsg || 'unknown'}`, {
            status: response.status,
            code,
            retryable: isRateLimit,
            rateLimited: isRateLimit,
            tokenInvalid: TOKEN_EXPIRED_ERRCODES.has(code),
            revoked: isRevoked,
          });
        }

        return parsed;
      }
      return null;
    });
  }

  async function getAccessToken(forceRefresh = false) {
    if (!forceRefresh && cachedToken && cachedToken.expiresAt - now() >= 60_000) {
      return cachedToken.value;
    }
    if (!corpId || !(corpSecret || archiveSecret)) {
      throw new WecomApiError('企业微信缺少 corpId 或 corpSecret', {
        status: 401,
        code: 'missing_wecom_credentials',
        revoked: true,
      });
    }
    if (forceRefresh) cachedToken = null;
    if (!pendingToken) {
      pendingToken = qyapiGet(
        '/cgi-bin/gettoken',
        { corpid: corpId, corpsecret: corpSecret || archiveSecret },
        { skipToken: true },
      )
        .then((res) => {
          const token = res?.access_token;
          const expiresIn = Number(res?.expires_in || 7200);
          if (!token) {
            throw new WecomApiError('企业微信未返回有效 access_token', { status: 401, revoked: true });
          }
          cachedToken = { value: token, expiresAt: now() + expiresIn * 1_000 };
          return token;
        })
        .finally(() => {
          pendingToken = null;
        });
    }
    return pendingToken;
  }

  return {
    getAccessToken,

    async fetchSeqMessages({ seq = 0, limit = 100 } = {}) {
      if (typeof customFetchSeqMessages === 'function') {
        return requestWithRetry(() => customFetchSeqMessages({ seq, limit, corpId }));
      }
      if (sidecarUrl) {
        return requestWithRetry(async () => {
          const endpoint = /\/getchatdata\/?$|\/messages\/?$/.test(sidecarUrl)
            ? sidecarUrl
            : `${sidecarUrl.replace(/\/+$/, '')}/getchatdata`;
          const response = await fetchRequest(new URL(endpoint), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              ...(sidecarToken ? { Authorization: `Bearer ${sidecarToken}` } : {}),
            },
            body: JSON.stringify({ corpId, seq, limit }),
            signal: AbortSignal.timeout(requestTimeoutMs),
          });
          let parsed = null;
          try {
            parsed = await response.json();
          } catch {
            parsed = null;
          }
          if (!response.ok) {
            const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), now());
            const is429 = response.status === 429;
            const is5xx = response.status >= 500;
            const isRevoked = response.status === 401 || response.status === 403;
            throw new WecomApiError(`企业微信存档 Sidecar HTTP ${response.status}`, {
              status: response.status,
              code: parsed?.errcode ?? null,
              retryable: is429 || is5xx,
              rateLimited: is429,
              revoked: isRevoked,
              retryAfterMs,
            });
          }
          if (parsed && parsed.errcode !== undefined && parsed.errcode !== 0) {
            const code = Number(parsed.errcode);
            throw new WecomApiError(`企业微信存档错误 (${code}): ${parsed.errmsg || ''}`, {
              status: response.status,
              code,
              retryable: RATE_LIMIT_ERRCODES.has(code),
              rateLimited: RATE_LIMIT_ERRCODES.has(code),
              revoked: REVOKED_WECOM_ERRCODES.has(code),
            });
          }
          return parsed;
        });
      }
      throw new WecomApiError('企业微信会话内容存档需要注入 fetchSeqMessages 适配器或配置 sidecarUrl', {
        code: 'wecom_msgaudit_adapter_required',
      });
    },

    async getExternalContact(externalUserId) {
      if (!externalUserId) return null;
      if (typeof customGetExternalContact === 'function') {
        return requestWithRetry(() => customGetExternalContact(externalUserId));
      }
      if (!corpId || !(corpSecret || archiveSecret)) return null;
      return qyapiGet('/cgi-bin/externalcontact/get', { external_userid: externalUserId });
    },

    async getInternalUser(userId) {
      if (!userId) return null;
      if (typeof customGetInternalUser === 'function') {
        return requestWithRetry(() => customGetInternalUser(userId));
      }
      if (!corpId || !(corpSecret || archiveSecret)) return null;
      return qyapiGet('/cgi-bin/user/get', { userid: userId });
    },
  };
}

export function extractWecomMessageText(msg) {
  const msgType = String(msg?.msgtype || msg?.msgType || 'text').toLowerCase();
  const attachments = [];
  let text = '';

  if (msgType === 'text') {
    text = msg?.text?.content ?? msg?.content ?? '';
  } else if (msgType === 'markdown') {
    text = msg?.markdown?.content ?? msg?.content ?? '';
  } else if (msgType === 'mixed') {
    const items = Array.isArray(msg?.mixed?.item) ? msg.mixed.item : [];
    const parts = [];
    items.forEach((item, idx) => {
      const t = String(item?.type || '').toLowerCase();
      if (t === 'text') {
        const content = item?.content?.content ?? item?.content ?? '';
        if (content) parts.push(String(content).trim());
      } else {
        const filename = item?.content?.filename || item?.content?.md5sum || `mixed-${t || 'media'}-${idx + 1}`;
        attachments.push({
          filename,
          contentType: t || 'media',
          sizeBytes: Number(item?.content?.filesize || 0),
          sdkFileId: item?.content?.sdkfileid || null,
          md5sum: item?.content?.md5sum || null,
          parsed: false,
          status: 'unparsed',
          reason: 'wecom_mixed_media_not_auto_parsed',
        });
        parts.push(`[企业微信${t || '媒体'}: ${filename}]`);
      }
    });
    text = parts.join('\n').trim();
  } else if (msgType === 'file' || msgType === 'image' || msgType === 'voice' || msgType === 'video' || msgType === 'emotion') {
    const payload = msg?.[msgType] || msg?.file || msg?.media || {};
    const ext = payload.fileext ? `.${String(payload.fileext).replace(/^\./, '')}` : '';
    const filename =
      payload.filename ||
      payload.file_name ||
      payload.name ||
      (payload.md5sum ? `${payload.md5sum}${ext}` : `${msgType}${ext}`);
    const contentType =
      payload.content_type ||
      payload.contentType ||
      (payload.fileext ? `application/${String(payload.fileext).toLowerCase()}` : msgType);
    const sizeBytes = Number(payload.filesize ?? payload.size ?? 0);

    attachments.push({
      filename,
      contentType,
      sizeBytes,
      sdkFileId: payload.sdkfileid || payload.sdk_file_id || null,
      md5sum: payload.md5sum || null,
      parsed: false,
      status: 'unparsed',
      reason: msgType === 'file' ? 'wecom_file_attachment_not_auto_parsed' : 'wecom_media_not_auto_parsed',
    });

    const labelMap = { file: '文件', image: '图片', voice: '语音', video: '视频', emotion: '表情' };
    text = `[企业微信${labelMap[msgType] || msgType}: ${filename}]`;
  } else if (msgType === 'link') {
    const link = msg?.link || {};
    text = `[链接] ${[link.title, link.description, link.link_url].filter(Boolean).join(' ').trim()}`.trim();
  } else if (msgType === 'weapp') {
    const weapp = msg?.weapp || {};
    text = `[小程序] ${[weapp.title || weapp.displayname, weapp.description].filter(Boolean).join(' ').trim()}`.trim();
  } else if (msgType === 'chatrecord') {
    const cr = msg?.chatrecord || {};
    const items = Array.isArray(cr.item) ? cr.item : [];
    const lines = [];
    if (cr.title) lines.push(`[聊天记录] ${cr.title}`);
    for (const item of items) {
      if (item?.type === 'ChatRecordText' && item?.content?.content) {
        lines.push(item.content.content);
      } else if (item?.type === 'ChatRecordFile' || item?.type === 'ChatRecordImage') {
        const fname = item?.content?.filename || item?.type;
        attachments.push({
          filename: fname,
          contentType: item.type,
          sizeBytes: Number(item?.content?.filesize || 0),
          parsed: false,
          status: 'unparsed',
          reason: 'wecom_chatrecord_attachment_not_auto_parsed',
        });
        lines.push(`[附件: ${fname}]`);
      }
    }
    text = lines.join('\n').trim();
  } else if (msgType === 'meeting' || msgType === 'docmsg' || msgType === 'calendar' || msgType === 'card') {
    const payload = msg?.[msgType] || {};
    text = `[${msgType}] ${payload.topic || payload.title || payload.corpname || ''}`.trim();
  } else if (msgType === 'revoke') {
    text = `[撤回消息: ${msg?.revoke?.pre_msgid || msg?.pre_msgid || ''}]`;
  } else {
    text = msg?.[msgType]?.content || msg?.text?.content || `[企业微信 ${msgType} 消息]`;
  }

  const unparsedAttachments = attachments.filter((a) => !a.parsed);
  const coverageGaps = unparsedAttachments.map(
    (a) => `未解析企微附件: ${a.filename} (${a.contentType}, ${a.sizeBytes} bytes)`,
  );

  return {
    msgType,
    text: String(text || '').trim(),
    attachments,
    unparsedAttachments,
    hasUnparsedAttachments: unparsedAttachments.length > 0,
    coverageGaps,
  };
}

export function normalizeWecomSender(
  msg,
  { defaultTenantKey = '', externalProfile = null, internalProfile = null, approvedMembers = [] } = {},
) {
  const rawFrom = String(msg?.from || msg?.sender || 'unknown').trim() || 'unknown';
  const tenantKey = msg?.corpid || msg?.tenant_key || defaultTenantKey || '';
  const isBot = msg?.senderType === 'bot' || msg?.senderType === 'app' || msg?.action === 'switch';
  const attrs = [];

  if (externalProfile) {
    const extContact = externalProfile.external_contact || externalProfile;
    const extId = extContact.external_userid || rawFrom;
    const followUsers = Array.isArray(externalProfile.follow_user) ? externalProfile.follow_user : [];
    const approvedSet = new Set(approvedMembers || []);
    const toListSet = new Set(Array.isArray(msg?.tolist) ? msg.tolist : []);
    const preferredFollow =
      followUsers.find((f) => toListSet.has(f.userid)) ||
      followUsers.find((f) => approvedSet.has(f.userid)) ||
      followUsers[0] ||
      null;

    const wecomType = extContact.type ?? externalProfile.type ?? null;
    const corpName = extContact.corp_full_name || extContact.corp_name || externalProfile.corp_name || null;
    const remarkCorpName = preferredFollow?.remark_corp_name ?? externalProfile.remark_corp_name ?? null;
    const remarkName = preferredFollow?.remark ?? externalProfile.remark ?? null;

    const mobiles = new Set();
    for (const m of preferredFollow?.remark_mobiles || []) {
      if (m) mobiles.add(String(m).trim());
    }
    for (const m of externalProfile.remark_mobiles || []) {
      if (m) mobiles.add(String(m).trim());
    }
    if (mobiles.size === 0 && followUsers.length > 1) {
      for (const f of followUsers) {
        for (const m of f.remark_mobiles || []) {
          if (m) mobiles.add(String(m).trim());
        }
      }
    }

    attrs.push({
      type: 'external_userid',
      rawValue: extId,
      authority: 'authoritative',
      source: 'wecom_external_contact',
    });
    if (wecomType != null) {
      attrs.push({
        type: 'wecom_type',
        rawValue: String(wecomType),
        authority: 'authoritative',
        source: 'wecom_external_contact',
      });
    }
    if (corpName) {
      attrs.push({
        type: 'corp_name',
        rawValue: corpName,
        authority: 'authoritative',
        source: 'wecom_external_contact',
      });
    }
    if (remarkCorpName) {
      attrs.push({
        type: 'remark_corp_name',
        rawValue: remarkCorpName,
        authority: 'observed',
        source: 'wecom_remark',
      });
    }
    for (const mobile of mobiles) {
      attrs.push({
        type: 'phone',
        rawValue: mobile,
        normValue: normalizePhoneValue(mobile),
        authority: 'observed',
        source: 'wecom_remark',
      });
    }
    if (extContact.name) {
      attrs.push({
        type: 'name',
        rawValue: extContact.name,
        authority: 'observed',
        source: 'wecom_external_contact',
      });
    }
    if (remarkName && remarkName !== extContact.name) {
      attrs.push({
        type: 'remark_name',
        rawValue: remarkName,
        authority: 'observed',
        source: 'wecom_remark',
      });
    }

    return {
      channel: 'wecom',
      tenantKey,
      nativeId: extId,
      displayName: extContact.name || remarkName || extId,
      senderType: isBot ? 'bot' : 'user',
      attrs,
    };
  }

  if (internalProfile) {
    const userId = internalProfile.userid || rawFrom;
    attrs.push({
      type: 'userid',
      rawValue: userId,
      authority: 'authoritative',
      source: 'wecom_directory',
    });

    const seenEmails = new Set();
    for (const emailVal of [internalProfile.biz_mail, internalProfile.email]) {
      const cleaned = String(emailVal || '').trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seenEmails.has(lower)) continue;
      seenEmails.add(lower);
      attrs.push({
        type: 'email',
        rawValue: cleaned,
        authority: 'authoritative',
        source: 'wecom_directory',
      });
    }

    if (internalProfile.name) {
      attrs.push({
        type: 'name',
        rawValue: internalProfile.name,
        authority: 'authoritative',
        source: 'wecom_directory',
      });
    }
    if (internalProfile.english_name || internalProfile.en_name) {
      attrs.push({
        type: 'en_name',
        rawValue: internalProfile.english_name || internalProfile.en_name,
        authority: 'authoritative',
        source: 'wecom_directory',
      });
    }
    if (internalProfile.mobile) {
      attrs.push({
        type: 'phone',
        rawValue: internalProfile.mobile,
        normValue: normalizePhoneValue(internalProfile.mobile),
        authority: 'authoritative',
        source: 'wecom_directory',
      });
    }
    if (internalProfile.position || internalProfile.title) {
      attrs.push({
        type: 'title',
        rawValue: internalProfile.position || internalProfile.title,
        authority: 'authoritative',
        source: 'wecom_directory',
      });
    }

    return {
      channel: 'wecom',
      tenantKey,
      nativeId: userId,
      displayName: internalProfile.name || userId,
      senderType: isBot ? 'bot' : 'user',
      attrs,
    };
  }

  const looksExternal = /^w[mo]/i.test(rawFrom);
  attrs.push({
    type: looksExternal ? 'external_userid' : 'userid',
    rawValue: rawFrom,
    authority: looksExternal ? 'authoritative' : 'observed',
    source: 'wecom_message',
  });
  if (msg?.senderName) {
    attrs.push({
      type: 'name',
      rawValue: msg.senderName,
      authority: 'observed',
      source: 'wecom_message',
    });
  }

  return {
    channel: 'wecom',
    tenantKey,
    nativeId: rawFrom,
    displayName: msg?.senderName || rawFrom,
    senderType: isBot ? 'bot' : 'user',
    attrs,
  };
}

function normalizeRoomsConfig(connectionConfig) {
  const map = new Map();
  const addRoom = (roomId, cfg = {}) => {
    if (!roomId) return;
    const obj = typeof cfg === 'object' && cfg ? cfg : {};
    map.set(roomId, {
      roomId,
      displayName: obj.displayName || obj.name || roomId,
      projectId: obj.projectId || connectionConfig.projectId || null,
      projectName: obj.projectName || obj.name || connectionConfig.projectName || null,
      allowedScope: obj.allowedScope || connectionConfig.allowedScope || 'default',
    });
  };

  const sources = [
    connectionConfig.approvedRooms,
    connectionConfig.rooms,
    connectionConfig.roomIds,
    connectionConfig.chatlist,
    connectionConfig.chats,
    connectionConfig.scope?.approvedRooms,
    connectionConfig.scope?.rooms,
    connectionConfig.scope?.roomIds,
    connectionConfig.scope?.chatlist,
    connectionConfig.scope?.chats,
  ];

  for (const src of sources) {
    if (!src) continue;
    if (src instanceof Map) {
      for (const [roomId, cfg] of src.entries()) addRoom(roomId, cfg);
    } else if (Array.isArray(src)) {
      for (const item of src) {
        if (typeof item === 'string') addRoom(item);
        else if (item && typeof item === 'object') addRoom(item.roomId || item.roomid || item.chatId || item.id, item);
      }
    } else if (typeof src === 'object') {
      for (const [roomId, cfg] of Object.entries(src)) addRoom(roomId, cfg);
    }
  }
  return map;
}

function normalizeApprovedMembers(connectionConfig) {
  const members = new Set();
  const lists = [
    connectionConfig.approvedMembers,
    connectionConfig.allowedMembers,
    connectionConfig.members,
    connectionConfig.userIds,
    connectionConfig.scope?.approvedMembers,
    connectionConfig.scope?.allowedMembers,
    connectionConfig.scope?.members,
    connectionConfig.scope?.userIds,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (id) members.add(String(id).trim());
    }
  }
  return members;
}

export function createWecomCollector({
  store,
  connectionConfig,
  client = null,
  fetchSeqMessages = null,
  getExternalContact = null,
  getInternalUser = null,
  fetchRequest = fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
  maxRetries = 3,
  baseRetryMs = 200,
  maxRetryMs = 10_000,
  requestTimeoutMs = undefined,
  batchSize = null,
  maxPages = 100,
} = {}) {
  if (!store) throw new Error('store is required');
  if (!connectionConfig?.id) throw new Error('connectionConfig.id is required');

  const connectionId = connectionConfig.id;
  const displayName = connectionConfig.displayName || connectionId;
  const tenantKey = connectionConfig.tenantKey || connectionConfig.corpId || connectionConfig.scope?.corpId || '';
  const defaultBatchSize = batchSize ?? connectionConfig.batchSize ?? 100;
  const roomsMap = normalizeRoomsConfig(connectionConfig);
  const approvedMembers = normalizeApprovedMembers(connectionConfig);
  const allowDirectMessages =
    connectionConfig.allowDirectMessages ??
    connectionConfig.scope?.allowDirectMessages ??
    (roomsMap.size === 0 || approvedMembers.size > 0);
  const defaultProject = connectionConfig.projectId
    ? { id: connectionConfig.projectId, name: connectionConfig.projectName || displayName }
    : null;

  const connectionObj = {
    id: connectionId,
    channel: connectionConfig.channel || 'wecom',
    tenantKey,
    displayName,
    scope: {
      approvedRooms: [...roomsMap.keys()],
      approvedMembers: [...approvedMembers],
    },
  };

  const profileCache = new Map();

  function loadStoredSecrets(nowMs) {
    const credMeta = store.getCredentialMetadata({ connectionId, nowMs });
    if (!credMeta) return { hasStoredCredential: false, data: {} };

    let loaded;
    try {
      loaded = store.loadConnectionCredential({
        connectionId,
        kind: credMeta.kind,
        allowNonActive: true,
        nowMs,
      });
    } catch (error) {
      if (error?.code === 'credential_decryption_failed') {
        store.markCredentialStatus({
          connectionId,
          kind: credMeta.kind,
          status: 'invalid',
          connectionStatus: 'error',
          touchLastSyncedAt: false,
          nowMs,
        });
      }
      throw new WecomApiError(error?.message || '企业微信凭证加载失败', {
        status: 401,
        code: error?.code || 'credential_error',
        revoked: false,
      });
    }

    if (loaded.status === 'revoked') {
      throw new WecomApiError('企业微信凭证已被吊销', {
        status: 401,
        code: 'credential_revoked',
        revoked: true,
      });
    }
    if (loaded.status === 'invalid') {
      throw new WecomApiError('企业微信凭证无效', {
        status: 401,
        code: 'credential_invalid',
        revoked: false,
      });
    }

    return {
      hasStoredCredential: true,
      kind: loaded.kind,
      data: loaded.data && typeof loaded.data === 'object' ? loaded.data : {},
    };
  }

  function resolveClient(storedData = {}) {
    if (client) return client;
    const inlineAuth = connectionConfig.auth || connectionConfig.wecom || {};
    return createWecomClient({
      corpId: storedData.corpId || inlineAuth.corpId || connectionConfig.corpId || tenantKey || null,
      corpSecret: storedData.corpSecret || inlineAuth.corpSecret || connectionConfig.corpSecret || null,
      archiveSecret: storedData.archiveSecret || inlineAuth.archiveSecret || connectionConfig.archiveSecret || null,
      sidecarUrl: storedData.sidecarUrl || inlineAuth.sidecarUrl || connectionConfig.sidecarUrl || null,
      sidecarToken: storedData.sidecarToken || inlineAuth.sidecarToken || connectionConfig.sidecarToken || null,
      apiOrigin: inlineAuth.apiOrigin || connectionConfig.apiOrigin || DEFAULT_WECOM_API_ORIGIN,
      fetchRequest,
      sleep,
      maxRetries,
      baseRetryMs,
      maxRetryMs,
      requestTimeoutMs,
      now,
      fetchSeqMessages,
      getExternalContact,
      getInternalUser,
    });
  }

  function isMessageInScope(msg) {
    const roomId = msg?.roomid || msg?.roomId || null;
    if (roomId) {
      if (roomsMap.size > 0 && !roomsMap.has(roomId)) {
        return false;
      }
      if (approvedMembers.size > 0) {
        const participants = [msg.from, ...(Array.isArray(msg.tolist) ? msg.tolist : [])].filter(Boolean);
        return participants.some((id) => approvedMembers.has(id));
      }
      return true;
    }

    if (roomsMap.size > 0 && !allowDirectMessages) {
      return false;
    }
    if (approvedMembers.size > 0) {
      const participants = [msg.from, ...(Array.isArray(msg.tolist) ? msg.tolist : [])].filter(Boolean);
      return participants.some((id) => approvedMembers.has(id));
    }
    return true;
  }

  async function lookupSenderProfiles(wecomClient, fromId) {
    if (!fromId || fromId === 'unknown' || fromId === 'sys') {
      return { externalProfile: null, internalProfile: null };
    }
    if (profileCache.has(fromId)) {
      return profileCache.get(fromId);
    }

    let externalProfile = null;
    let internalProfile = null;
    const looksExternal = /^w[mo]/i.test(fromId);

    try {
      if (looksExternal) {
        if (typeof wecomClient.getExternalContact === 'function') {
          externalProfile = await wecomClient.getExternalContact(fromId);
        }
      } else {
        if (typeof wecomClient.getInternalUser === 'function') {
          internalProfile = await wecomClient.getInternalUser(fromId);
        }
        if (!internalProfile && typeof wecomClient.getExternalContact === 'function') {
          externalProfile = await wecomClient.getExternalContact(fromId);
        }
      }
    } catch (err) {
      const classified = classifyWecomError(err);
      if (classified.revoked || classified.rateLimited || classified.retryable) {
        throw classified;
      }
    }

    const result = { externalProfile: externalProfile || null, internalProfile: internalProfile || null };
    profileCache.set(fromId, result);
    return result;
  }

  async function syncAll({ nowMs = now(), limit = defaultBatchSize } = {}) {
    const prevCursor = store.getSyncCursor(connectionId, WECOM_SEQ_SCOPE);
    const prevState = prevCursor?.parsedValue || null;
    const prevSeq = Number(prevState?.seq ?? 0);

    let storedCred = { hasStoredCredential: false, data: {} };
    let pagesFetched = 0;

    try {
      storedCred = loadStoredSecrets(nowMs);
      const wecomClient = resolveClient(storedCred.data);

      let cursorSeq = prevSeq;
      let nextSeq = prevSeq;
      let hitPageLimit = false;
      const allRawItems = [];

      for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
        const res = await wecomClient.fetchSeqMessages({ seq: cursorSeq, limit });
        const items = Array.isArray(res) ? res : (res?.chatdata || res?.items || res?.messages || []);
        pagesFetched += 1;

        let pageMaxSeq = cursorSeq;
        for (const item of items) {
          const itemSeq = Number(item?.seq);
          if (Number.isFinite(itemSeq) && itemSeq > pageMaxSeq) {
            pageMaxSeq = itemSeq;
          }
          allRawItems.push(item);
        }
        if (res && !Array.isArray(res) && res.nextSeq != null) {
          const explicitSeq = Number(res.nextSeq);
          if (Number.isFinite(explicitSeq) && explicitSeq > pageMaxSeq) {
            pageMaxSeq = explicitSeq;
          }
        }
        if (pageMaxSeq > nextSeq) {
          nextSeq = pageMaxSeq;
        }

        const hasMore = Array.isArray(res)
          ? false
          : typeof res?.hasMore === 'boolean'
            ? res.hasMore
            : typeof res?.has_more === 'boolean'
              ? res.has_more
              : items.length >= limit && pageMaxSeq > cursorSeq;

        if (!hasMore || items.length === 0) {
          break;
        }
        if (pageMaxSeq <= cursorSeq && res?.nextSeq == null) {
          break;
        }
        cursorSeq = pageMaxSeq;
        if (pageIdx === maxPages - 1) {
          hitPageLimit = true;
        }
      }

      const activeSources = [];
      const recallTargets = [];
      const recalledInBatch = new Set();
      let filteredOutCount = 0;

      // Scan recalls first so same-batch recalled messages are marked retracted immediately
      for (const msg of allRawItems) {
        if (!msg) continue;
        const isRecall = msg.action === 'recall' || msg.msgtype === 'revoke';
        if (!isRecall) continue;
        const roomId = msg.roomid || msg.roomId || null;
        if (roomId && roomsMap.size > 0 && !roomsMap.has(roomId)) {
          filteredOutCount += 1;
          continue;
        }
        const targetId = msg.revoke?.pre_msgid || msg.pre_msgid || msg.recalledMsgId || msg.targetMsgId || msg.msgid;
        if (targetId) {
          const targetNativeId = `wecom:${targetId}`;
          recalledInBatch.add(targetNativeId);
          recallTargets.push({
            nativeId: targetNativeId,
            occurredAtMs: normalizeMsgTimeMs(msg.msgtime, nowMs),
          });
        }
      }

      for (const msg of allRawItems) {
        if (!msg) continue;
        if (msg.action === 'recall' || msg.msgtype === 'revoke') continue;
        if (!isMessageInScope(msg)) {
          filteredOutCount += 1;
          continue;
        }
        const msgid = msg.msgid || (msg.seq != null ? `seq_${msg.seq}` : null);
        if (!msgid) continue;

        const nativeId = `wecom:${msgid}`;
        const roomId = msg.roomid || msg.roomId || null;
        const roomCfg = roomId ? roomsMap.get(roomId) : null;
        const occurredAtMs = normalizeMsgTimeMs(msg.msgtime, nowMs);
        const { externalProfile, internalProfile } = await lookupSenderProfiles(wecomClient, msg.from);
        const sender = normalizeWecomSender(msg, {
          defaultTenantKey: tenantKey,
          externalProfile,
          internalProfile,
          approvedMembers: [...approvedMembers],
        });
        const extracted = extractWecomMessageText(msg);

        activeSources.push({
          project: roomCfg?.projectId
            ? { id: roomCfg.projectId, name: roomCfg.projectName || roomCfg.displayName }
            : defaultProject,
          source: {
            nativeId,
            channel: 'wecom',
            occurredAt: new Date(occurredAtMs).toISOString(),
            allowedScope: roomCfg?.allowedScope || connectionConfig.allowedScope || 'default',
            retracted: recalledInBatch.has(nativeId),
            sender,
            text: extracted.text || `[企业微信 ${extracted.msgType} 消息]`,
            metadata: {
              msgid,
              seq: msg.seq ?? null,
              action: msg.action || 'send',
              roomid: roomId,
              tolist: Array.isArray(msg.tolist) ? msg.tolist : [],
              msgtype: extracted.msgType,
              msgtime: msg.msgtime ?? null,
              attachments: extracted.attachments,
              unparsedAttachments: extracted.unparsedAttachments,
              hasUnparsedAttachments: extracted.hasUnparsedAttachments,
              coverageGaps: extracted.coverageGaps,
            },
          },
        });
      }

      const cursorPayload = JSON.stringify({
        connectionId,
        seq: nextSeq,
        pagesFetched,
        fetchedCount: allRawItems.length,
        filteredOutCount,
        lastSyncedAt: new Date(nowMs).toISOString(),
      });

      let createdCount = 0;
      let deduplicatedCount = 0;
      const ingestedSourceResults = [];

      if (activeSources.length > 0) {
        // Group sources by projectId so each group keeps its project association,
        // and advance sync_cursor ONLY on the final transaction commit.
        const groups = [];
        const byProjKey = new Map();
        for (const item of activeSources) {
          const pKey = item.project?.id || '__none__';
          let grp = byProjKey.get(pKey);
          if (!grp) {
            grp = { project: item.project, sources: [] };
            byProjKey.set(pKey, grp);
            groups.push(grp);
          }
          grp.sources.push(item.source);
        }

        for (let i = 0; i < groups.length; i += 1) {
          const isLast = i === groups.length - 1;
          const res = await store.ingestSources({
            connection: connectionObj,
            project: groups[i].project,
            sources: groups[i].sources,
            cursor: isLast
              ? {
                  scopeKey: WECOM_SEQ_SCOPE,
                  value: cursorPayload,
                  coverageStatus: hitPageLimit ? 'partial' : 'complete',
                }
              : null,
            enqueueIfAllDuplicate: false,
            nowMs,
          });
          for (const s of res.sources) {
            ingestedSourceResults.push(s);
            if (s.created) createdCount += 1;
            else deduplicatedCount += 1;
          }
        }
      } else {
        store.setSyncCursor({
          connection: connectionObj,
          scopeKey: WECOM_SEQ_SCOPE,
          value: cursorPayload,
          coverageStatus: hitPageLimit ? 'partial' : 'complete',
          connectionStatus: 'active',
          nowMs,
        });
      }

      let retractedCount = 0;
      let invalidatedWorkItems = 0;
      for (const target of recallTargets) {
        const res = store.retractSource({
          connectionId,
          nativeId: target.nativeId,
          nowMs: target.occurredAtMs,
        });
        if (res.found) {
          retractedCount += res.retractedCount;
          invalidatedWorkItems += res.invalidatedWorkItems;
        }
      }

      return {
        ok: true,
        connectionId,
        seq: nextSeq,
        previousSeq: prevSeq,
        pagesFetched,
        fetchedCount: allRawItems.length,
        filteredOutCount,
        createdCount,
        deduplicatedCount,
        retractedCount,
        invalidatedWorkItems,
        coverageStatus: hitPageLimit ? 'partial' : 'complete',
        sources: ingestedSourceResults,
      };
    } catch (error) {
      const classified = classifyWecomError(error);
      const isRevoked = Boolean(classified?.revoked);
      const coverageStatus = isRevoked ? 'gap' : pagesFetched > 0 ? 'partial' : 'gap';
      const connectionStatus = isRevoked ? 'revoked' : 'error';

      if (isRevoked && storedCred.hasStoredCredential) {
        store.markCredentialStatus({
          connectionId,
          kind: storedCred.kind || 'wecom',
          status: 'revoked',
          connectionStatus: 'revoked',
          touchLastSyncedAt: false,
          nowMs,
        });
      }

      store.setSyncCursor({
        connection: connectionObj,
        scopeKey: WECOM_SEQ_SCOPE,
        value: JSON.stringify({
          ...(prevState || {}),
          connectionId,
          seq: prevSeq,
          pagesFetchedBeforeError: pagesFetched,
          lastError: classified.message,
        }),
        coverageStatus,
        connectionStatus,
        nowMs,
      });

      return {
        ok: false,
        connectionId,
        seq: prevSeq,
        pagesFetched,
        coverageStatus,
        revoked: isRevoked,
        error: classified.message,
      };
    }
  }

  return {
    syncAll,
    getApprovedRooms: () => [...roomsMap.values()],
    getApprovedMembers: () => [...approvedMembers],
  };
}
