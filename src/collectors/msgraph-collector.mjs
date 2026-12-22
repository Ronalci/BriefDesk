import { normalizeNativeId } from '../db/store.mjs';
import { writeRawBlob } from '../db/vault.mjs';
import {
  DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
  extractAttachmentText,
  truncateHeadTail,
} from '../lib/attachment-parser.mjs';
import { syncMsGraphCalendar } from './msgraph-calendar.mjs';
import {
  buildEmailIdentityObj,
  htmlToPlainText,
  normalizeMessageId,
  parseAddressList,
  parseRawEmail,
  parseReferencesHeader,
  TEXT_ATTACHMENT_TYPES,
} from './imap-collector.mjs';

const DEFAULT_GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const DEFAULT_SELECT_FIELDS = [
  'id',
  'subject',
  'bodyPreview',
  'body',
  'from',
  'sender',
  'replyTo',
  'toRecipients',
  'ccRecipients',
  'receivedDateTime',
  'sentDateTime',
  'internetMessageId',
  'internetMessageHeaders',
  'hasAttachments',
  'isRead',
  'conversationId',
  'parentFolderId',
].join(',');

const REVOKED_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'interaction_required',
  'unauthorized_client',
  'access_denied',
  'invalid_client',
]);

const ALLOWED_MSGRAPH_PROVIDERS = new Set([
  '',
  'default',
  'msgraph',
  'graph',
  'microsoft',
  'microsoft_graph',
  'microsoft365',
  'm365',
  'office365',
  'outlook',
  'azure',
  'azure_ad',
  'entra',
]);

const ALLOWED_MSGRAPH_CREDENTIAL_KINDS = new Set([
  '',
  'default',
  'oauth',
  'oauth2',
  'msgraph',
  'graph',
  'microsoft',
  'msgraph_oauth',
  'graph_oauth',
  'microsoft_oauth',
]);

function isMicrosoftTokenEndpoint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) return true;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'login.microsoftonline.com' ||
    host === 'login.microsoftonline.us' ||
    host === 'login.partner.microsoftonline.cn' ||
    host === 'login.live.com' ||
    host === 'login.windows.net' ||
    host.endsWith('.microsoftonline.com')
  );
}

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

export class MsGraphApiError extends Error {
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
    this.name = 'MsGraphApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.tokenInvalid = tokenInvalid;
    this.revoked = revoked;
    this.retryAfterMs = retryAfterMs;
  }
}

function normalizeFolderConfig(folder) {
  if (typeof folder === 'string') {
    return {
      id: folder,
      scopeKey: folder,
      displayName: folder,
      projectId: null,
      projectName: null,
      allowedScope: 'default',
    };
  }
  const id = folder.id || folder.folderId || folder.path;
  return {
    id,
    scopeKey: folder.scopeKey || folder.path || id,
    displayName: folder.displayName || folder.name || id,
    projectId: folder.projectId || null,
    projectName: folder.projectName || null,
    allowedScope: folder.allowedScope || 'default',
  };
}

function mapGraphRecipients(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      const addr = entry?.emailAddress || entry;
      if (!addr?.address) return null;
      return { name: String(addr.name || '').trim(), address: String(addr.address).trim() };
    })
    .filter(Boolean);
}

function getHeadersMap(internetMessageHeaders) {
  const map = new Map();
  if (!Array.isArray(internetMessageHeaders)) return map;
  for (const h of internetMessageHeaders) {
    if (!h?.name) continue;
    const key = String(h.name).toLowerCase();
    const arr = map.get(key) || [];
    arr.push(String(h.value ?? ''));
    map.set(key, arr);
  }
  return map;
}

function decodeInlineMime(msg) {
  const raw = msg?.rawMime ?? msg?.mime ?? msg?.mimeContent ?? msg?.eml ?? null;
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  const str = String(raw);
  if (msg?.mimeEncoding === 'base64') {
    return Buffer.from(str, 'base64');
  }
  return Buffer.from(str, 'utf8');
}

function normalizeGraphAttachments(rawList, parsedMime) {
  const attachments = [];
  const parsedTextParts = [];

  if (Array.isArray(rawList) && rawList.length > 0) {
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const att = rawList[idx] || {};
      const filename = att.name || att.filename || `attachment-${att.id || idx + 1}`;
      const contentType = String(att.contentType || 'application/octet-stream').toLowerCase();
      const rawBytes = att.contentBytes ? Buffer.from(String(att.contentBytes), 'base64') : null;
      const sizeBytes = Number(att.size ?? rawBytes?.length ?? 0);

      const isSimpleText = TEXT_ATTACHMENT_TYPES.has(contentType) && sizeBytes <= 128 * 1024;
      if (att.text != null && isSimpleText) {
        const truncated = truncateHeadTail(String(att.text), DEFAULT_MAX_ATTACHMENT_TEXT_BYTES);
        attachments.push({
          id: att.id || null,
          filename,
          contentType,
          sizeBytes,
          isInline: Boolean(att.isInline),
          parsed: true,
          status: 'parsed',
          truncated: truncated.truncated,
        });
        if (truncated.text) {
          parsedTextParts.push(`[附件原文: ${filename}]\n${truncated.text}`);
        }
      } else if (rawBytes) {
        const extracted = extractAttachmentText({
          buffer: rawBytes,
          filename,
          contentType,
          maxTextBytes: DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
        });
        if (extracted.ok) {
          attachments.push({
            id: att.id || null,
            filename,
            contentType,
            format: extracted.format,
            sizeBytes,
            isInline: Boolean(att.isInline),
            parsed: true,
            status: 'parsed',
            truncated: extracted.truncated,
            originalTextBytes: extracted.originalBytes,
          });
          if (extracted.text) {
            const label = extracted.truncated ? `附件原文(${extracted.format}·保留头尾)` : `附件原文(${extracted.format})`;
            parsedTextParts.push(`[${label}: ${filename}]\n${extracted.text}`);
          }
        } else {
          attachments.push({
            id: att.id || null,
            filename,
            contentType,
            sizeBytes,
            isInline: Boolean(att.isInline),
            parsed: false,
            status: 'unparsed',
            reason: extracted.reason || 'complex_or_binary_attachment_not_auto_parsed',
          });
        }
      } else if (isSimpleText && !rawBytes && att.text == null) {
        attachments.push({
          id: att.id || null,
          filename,
          contentType,
          sizeBytes,
          isInline: Boolean(att.isInline),
          parsed: true,
          status: 'parsed',
        });
      } else {
        attachments.push({
          id: att.id || null,
          filename,
          contentType,
          sizeBytes,
          isInline: Boolean(att.isInline),
          parsed: false,
          status: 'unparsed',
          reason: 'complex_or_binary_attachment_not_auto_parsed',
        });
      }
    }
    return { attachments, parsedTextParts };
  }

  if (parsedMime?.attachments?.length) {
    return { attachments: parsedMime.attachments, parsedTextParts: [] };
  }

  return { attachments: [], parsedTextParts: [] };
}

export function parseGraphMessage(msg, { parsedMime = null, rawAttachments = null } = {}) {
  const headersMap = getHeadersMap(msg?.internetMessageHeaders);
  const firstHdr = (name) => headersMap.get(name)?.[0] || '';

  const subject = String(msg?.subject ?? parsedMime?.subject ?? '').trim();

  const rawMsgId = msg?.internetMessageId || firstHdr('message-id') || parsedMime?.messageId;
  const msgIdParsed = normalizeMessageId(rawMsgId);

  const rawInReplyTo = firstHdr('in-reply-to') || msg?.inReplyTo || parsedMime?.inReplyTo;
  const inReplyToParsed = normalizeMessageId(rawInReplyTo);

  const headerRefs = headersMap.get('references') || [];
  const rawRefs = headerRefs.length ? headerRefs : msg?.references ? [msg.references] : [];
  const references = rawRefs.length ? parseReferencesHeader(rawRefs) : (parsedMime?.references || []);

  const fromGraph = mapGraphRecipients(msg?.from ? [msg.from] : []);
  const fromHdr = parseAddressList(headersMap.get('from') || []);
  const from = fromGraph.length ? fromGraph : fromHdr.length ? fromHdr : (parsedMime?.from || []);

  const senderGraph = mapGraphRecipients(msg?.sender ? [msg.sender] : []);
  const senderHdr = parseAddressList(headersMap.get('sender') || []);
  const sender = senderGraph.length ? senderGraph : senderHdr.length ? senderHdr : (parsedMime?.sender || []);

  const replyToGraph = mapGraphRecipients(msg?.replyTo);
  const replyToHdr = parseAddressList(headersMap.get('reply-to') || []);
  const replyTo = replyToGraph.length ? replyToGraph : replyToHdr.length ? replyToHdr : (parsedMime?.replyTo || []);

  const toGraph = mapGraphRecipients(msg?.toRecipients);
  const to = toGraph.length ? toGraph : (parsedMime?.to || []);

  const ccGraph = mapGraphRecipients(msg?.ccRecipients);
  const cc = ccGraph.length ? ccGraph : (parsedMime?.cc || []);

  const dateRaw = msg?.receivedDateTime || msg?.sentDateTime || firstHdr('date') || parsedMime?.dateIso || null;
  const parsedDateMs = dateRaw ? Date.parse(dateRaw) : NaN;
  const dateIso = Number.isFinite(parsedDateMs) ? new Date(parsedDateMs).toISOString() : null;

  const rawBodyType = String(msg?.body?.contentType || '').toLowerCase();
  const rawBodyContent = String(msg?.body?.content || '');
  let mainBody = '';
  if (rawBodyContent) {
    mainBody = rawBodyType === 'html'
      ? htmlToPlainText(rawBodyContent)
      : rawBodyContent.replace(/\r\n/g, '\n').trim();
  }
  if (!mainBody && parsedMime?.text) {
    mainBody = parsedMime.text;
  }
  if (!mainBody && msg?.bodyPreview) {
    mainBody = String(msg.bodyPreview).replace(/\r\n/g, '\n').trim();
  }

  const effectiveAttachmentSource = Array.isArray(rawAttachments)
    ? rawAttachments
    : Array.isArray(msg?.attachments)
      ? msg.attachments
      : null;

  const { attachments, parsedTextParts } = normalizeGraphAttachments(effectiveAttachmentSource, parsedMime);
  if (msg?.hasAttachments && attachments.length === 0) {
    attachments.push({
      id: null,
      filename: 'attachment',
      contentType: 'application/octet-stream',
      sizeBytes: 0,
      isInline: false,
      parsed: false,
      status: 'unparsed',
      reason: 'graph_has_attachments_metadata_unavailable',
    });
  }

  const unparsedAttachments = attachments.filter((a) => !a.parsed);
  const coverageGaps = unparsedAttachments.map(
    (a) => `未解析附件: ${a.filename} (${a.contentType}, ${a.sizeBytes} bytes)`,
  );

  let text = [mainBody, ...parsedTextParts].filter(Boolean).join('\n\n').trim();
  if (!text) {
    text = unparsedAttachments.length
      ? `[邮件无纯文本正文，含未解析附件: ${unparsedAttachments.map((a) => a.filename).join(', ')}]`
      : subject
        ? `[主题] ${subject}`
        : '[空邮件正文]';
  }

  return {
    subject,
    messageId: msgIdParsed.raw,
    messageIdKey: msgIdParsed.key,
    inReplyTo: inReplyToParsed.raw,
    inReplyToKey: inReplyToParsed.key,
    references,
    from,
    sender,
    replyTo,
    to,
    cc,
    dateIso,
    bodyContentType: rawBodyType || (parsedMime ? 'mime' : 'text'),
    text,
    attachments,
    unparsedAttachments,
    hasUnparsedAttachments: unparsedAttachments.length > 0,
    coverageGaps,
  };
}

export function createMsGraphCollector({
  store,
  connectionConfig,
  fetchRequest = fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
  maxRetries = 4,
  baseRetryMs = 200,
  maxRetryMs = 10_000,
  requestTimeoutMs = 8_000,
  tokenRefreshSkewMs = 60_000,
  fetchMime = true,
  fetchAttachments = true,
} = {}) {
  if (!store) throw new Error('store is required');
  if (!connectionConfig?.id) throw new Error('connectionConfig.id is required');

  const connectionId = connectionConfig.id;
  const channel = connectionConfig.channel || 'msgraph';
  const displayName = connectionConfig.displayName || connectionId;
  const tenantKey = connectionConfig.tenantKey || '';
  const graphBaseUrl = String(connectionConfig.graphBaseUrl || DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, '');
  const userId = connectionConfig.userId || connectionConfig.scope?.userId || 'me';
  const userSegment = userId && userId !== 'me' ? `users/${encodeURIComponent(userId)}` : 'me';
  const rawFolders = connectionConfig.folders || connectionConfig.scope?.folders || ['Inbox'];
  const folders = (Array.isArray(rawFolders) ? rawFolders : [rawFolders]).map(normalizeFolderConfig);
  const pageSize = connectionConfig.pageSize ?? null;

  const connectionObj = {
    id: connectionId,
    channel,
    tenantKey,
    displayName,
    scope: {
      provider: 'msgraph',
      userId,
      folders: folders.map((f) => f.scopeKey),
    },
  };

  let runtimeAuthState = null;
  let pendingRefresh = null;

  function assertMsGraphProviderConfig(authState) {
    const providerCandidates = [
      connectionConfig.provider,
      connectionConfig.collectorType,
      connectionConfig.adapter,
      connectionConfig.scope?.provider,
      connectionConfig.scope?.adapter,
      connectionConfig.auth?.provider,
      connectionConfig.oauth?.provider,
      authState?.provider,
      authState?.storedBaseData?.provider,
    ];
    for (const raw of providerCandidates) {
      if (raw === null || raw === undefined) continue;
      const normalized = String(raw).trim().toLowerCase();
      if (!ALLOWED_MSGRAPH_PROVIDERS.has(normalized)) {
        throw new MsGraphApiError(
          `unsupported_oauth_provider: Microsoft Graph 采集器拒绝不匹配的提供商 (${normalized})`,
          {
            status: null,
            code: 'unsupported_oauth_provider',
            retryable: false,
            revoked: false,
          },
        );
      }
    }

    const kindCandidates = [
      connectionConfig.credentialKind,
      connectionConfig.auth?.kind,
      connectionConfig.oauth?.kind,
      authState?.kind,
      authState?.storedBaseData?.kind,
    ];
    for (const raw of kindCandidates) {
      if (raw === null || raw === undefined) continue;
      const normalized = String(raw).trim().toLowerCase();
      if (!ALLOWED_MSGRAPH_CREDENTIAL_KINDS.has(normalized)) {
        throw new MsGraphApiError(
          `unsupported_oauth_provider: Microsoft Graph 采集器拒绝不匹配的凭证类型 (${normalized})`,
          {
            status: null,
            code: 'unsupported_oauth_provider',
            retryable: false,
            revoked: false,
          },
        );
      }
    }

    if (
      connectionConfig.gmail ||
      connectionConfig.labelIds ||
      connectionConfig.scope?.labelIds ||
      authState?.gmail ||
      authState?.storedBaseData?.gmail
    ) {
      throw new MsGraphApiError(
        'unsupported_oauth_provider: Microsoft Graph 采集器拒绝 Gmail 配置或凭证',
        {
          status: null,
          code: 'unsupported_oauth_provider',
          retryable: false,
          revoked: false,
        },
      );
    }

    const tokenUrl =
      authState?.tokenUrl ||
      authState?.storedBaseData?.tokenUrl ||
      connectionConfig.auth?.tokenUrl ||
      connectionConfig.oauth?.tokenUrl ||
      null;
    if (tokenUrl && !isMicrosoftTokenEndpoint(tokenUrl)) {
      throw new MsGraphApiError(
        'unsupported_oauth_provider: Microsoft Graph 采集器拒绝非 Microsoft OAuth tokenUrl',
        {
          status: null,
          code: 'unsupported_oauth_provider',
          retryable: false,
          revoked: false,
        },
      );
    }
  }

  function loadAuthState(nowMs) {
    const inlineAuth = connectionConfig.auth || connectionConfig.oauth || {};
    const credMeta = store.getCredentialMetadata({ connectionId, nowMs });

    if (!credMeta) {
      if (runtimeAuthState && !runtimeAuthState.hasStoredCredential) {
        assertMsGraphProviderConfig(runtimeAuthState);
        return runtimeAuthState;
      }
      runtimeAuthState = {
        ...inlineAuth,
        hasStoredCredential: false,
        kind: inlineAuth.kind || 'msgraph_oauth',
      };
      assertMsGraphProviderConfig(runtimeAuthState);
      return runtimeAuthState;
    }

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
      throw new MsGraphApiError(error?.message || 'credential_load_failed', {
        status: 401,
        code: error?.code || 'credential_error',
        revoked: false,
      });
    }

    if (loaded.status === 'revoked') {
      throw new MsGraphApiError('Microsoft Graph 凭证已被吊销', {
        status: 401,
        code: 'credential_revoked',
        revoked: true,
      });
    }
    if (loaded.status === 'invalid') {
      throw new MsGraphApiError('Microsoft Graph 凭证无效', {
        status: 401,
        code: 'credential_invalid',
        revoked: false,
      });
    }

    const baseData = loaded.data && typeof loaded.data === 'object' ? loaded.data : {};
    runtimeAuthState = {
      ...inlineAuth,
      ...baseData,
      storedBaseData: baseData,
      hasStoredCredential: true,
      kind: loaded.kind,
      expiresAt: baseData.expiresAt ?? loaded.expiresAt ?? inlineAuth.expiresAt ?? null,
    };
    assertMsGraphProviderConfig(runtimeAuthState);
    return runtimeAuthState;
  }

  async function requestWithRetry(makeRequest) {
    let attempt = 0;
    while (true) {
      try {
        return await makeRequest();
      } catch (error) {
        if (error?.name === 'AssertionError' || error?.code === 'ERR_ASSERTION') {
          throw error;
        }
        const isTransientNetwork = !(error instanceof MsGraphApiError);
        const retryable = error instanceof MsGraphApiError ? error.retryable : isTransientNetwork;
        if (!retryable || attempt >= maxRetries) {
          throw error;
        }
        const backoff = Math.min(maxRetryMs, baseRetryMs * (2 ** attempt));
        const waitMs = error?.retryAfterMs != null ? Math.min(maxRetryMs, error.retryAfterMs) : backoff;
        attempt += 1;
        await sleep(waitMs);
      }
    }
  }

  async function refreshAccessToken(authState) {
    assertMsGraphProviderConfig(authState);
    if (pendingRefresh) return pendingRefresh;

    pendingRefresh = (async () => {
      assertMsGraphProviderConfig(authState);
      if (!authState?.refreshToken) {
        throw new MsGraphApiError('缺少 OAuth2 refresh_token，无法续期', {
          status: 401,
          code: 'missing_refresh_token',
          revoked: true,
        });
      }

      const tenantId = authState.tenantId || 'common';
      const tokenUrl =
        authState.tokenUrl || `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

      const form = new URLSearchParams();
      form.set('grant_type', 'refresh_token');
      form.set('refresh_token', authState.refreshToken);
      if (authState.clientId) form.set('client_id', authState.clientId);
      if (authState.clientSecret) form.set('client_secret', authState.clientSecret);
      if (authState.scope) form.set('scope', authState.scope);

      const tokenJson = await requestWithRetry(async () => {
        const response = await fetchRequest(new URL(tokenUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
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
          const oauthErr = String(parsed?.error || '').toLowerCase();
          const isRevoked =
            response.status === 401 ||
            response.status === 403 ||
            REVOKED_OAUTH_ERRORS.has(oauthErr);

          throw new MsGraphApiError(
            `Microsoft OAuth2 续期失败 HTTP ${response.status}${oauthErr ? ` (${oauthErr})` : ''}`,
            {
              status: response.status,
              code: oauthErr || `http_${response.status}`,
              retryable: is429 || is5xx,
              rateLimited: is429,
              revoked: isRevoked,
              retryAfterMs,
            },
          );
        }

        if (!parsed?.access_token) {
          throw new MsGraphApiError('OAuth2 续期响应缺少 access_token', {
            status: response.status,
            code: 'invalid_token_response',
            revoked: true,
          });
        }
        return parsed;
      });

      const refreshNowMs = now();
      const nextAccessToken = tokenJson.access_token;
      const nextRefreshToken = tokenJson.refresh_token || authState.refreshToken;
      const expiresInSec = Number(tokenJson.expires_in);
      const nextExpiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
        ? new Date(refreshNowMs + expiresInSec * 1_000).toISOString()
        : null;

      authState.accessToken = nextAccessToken;
      authState.refreshToken = nextRefreshToken;
      authState.expiresAt = nextExpiresAt;

      if (authState.hasStoredCredential) {
        const nextPayload = {
          ...(authState.storedBaseData || {}),
          ...(authState.clientId ? { clientId: authState.clientId } : {}),
          ...(authState.clientSecret ? { clientSecret: authState.clientSecret } : {}),
          ...(authState.tenantId ? { tenantId: authState.tenantId } : {}),
          ...(authState.tokenUrl ? { tokenUrl: authState.tokenUrl } : {}),
          ...(authState.scope ? { scope: authState.scope } : {}),
          accessToken: nextAccessToken,
          refreshToken: nextRefreshToken,
          expiresAt: nextExpiresAt,
        };
        authState.storedBaseData = nextPayload;
        store.saveConnectionCredential({
          connectionId,
          kind: authState.kind || 'msgraph_oauth',
          payload: nextPayload,
          expiresAt: nextExpiresAt,
          status: 'active',
          nowMs: refreshNowMs,
        });
      }

      return authState;
    })().finally(() => {
      pendingRefresh = null;
    });

    return pendingRefresh;
  }

  async function ensureValidToken(authState, { forceRefresh = false, nowMs = now() } = {}) {
    assertMsGraphProviderConfig(authState);
    const expiresMs = authState.expiresAt ? Date.parse(authState.expiresAt) : NaN;
    const isExpiring = Number.isFinite(expiresMs) && expiresMs <= nowMs + tokenRefreshSkewMs;

    if (forceRefresh || !authState.accessToken || isExpiring) {
      if (authState.refreshToken) {
        await refreshAccessToken(authState);
      } else if (forceRefresh || !authState.accessToken) {
        throw new MsGraphApiError('Microsoft Graph 令牌缺失或已过期且无 refresh_token', {
          status: 401,
          code: 'token_expired',
          revoked: true,
        });
      }
    }
    return authState.accessToken;
  }

  async function graphGet(urlStr, { authState, responseType = 'json', allowNotFound = false, calendar = false, nowMs = now() } = {}) {
    assertMsGraphProviderConfig(authState);
    for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
      const accessToken = await ensureValidToken(authState, {
        forceRefresh: authAttempt > 0,
        nowMs: now(),
      });

      try {
        return await requestWithRetry(async () => {
          const response = await fetchRequest(new URL(urlStr), {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              ...(calendar ? { Prefer: 'outlook.timezone="UTC"' } : {}),
              Accept: responseType === 'buffer' ? 'message/rfc822, application/octet-stream, */*' : 'application/json',
            },
            signal: AbortSignal.timeout(requestTimeoutMs),
            ...(calendar ? { redirect: 'error' } : {}),
          });

          if (allowNotFound && (response.status === 404 || response.status === 405 || response.status === 501)) {
            return null;
          }

          if (!response.ok) {
            const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), now());
            let errBody = null;
            try {
              errBody = await response.json();
            } catch {
              errBody = null;
            }
            const errCode = errBody?.error?.code || errBody?.error || null;
            const errMsg = errBody?.error?.message || `Microsoft Graph HTTP ${response.status}`;
            const is429 = response.status === 429;
            const is5xx = response.status >= 500;
            const is401 = response.status === 401;
            const is403 = response.status === 403;

            throw new MsGraphApiError(errMsg, {
              status: response.status,
              code: errCode,
              retryable: is429 || is5xx,
              rateLimited: is429,
              tokenInvalid: is401,
              revoked: is403 || (is401 && (!authState.refreshToken || authAttempt > 0)),
              retryAfterMs,
            });
          }

          if (responseType === 'buffer') {
            const arrBuf = await response.arrayBuffer();
            const buf = Buffer.from(arrBuf);
            return buf.length > 0 ? buf : null;
          }
          return await response.json();
        });
      } catch (error) {
        if (error instanceof MsGraphApiError && error.tokenInvalid && authAttempt === 0 && authState.refreshToken) {
          authState.accessToken = null;
          continue;
        }
        throw error;
      }
    }
    return null;
  }

  function buildInitialDeltaUrl(folderCfg) {
    const url = new URL(`${graphBaseUrl}/${userSegment}/mailFolders/${encodeURIComponent(folderCfg.id)}/messages/delta`);
    url.searchParams.set('$select', DEFAULT_SELECT_FIELDS);
    if (pageSize != null) {
      url.searchParams.set('$top', String(pageSize));
    }
    return url.toString();
  }

  function markAuthFailure(error, authState, prevState, folderCfg, pagesFetched, nowMs) {
    const isRevoked = Boolean(error?.revoked);
    const coverageStatus = isRevoked ? 'gap' : pagesFetched > 0 ? 'partial' : 'gap';
    const liveConn = store.listConnectionMetadata({ connectionId, nowMs })[0] || null;
    const preserveStatus = !isRevoked && (liveConn?.status === 'revoked' || liveConn?.status === 'paused');
    const connectionStatus = isRevoked ? 'revoked' : preserveStatus ? liveConn.status : 'error';

    if (isRevoked && authState?.hasStoredCredential) {
      store.markCredentialStatus({
        connectionId,
        kind: authState.kind || 'msgraph_oauth',
        status: 'revoked',
        connectionStatus: 'revoked',
        touchLastSyncedAt: false,
        nowMs,
      });
    }

    store.setSyncCursor({
      connection: connectionObj,
      scopeKey: folderCfg.scopeKey,
      value: JSON.stringify({
        ...(prevState || {}),
        connectionId,
        folderId: folderCfg.id,
        deltaLink: prevState?.deltaLink || null,
        pagesFetchedBeforeError: pagesFetched,
        lastError: error instanceof Error ? error.message : String(error),
      }),
      coverageStatus,
      connectionStatus,
      nowMs,
    });

    return {
      ok: false,
      connectionId,
      folder: folderCfg.scopeKey,
      folderId: folderCfg.id,
      deltaLink: prevState?.deltaLink || null,
      pagesFetched,
      coverageStatus,
      revoked: isRevoked,
      code: error?.code || null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  async function syncFolder(folderInput, { nowMs = now(), fetchMime: overrideFetchMime, fetchAttachments: overrideFetchAttachments } = {}) {
    const folderCfg = normalizeFolderConfig(folderInput);
    const useFetchMime = overrideFetchMime ?? fetchMime;
    const useFetchAttachments = overrideFetchAttachments ?? fetchAttachments;
    const prevCursor = store.getSyncCursor(connectionId, folderCfg.scopeKey);
    const prevState = prevCursor?.parsedValue || null;
    const prevDeltaLink = prevState?.deltaLink || null;

    let authState = null;
    let pagesFetched = 0;

    try {
      authState = loadAuthState(nowMs);
      await ensureValidToken(authState, { nowMs });

      const rawItems = [];
      let nextUrl = prevDeltaLink || buildInitialDeltaUrl(folderCfg);
      let nextDeltaLink = prevDeltaLink;
      const visitedPages = new Set();

      while (nextUrl) {
        if (visitedPages.has(nextUrl)) {
          throw new MsGraphApiError('Microsoft Graph 分页游标循环', { status: 500 });
        }
        visitedPages.add(nextUrl);

        const page = await graphGet(nextUrl, { authState, responseType: 'json', nowMs });
        if (!page || !Array.isArray(page.value)) {
          throw new MsGraphApiError('Microsoft Graph 未返回有效的邮件分页列表', { status: 502 });
        }
        pagesFetched += 1;
        rawItems.push(...page.value);

        if (page['@odata.deltaLink']) {
          nextDeltaLink = page['@odata.deltaLink'];
        }
        nextUrl = page['@odata.nextLink'] || null;
      }

      const activeMessages = [];
      const removedIds = [];
      for (const item of rawItems) {
        if (!item?.id) continue;
        if (item['@removed']) {
          if (item['@removed']?.reason === 'deleted') {
            removedIds.push(item.id);
          }
          continue;
        }
        activeMessages.push(item);
      }

      const sourcesBatch = [];
      const fetchedRecords = [];
      let crossFolderMatchesCount = 0;

      for (const msg of activeMessages) {
        let rawMimeBuf = decodeInlineMime(msg);
        if (!rawMimeBuf && useFetchMime) {
          const mimeUrl = `${graphBaseUrl}/${userSegment}/messages/${encodeURIComponent(msg.id)}/$value`;
          rawMimeBuf = await graphGet(mimeUrl, {
            authState,
            responseType: 'buffer',
            allowNotFound: true,
            nowMs,
          });
        }

        let rawEmlMeta = null;
        let rawJsonMeta = null;
        let parsedMime = null;
        if (rawMimeBuf) {
          rawEmlMeta = await writeRawBlob(store.vaultDir, rawMimeBuf, 'eml');
          parsedMime = parseRawEmail(rawMimeBuf);
        } else {
          const jsonBytes = Buffer.from(JSON.stringify(msg, null, 2), 'utf8');
          rawJsonMeta = await writeRawBlob(store.vaultDir, jsonBytes, 'json');
        }

        let rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : null;
        const mimeAlreadyHasAttachments = Boolean(parsedMime && Array.isArray(parsedMime.attachments) && parsedMime.attachments.length > 0);
        if (!rawAttachments && !mimeAlreadyHasAttachments && msg.hasAttachments && useFetchAttachments) {
          const attUrl = `${graphBaseUrl}/${userSegment}/messages/${encodeURIComponent(msg.id)}/attachments`;
          const attResp = await graphGet(attUrl, {
            authState,
            responseType: 'json',
            allowNotFound: true,
            nowMs,
          });
          if (attResp && Array.isArray(attResp.value)) {
            rawAttachments = attResp.value;
          }
        }

        const parsed = parseGraphMessage(msg, { parsedMime, rawAttachments });
        const fromAddr = parsed.from[0] || parsed.sender[0] || { name: '', address: 'unknown@unknown.invalid' };
        const senderHeaderAddr = parsed.sender[0] || null;
        const normFrom = normalizeNativeId('email', fromAddr.address);
        const normSender = senderHeaderAddr?.address ? normalizeNativeId('email', senderHeaderAddr.address) : null;
        const isDelegated = Boolean(normSender && normFrom && normSender !== normFrom);

        const extraFromAttrs = [];
        if (parsed.replyTo[0]?.address) {
          const normReplyTo = normalizeNativeId('email', parsed.replyTo[0].address);
          if (normReplyTo && normReplyTo !== normFrom) {
            extraFromAttrs.push({
              type: 'reply_to',
              rawValue: parsed.replyTo[0].address,
              normValue: normReplyTo,
              authority: 'observed',
              source: 'email_header',
            });
          }
        }

        const senderObj = buildEmailIdentityObj(fromAddr, {
          source: 'email_header_from',
          extraAttrs: extraFromAttrs,
        });
        const delegateObj = isDelegated
          ? buildEmailIdentityObj(senderHeaderAddr, { source: 'email_header_sender' })
          : null;

        const priorClues = parsed.messageIdKey
          ? store.findEmailCluesByMessageId(connectionId, parsed.messageIdKey)
          : [];
        const crossFolderMatches = priorClues
          .filter((c) => c.folder !== folderCfg.scopeKey)
          .map((c) => ({
            sourceVersionId: c.source_version_id,
            folder: c.folder,
            uidValidity: c.uid_validity,
            uid: c.uid,
          }));
        if (crossFolderMatches.length > 0) crossFolderMatchesCount += 1;

        const occurredAt = parsed.dateIso || new Date(nowMs).toISOString();
        const nativeId = `msgraph:${folderCfg.id}:${msg.id}`;

        sourcesBatch.push({
          nativeId,
          channel: 'email',
          occurredAt,
          allowedScope: folderCfg.allowedScope,
          sender: senderObj,
          delegate: delegateObj,
          text: parsed.text,
          metadata: {
            provider: 'msgraph',
            folder: folderCfg.scopeKey,
            folderId: folderCfg.id,
            graphMessageId: msg.id,
            conversationId: msg.conversationId || null,
            isRead: msg.isRead ?? null,
            subject: parsed.subject,
            messageId: parsed.messageId,
            messageIdNormalized: parsed.messageIdKey,
            inReplyTo: parsed.inReplyTo,
            references: parsed.references,
            from: parsed.from,
            senderHeader: parsed.sender,
            isDelegated,
            replyTo: parsed.replyTo,
            to: parsed.to,
            cc: parsed.cc,
            bodyContentType: parsed.bodyContentType,
            ...(rawEmlMeta ? {
              rawEml: {
                relativePath: rawEmlMeta.relativePath,
                contentHash: rawEmlMeta.contentHash,
                bytes: rawEmlMeta.bytes,
              },
            } : {}),
            ...(rawJsonMeta ? {
              rawGraphJson: {
                relativePath: rawJsonMeta.relativePath,
                contentHash: rawJsonMeta.contentHash,
                bytes: rawJsonMeta.bytes,
              },
            } : {}),
            attachments: parsed.attachments,
            unparsedAttachments: parsed.unparsedAttachments,
            hasUnparsedAttachments: parsed.hasUnparsedAttachments,
            coverageGaps: parsed.coverageGaps,
            crossFolderMatches,
          },
          mailClue: {
            folder: folderCfg.scopeKey,
            uidValidity: 'msgraph',
            uid: 0,
            messageId: parsed.messageIdKey,
            inReplyTo: parsed.inReplyToKey,
            references: parsed.references,
            fromAddress: normFrom,
            senderAddress: normSender || normFrom,
            isDelegated,
            hasUnparsedAttachments: parsed.hasUnparsedAttachments,
            attachments: parsed.attachments,
          },
        });

        fetchedRecords.push({
          graphMessageId: msg.id,
          nativeId,
          messageId: parsed.messageId,
          isDelegated,
          hasUnparsedAttachments: parsed.hasUnparsedAttachments,
          crossFolderMatches,
        });
      }

      let retractedCount = 0;
      for (const removedId of removedIds) {
        const res = store.retractSource({
          connectionId,
          nativeId: `msgraph:${folderCfg.id}:${removedId}`,
          nowMs,
        });
        if (res.found) retractedCount += res.retractedCount;
      }

      const cursorPayload = JSON.stringify({
        connectionId,
        folder: folderCfg.scopeKey,
        folderId: folderCfg.id,
        deltaLink: nextDeltaLink,
        pagesFetched,
        fetchedCount: activeMessages.length,
        lastSyncedAt: new Date(nowMs).toISOString(),
      });

      let createdCount = 0;
      let deduplicatedCount = 0;
      if (sourcesBatch.length > 0) {
        const ingestRes = await store.ingestSources({
          connection: connectionObj,
          project: folderCfg.projectId
            ? { id: folderCfg.projectId, name: folderCfg.projectName || folderCfg.displayName }
            : null,
          sources: sourcesBatch,
          cursor: {
            scopeKey: folderCfg.scopeKey,
            value: cursorPayload,
            coverageStatus: 'complete',
          },
          enqueueIfAllDuplicate: false,
          nowMs,
        });
        createdCount = ingestRes.sources.filter((s) => s.created).length;
        deduplicatedCount = ingestRes.sources.length - createdCount;
      } else {
        store.setSyncCursor({
          connection: connectionObj,
          scopeKey: folderCfg.scopeKey,
          value: cursorPayload,
          coverageStatus: 'complete',
          connectionStatus: 'active',
          nowMs,
        });
      }

      return {
        ok: true,
        connectionId,
        folder: folderCfg.scopeKey,
        folderId: folderCfg.id,
        deltaLink: nextDeltaLink,
        pagesFetched,
        fetchedCount: activeMessages.length,
        createdCount,
        deduplicatedCount,
        retractedCount,
        crossFolderMatches: crossFolderMatchesCount,
        coverageStatus: 'complete',
        records: fetchedRecords,
      };
    } catch (error) {
      return markAuthFailure(error, authState, prevState, folderCfg, pagesFetched, nowMs);
    }
  }

  async function syncAll(options = {}) {
    const results = [];
    for (const folder of folders) {
      results.push(await syncFolder(folder, options));
    }
    if (connectionConfig.scope?.calendar?.enabled === true && !results.some((result) => result.revoked)) {
      const nowMs = now();
      let authState;
      const calendarResult = await syncMsGraphCalendar({
        store, connectionId, graphBaseUrl, nowMs,
        async getPage(url) {
          authState ??= loadAuthState(nowMs);
          return graphGet(url, { authState, calendar: true, nowMs });
        },
        getAccessToken: () => authState?.accessToken,
      });
      if (calendarResult) results.push(calendarResult);
    }
    return results;
  }

  return {
    syncFolder,
    syncAll,
    getFolders: () => folders.map((f) => ({ ...f })),
    refreshAccessToken: async () => {
      const authState = loadAuthState(now());
      return refreshAccessToken(authState);
    },
  };
}
