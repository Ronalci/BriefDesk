import { randomUUID } from 'node:crypto';
import iconv from 'iconv-lite';
import libmime from 'libmime';
import { EVIDENCE_READ_CONCURRENCY, mapWithConcurrency } from '../db/store/shared.mjs';
import { withImmediateTransaction } from '../db/schema.mjs';
import { normalizeNativeId } from '../db/store.mjs';
import { writeRawBlob } from '../db/vault.mjs';
import {
  buildEmailIdentityObj,
  htmlToPlainText,
  normalizeMessageId,
  parseAddressList,
  parseReferencesHeader,
} from './imap-collector.mjs';

const GMAIL_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DAY_MS = 86_400_000;
const RESOURCE_ID = /^[A-Za-z0-9_-]+$/;
const HISTORY_ID = /^[1-9][0-9]*$/;
const MESSAGE_SCOPE_FIELDS = 'id,labelIds,internalDate,historyId';
const REVOKED_OAUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'access_denied']);
const GMAIL_RETRYABLE_403_REASONS = new Set([
  'ratelimitexceeded',
  'userratelimitexceeded',
  'dailylimitexceeded',
  'backenderror',
]);
const GMAIL_AUTH_403_REASONS = new Set([
  'insufficientpermissions',
  'autherror',
  'accountdeleted',
  'accountdisabled',
  'accessnotconfigured',
  'forbidden',
]);

export class GmailApiError extends Error {
  constructor(code, { status = null, retryable = false, rateLimited = false, retryAfterMs = null, revoked = false } = {}) {
    super(status == null ? `Gmail ${code}` : `Gmail ${code} (HTTP ${status})`);
    this.name = 'GmailApiError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.retryAfterMs = retryAfterMs;
    this.revoked = revoked;
  }
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function classifyGmailHttpError(status, data, { oauth = false } = {}) {
  if (oauth) {
    const oauthError = typeof data?.error === 'string' && REVOKED_OAUTH_ERRORS.has(data.error) ? data.error : null;
    if (oauthError) {
      return { code: oauthError, revoked: true, retryable: false, rateLimited: false };
    }
    if (status === 429 || status >= 500) {
      return { code: `http_${status}`, revoked: false, retryable: true, rateLimited: status === 429 };
    }
    if (status === 401 || status === 403) {
      return { code: `http_${status}`, revoked: true, retryable: false, rateLimited: false };
    }
    return { code: `http_${status}`, revoked: false, retryable: false, rateLimited: false };
  }

  if (status === 403) {
    const errObj = isObject(data?.error) ? data.error : null;
    const rawReasons = Array.isArray(errObj?.errors)
      ? errObj.errors.map((entry) => String(entry?.reason || '').trim()).filter(Boolean)
      : [];
    const matchedRateReason = rawReasons.find((r) => GMAIL_RETRYABLE_403_REASONS.has(r.toLowerCase()));
    if (matchedRateReason) {
      return {
        code: matchedRateReason,
        revoked: false,
        retryable: true,
        rateLimited: matchedRateReason.toLowerCase() !== 'backenderror',
      };
    }

    const matchedAuthReason = rawReasons.find((r) => GMAIL_AUTH_403_REASONS.has(r.toLowerCase()));
    if (matchedAuthReason) {
      return { code: matchedAuthReason, revoked: true, retryable: false, rateLimited: false };
    }

    const errorStatus = String(errObj?.status || '').trim().toUpperCase();
    const errorMessage = String(errObj?.message || '');
    if (
      errorStatus === 'RESOURCE_EXHAUSTED' ||
      /\b(user-?rate limit exceeded|rate limit exceeded|daily limit exceeded|backend error)\b/i.test(errorMessage)
    ) {
      const code = /backend error/i.test(errorMessage)
        ? 'backendError'
        : /daily limit/i.test(errorMessage)
          ? 'dailyLimitExceeded'
          : /user-?rate limit/i.test(errorMessage)
            ? 'userRateLimitExceeded'
            : 'rateLimitExceeded';
      return {
        code,
        revoked: false,
        retryable: true,
        rateLimited: code !== 'backendError',
      };
    }

    return { code: 'http_403', revoked: true, retryable: false, rateLimited: false };
  }

  if (status === 401) {
    return { code: 'http_401', revoked: true, retryable: false, rateLimited: false };
  }
  if (status === 429 || status >= 500) {
    return { code: `http_${status}`, revoked: false, retryable: true, rateLimited: status === 429 };
  }
  return { code: `http_${status}`, revoked: false, retryable: false, rateLimited: false };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(value, nowMs) {
  if (!value?.trim()) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : null;
}

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function arrayField(object, key) {
  const value = object[key];
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  throw new GmailApiError(`invalid_${key}`);
}

function messageId(message) {
  const id = message?.id;
  if (typeof id !== 'string' || !RESOURCE_ID.test(id)) throw new GmailApiError('invalid_message_id');
  return id;
}

function readHistoryId(value) {
  if (typeof value !== 'string' || !HISTORY_ID.test(value)) throw new GmailApiError('invalid_history_id');
  return value;
}

function readInternalDate(value) {
  if ((typeof value !== 'string' || !/^\d+$/.test(value)) && !Number.isSafeInteger(value)) return null;
  const date = new Date(Number(value));
  return Number.isFinite(date.getTime()) ? date : null;
}

function messageScope(message, labelId, sinceMs) {
  const hasLabel = arrayField(message, 'labelIds').includes(labelId);
  const date = readInternalDate(message.internalDate);
  if (hasLabel && sinceMs !== null && !date) throw new GmailApiError('invalid_message_internal_date');
  return { hasLabel, date, inWindow: sinceMs === null || (date !== null && date.getTime() >= sinceMs) };
}

function headerMap(part) {
  const map = new Map();
  for (const header of part.headers || []) {
    if (!header?.name) continue;
    const key = header.name.toLowerCase();
    const values = map.get(key) || [];
    values.push(String(header.value ?? '').replace(/\r?\n[ \t]+/g, ' '));
    map.set(key, values);
  }
  return map;
}

function decodeMimeBody(payload) {
  const plain = [];
  const html = [];
  const attachments = [];
  const coverageGaps = [];

  function visit(part) {
    const headers = headerMap(part);
    const type = libmime.parseHeaderValue(headers.get('content-type')?.[0] || '');
    const disposition = libmime.parseHeaderValue(headers.get('content-disposition')?.[0] || '');
    const contentType = (part.mimeType || type.value || 'text/plain').toLowerCase();
    const filename = libmime.decodeWords(part.filename || disposition.params.filename || type.params.name || '').trim();
    const body = part.body || {};
    const isContainer = contentType.startsWith('multipart/');
    const isBodyText = contentType === 'text/plain' || contentType === 'text/html';

    if (filename || disposition.value.toLowerCase() === 'attachment' || (!isContainer && !isBodyText)) {
      const attachment = {
        id: body.attachmentId || null,
        filename: filename || `attachment-${part.partId || attachments.length + 1}`,
        contentType,
        sizeBytes: Number(body.size) || 0,
        isInline: disposition.value.toLowerCase() === 'inline' || headers.has('content-id'),
        parsed: false,
        status: 'unparsed',
        reason: body.attachmentId ? 'gmail_attachment_not_downloaded' : 'gmail_inline_attachment_not_collected',
      };
      attachments.push(attachment);
      coverageGaps.push(`未解析附件: ${attachment.filename} (${contentType}, ${attachment.sizeBytes} bytes)`);
      // Gmail FULL responses can include attachment bytes inline, including nested attached messages.
      const { data: _data, ...bodyMetadata } = body;
      const { parts: _parts, ...partMetadata } = part;
      return { ...partMetadata, body: bodyMetadata };
    }

    if (isContainer) return { ...part, parts: (part.parts || []).map(visit) };

    if (typeof body.data === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(body.data)
        && body.data.replace(/=+$/, '').length % 4 !== 1) {
      const bytes = Buffer.from(body.data, 'base64url');
      const charset = libmime.normalizeCharset(type.params.charset || 'utf-8');
      let decoded = iconv.encodingExists(charset) ? iconv.decode(bytes, charset) : bytes.toString('utf8');
      if (contentType === 'text/plain' && type.params.format?.toLowerCase() === 'flowed') {
        decoded = libmime.decodeFlowed(decoded, type.params.delsp?.toLowerCase() === 'yes');
      }
      const text = contentType === 'text/html' ? htmlToPlainText(decoded) : decoded.replace(/\r\n/g, '\n').trim();
      if (text) (contentType === 'text/plain' ? plain : html).push(text);
    } else if (body.attachmentId || body.data || body.size > 0) {
      coverageGaps.push(`正文 MIME 部件不可用: ${part.partId || 'root'} (${contentType})`);
    }
    return part;
  }

  const vaultPayload = visit(payload);
  return {
    vaultPayload,
    text: (plain.length ? plain : html).join('\n\n'),
    bodyContentType: plain.length ? 'text/plain' : html.length ? 'text/html' : null,
    attachments,
    coverageGaps,
  };
}

function parseGmailMessage(msg) {
  if (!isObject(msg.payload)) throw new GmailApiError('invalid_message_payload');
  const headers = headerMap(msg.payload);
  const subject = libmime.decodeWords(headers.get('subject')?.[0] || '').trim();
  const msgId = normalizeMessageId(headers.get('message-id')?.[0]);
  const inReplyTo = normalizeMessageId(headers.get('in-reply-to')?.[0]);
  const references = parseReferencesHeader(headers.get('references'));
  const from = parseAddressList(headers.get('from'));
  const sender = parseAddressList(headers.get('sender'));
  const replyTo = parseAddressList(headers.get('reply-to'));
  const to = parseAddressList(headers.get('to'));
  const cc = parseAddressList(headers.get('cc'));
  const headerDateMs = Date.parse(headers.get('date')?.[0]);
  const headerDate = Number.isFinite(headerDateMs) ? new Date(headerDateMs).toISOString() : null;
  const { vaultPayload, bodyContentType, attachments, coverageGaps, text: bodyText } = decodeMimeBody(msg.payload);
  let text = bodyText || String(msg.snippet || '').trim();
  if (!text) {
    if (attachments.length) text = `[邮件无纯文本正文，含未解析附件: ${attachments.map((a) => a.filename).join(', ')}]`;
    else text = subject ? `[主题] ${subject}` : '[空邮件正文]';
  }
  return {
    subject, msgId, inReplyTo, references, from, sender, replyTo, to, cc, headerDate,
    text, vaultPayload, bodyContentType, attachments, coverageGaps,
  };
}

function normalizeLabels(config) {
  const inputs = config.labelIds ?? config.scope?.labelIds;
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('connectionConfig.labelIds must contain approved Gmail labels');
  const labels = new Map();
  const scopeKeys = new Set();
  for (const input of inputs) {
    const label = typeof input === 'string' ? { id: input } : input;
    const id = label?.id ?? label?.labelId;
    if (typeof id !== 'string' || !RESOURCE_ID.test(id)) throw new Error('Invalid Gmail label ID');
    const scopeKey = label.scopeKey || id;
    if (typeof scopeKey !== 'string' || labels.has(id) || scopeKeys.has(scopeKey)) throw new Error('Duplicate or invalid Gmail label scope');
    scopeKeys.add(scopeKey);
    labels.set(id, {
      id,
      scopeKey,
      projectId: label.projectId ?? config.projectId ?? config.scope?.projectId ?? null,
      projectName: label.projectName ?? config.projectName ?? config.scope?.projectName ?? label.displayName ?? id,
      allowedScope: label.allowedScope ?? config.allowedScope ?? config.scope?.allowedScope ?? 'default',
    });
  }
  return labels;
}

function applyHistory(changes, record, labelId) {
  if (!isObject(record)) throw new GmailApiError('invalid_history_record');
  const added = arrayField(record, 'messagesAdded');
  const deleted = arrayField(record, 'messagesDeleted');
  const labelsAdded = arrayField(record, 'labelsAdded');
  const labelsRemoved = arrayField(record, 'labelsRemoved');
  const candidates = added.length || deleted.length || labelsAdded.length || labelsRemoved.length
    ? added.map((entry) => entry?.message)
    : arrayField(record, 'messages');

  for (const candidate of candidates) {
    const id = messageId(candidate);
    if (candidate.labelIds === undefined || arrayField(candidate, 'labelIds').includes(labelId)) changes.set(id, true);
  }
  for (const entry of labelsAdded) {
    if (arrayField(entry, 'labelIds').includes(labelId)) changes.set(messageId(entry.message), true);
  }
  for (const entry of labelsRemoved) {
    if (arrayField(entry, 'labelIds').includes(labelId)) changes.set(messageId(entry.message), false);
  }
  for (const entry of deleted) changes.set(messageId(entry?.message), false);
}

export function createGmailCollector({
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
} = {}) {
  if (!store) throw new Error('store is required');
  if (!connectionConfig?.id) throw new Error('connectionConfig.id is required');

  const connectionId = connectionConfig.id;
  const labels = normalizeLabels(connectionConfig);
  const lookbackDays = connectionConfig.lookbackDays ?? connectionConfig.scope?.lookbackDays ?? 30;
  const pageSize = connectionConfig.pageSize ?? 100;
  if (!Number.isSafeInteger(lookbackDays) || lookbackDays < 1) throw new Error('lookbackDays must be a positive integer');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new Error('pageSize must be between 1 and 500');

  const connection = {
    id: connectionId,
    channel: connectionConfig.channel || 'gmail',
    tenantKey: connectionConfig.tenantKey || '',
    displayName: connectionConfig.displayName || connectionId,
    scope: { provider: 'gmail', labelIds: [...labels.keys()], lookbackDays },
  };
  const inlineAuth = connectionConfig.auth ?? connectionConfig.oauth;

  function checkCredential(meta) {
    if (!meta) throw new GmailApiError('credential_missing');
    if (meta.status === 'revoked') throw new GmailApiError('credential_revoked', { revoked: true });
    if (meta.status === 'invalid') throw new GmailApiError('credential_invalid');
  }

  function getConnectionRow() {
    return store.db.prepare('SELECT id, status, scope_json FROM connection WHERE id = ?').get(connectionId);
  }

  const initialConfigScopeJson = JSON.stringify(connectionConfig.scope || {});
  const hasExplicitTopLevelLabels = Array.isArray(connectionConfig.labelIds) && connectionConfig.labelIds.length > 0;

  function connectionScopeAllowsLabel(connRow, labelId, { initialScopeJson = null } = {}) {
    if (!connRow?.scope_json) return true;
    let parsed;
    try {
      parsed = JSON.parse(connRow.scope_json);
    } catch {
      return false;
    }
    if (!Array.isArray(parsed?.labelIds)) return true;
    if (parsed.labelIds.length === 0) return false;
    const includesLabel = parsed.labelIds.some(
      (entry) => (typeof entry === 'string' ? entry : entry?.id ?? entry?.labelId) === labelId,
    );
    if (includesLabel) return true;
    // If scope_json changed mid-sync or differs from the initial config.scope, strictly enforce DB scope.
    if (initialScopeJson !== null && connRow.scope_json !== initialScopeJson) return false;
    // Allow legacy fixtures that pass top-level connectionConfig.labelIds superseding an unchanged config.scope.
    if (hasExplicitTopLevelLabels && connRow.scope_json === initialConfigScopeJson) return true;
    return false;
  }

  function assertConnectionUsable(labelId, { allowMissing = false, initialScopeJson = null } = {}) {
    const row = getConnectionRow();
    if (!row) {
      if (allowMissing) return null;
      throw new GmailApiError('connection_missing');
    }
    if (row.status === 'revoked') throw new GmailApiError('connection_revoked', { revoked: true });
    if (row.status === 'paused') throw new GmailApiError('connection_paused');
    if (labelId && !connectionScopeAllowsLabel(row, labelId, { initialScopeJson })) {
      throw new GmailApiError('label_scope_revoked');
    }
    return row;
  }

  function assertCredentialRevision(auth, nowMs = now()) {
    const currentMeta = store.getCredentialMetadata({ connectionId, kind: auth.kind, nowMs });
    checkCredential(currentMeta);
    if (
      auth.revision &&
      (currentMeta.id !== auth.revision.id ||
        currentMeta.updatedAt !== auth.revision.updatedAt ||
        currentMeta.keyVersion !== auth.revision.keyVersion)
    ) {
      throw new GmailApiError('credential_revision_mismatch');
    }
    return currentMeta;
  }

  async function withConnectionStatusGuard(fn) {
    const triggerName = `gmail_guard_conn_${randomUUID().replace(/-/g, '')}`;
    store.db.exec(`
      CREATE TEMP TRIGGER "${triggerName}"
      BEFORE UPDATE ON connection
      WHEN OLD.id = ${sqlLiteral(connectionId)}
        AND NEW.status = 'active'
        AND OLD.status IN ('revoked', 'paused')
      BEGIN
        SELECT RAISE(ABORT, 'gmail_connection_not_active');
      END
    `);
    try {
      return await fn();
    } finally {
      try {
        store.db.exec(`DROP TRIGGER IF EXISTS temp."${triggerName}"`);
      } catch {
        // ignore cleanup error
      }
    }
  }

  function saveRefreshedCredentialGuarded(auth, { payload, expiresAt, nowMs }) {
    const triggerName = `gmail_guard_cred_${randomUUID().replace(/-/g, '')}`;
    const revisionClause = auth.revision
      ? `OR OLD.id != ${sqlLiteral(auth.revision.id)}
         OR OLD.updated_at != ${sqlLiteral(auth.revision.updatedAt)}
         OR OLD.key_version != ${Number(auth.revision.keyVersion)}`
      : '';
    store.db.exec(`
      CREATE TEMP TRIGGER "${triggerName}"
      BEFORE UPDATE ON credential
      WHEN OLD.connection_id = ${sqlLiteral(connectionId)}
        AND OLD.kind = ${sqlLiteral(auth.kind)}
        AND (
          OLD.status = 'revoked'
          ${revisionClause}
          OR EXISTS (
            SELECT 1 FROM connection
            WHERE id = OLD.connection_id AND status IN ('revoked', 'paused')
          )
        )
      BEGIN
        SELECT RAISE(ABORT, 'gmail_credential_revoked_or_changed');
      END
    `);
    try {
      return store.saveConnectionCredential({ connectionId, kind: auth.kind, payload, expiresAt, nowMs });
    } catch (error) {
      if (String(error?.message || '').includes('gmail_credential_revoked_or_changed')) {
        const liveConn = getConnectionRow();
        const liveCred = store.getCredentialMetadata({ connectionId, kind: auth.kind, nowMs });
        if (liveConn?.status === 'revoked' || liveCred?.status === 'revoked') {
          throw new GmailApiError('credential_revoked', { revoked: true });
        }
        if (liveConn?.status === 'paused') {
          throw new GmailApiError('connection_paused');
        }
        throw new GmailApiError('credential_revision_mismatch');
      }
      throw error;
    } finally {
      try {
        store.db.exec(`DROP TRIGGER IF EXISTS temp."${triggerName}"`);
      } catch {
        // ignore cleanup error
      }
    }
  }

  function loadAuthState(nowMs, labelId = null) {
    assertConnectionUsable(labelId, { allowMissing: true });
    let meta = store.getCredentialMetadata({ connectionId, nowMs });
    if (!meta && (inlineAuth?.accessToken || inlineAuth?.refreshToken)) {
      const { kind = 'gmail_oauth', expiresAt = null, ...payload } = inlineAuth;
      if (!store.listConnectionMetadata({ connectionId, nowMs }).length) store.upsertConnectionConfig({ ...connection, nowMs });
      meta = store.saveConnectionCredential({ connectionId, kind, payload, expiresAt, nowMs });
    }
    checkCredential(meta);
    let loaded;
    try {
      loaded = store.loadConnectionCredential({ connectionId, kind: meta.kind, allowNonActive: true, nowMs });
    } catch (error) {
      if (error?.code !== 'credential_decryption_failed') throw error;
      store.markCredentialStatus({ connectionId, kind: meta.kind, status: 'invalid', nowMs });
      throw new GmailApiError('credential_decryption_failed');
    }
    checkCredential(loaded);
    if (!isObject(loaded?.data)) throw new GmailApiError('invalid_credential_payload');
    const payload = { ...loaded.data, expiresAt: loaded.expiresAt ?? loaded.data.expiresAt ?? null };
    return {
      kind: loaded.kind,
      payload,
      labelId,
      revision: {
        id: loaded.id,
        updatedAt: loaded.updatedAt,
        keyVersion: loaded.keyVersion,
      },
    };
  }

  async function requestJson(url, options, { oauth = false } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      let error;
      try {
        const response = await fetchRequest(url, {
          ...options,
          redirect: 'error',
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
        const data = await response.json().catch(() => null);
        if (response.ok && isObject(data)) return data;
        if (response.ok) throw new GmailApiError('invalid_json_response', { status: response.status, retryable: true });

        const status = response.status;
        const classified = classifyGmailHttpError(status, data, { oauth });
        throw new GmailApiError(classified.code, {
          status,
          revoked: classified.revoked,
          retryable: classified.retryable,
          rateLimited: classified.rateLimited,
          retryAfterMs: parseRetryAfterMs(response.headers?.get('retry-after'), now()),
        });
      } catch (requestError) {
        if (requestError?.code === 'ERR_ASSERTION') throw requestError;
        error = requestError instanceof GmailApiError ? requestError : new GmailApiError('network_error', { retryable: true });
      }
      if (!error.retryable || attempt >= maxRetries) throw error;
      const delay = error.retryAfterMs != null
        ? Math.min(maxRetryMs, error.retryAfterMs)
        : Math.min(maxRetryMs, baseRetryMs * (2 ** attempt));
      await sleep(delay);
    }
  }

  async function refreshAccessToken(auth) {
    const { clientId, clientSecret, refreshToken } = auth.payload;
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (clientId) form.set('client_id', clientId);
    if (clientSecret) form.set('client_secret', clientSecret);
    const token = await requestJson(new URL(TOKEN_URL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    }, { oauth: true });
    const refreshedAt = now();
    const lifetime = Number(token.expires_in);
    const expires = new Date(refreshedAt + lifetime * 1_000);
    if (typeof token.access_token !== 'string' || !token.access_token || !(lifetime > 0) || !Number.isFinite(expires.getTime())) {
      throw new GmailApiError('invalid_token_response');
    }

    assertConnectionUsable(auth.labelId, { allowMissing: false });
    assertCredentialRevision(auth, refreshedAt);
    const expiresAt = expires.toISOString();
    const payload = { ...auth.payload, accessToken: token.access_token, refreshToken: token.refresh_token || refreshToken, expiresAt };
    const savedMeta = saveRefreshedCredentialGuarded(auth, { payload, expiresAt, nowMs: refreshedAt });
    auth.payload = payload;
    auth.revision = {
      id: savedMeta.id,
      updatedAt: savedMeta.updatedAt,
      keyVersion: savedMeta.keyVersion,
    };
  }

  async function gmailGet(auth, path, params) {
    const url = new URL(path, GMAIL_URL);
    url.search = new URLSearchParams(params).toString();
    const send = () => requestJson(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth.payload.accessToken}`, Accept: 'application/json' },
    });

    const expiresMs = Date.parse(auth.payload.expiresAt);
    if (auth.payload.refreshToken && (!auth.payload.accessToken || expiresMs <= now() + tokenRefreshSkewMs)) {
      await refreshAccessToken(auth);
    }
    if (!auth.payload.accessToken || Date.parse(auth.payload.expiresAt) <= now()) {
      throw new GmailApiError('access_token_unavailable', { revoked: true });
    }
    try {
      return await send();
    } catch (error) {
      if (error.status !== 401 || !auth.payload.refreshToken) throw error;
    }
    await refreshAccessToken(auth);
    return send();
  }

  async function getMessage(auth, id, fields = null) {
    let msg;
    try {
      msg = await gmailGet(auth, `messages/${id}`, { format: 'full', ...(fields ? { fields } : {}) });
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
    if (msg.id !== id) throw new GmailApiError('mismatched_message_id');
    return msg;
  }

  async function paginate(auth, path, params, onPage, firstPage = null) {
    const visited = new Set();
    let page = firstPage ?? await gmailGet(auth, path, params);
    while (true) {
      onPage(page);
      const token = page.nextPageToken;
      if (token == null || token === '') return page;
      if (typeof token !== 'string' || visited.has(token)) throw new GmailApiError('invalid_or_repeated_page_token');
      visited.add(token);
      page = await gmailGet(auth, path, { ...params, pageToken: token });
    }
  }

  async function collectBackfill(auth, labelId, sinceMs, expiredHistoryId, changes, countPage) {
    // Include the boundary second in the search and recheck Gmail's exact timestamp on each detail.
    const searchStart = Math.max(0, Math.floor((sinceMs - 1) / 1_000));
    const params = { labelIds: labelId, includeSpamTrash: true, q: `after:${searchStart}`, maxResults: pageSize };
    const probe = await gmailGet(auth, 'messages', params);
    const first = arrayField(probe, 'messages')[0];
    let historyId = null;
    if (first) {
      const seed = await getMessage(auth, messageId(first), MESSAGE_SCOPE_FIELDS);
      if (seed) {
        const { hasLabel, inWindow } = messageScope(seed, labelId, sinceMs);
        if (hasLabel && inWindow) {
          const candidate = readHistoryId(seed.historyId);
          if (!expiredHistoryId || BigInt(candidate) > BigInt(expiredHistoryId)) historyId = candidate;
        }
      }
    }

    // Start the full scan after reading the anchor so concurrent changes can be replayed from it.
    await paginate(auth, 'messages', params, (page) => {
      for (const entry of arrayField(page, 'messages')) changes.set(messageId(entry), true);
      countPage();
    }, first ? null : probe);
    return historyId;
  }

  async function prepareSource(label, { message, date }, nowMs) {
    const parsed = parseGmailMessage(message);
    const author = parsed.from[0] || parsed.sender[0] || { name: '', address: 'unknown@unknown.invalid' };
    const delegateAddress = parsed.sender[0];
    const fromNorm = normalizeNativeId('email', author.address);
    const senderNorm = normalizeNativeId('email', delegateAddress?.address);
    const isDelegated = Boolean(senderNorm && senderNorm !== fromNorm);
    const extraAttrs = parsed.replyTo.filter((addr) => normalizeNativeId('email', addr.address) !== fromNorm).map((addr) => ({
      type: 'reply_to', rawValue: addr.address, normValue: normalizeNativeId('email', addr.address), authority: 'observed', source: 'email_header',
    }));
    const labelIds = message.labelIds.filter((id) => id === label.id || id === 'UNREAD');
    const raw = { ...message, labelIds, payload: parsed.vaultPayload };
    const { relativePath, contentHash, bytes } = await writeRawBlob(store.vaultDir, JSON.stringify(raw, null, 2), 'json');
    const hasUnparsedAttachments = parsed.attachments.length > 0;
    return {
      nativeId: `gmail:${label.id}:${message.id}`,
      channel: 'email',
      occurredAt: date?.toISOString() ?? parsed.headerDate ?? new Date(nowMs).toISOString(),
      allowedScope: label.allowedScope,
      sender: buildEmailIdentityObj(author, { source: 'email_header_from', extraAttrs }),
      delegate: isDelegated ? buildEmailIdentityObj(delegateAddress, { source: 'email_header_sender' }) : null,
      text: parsed.text,
      metadata: {
        provider: 'gmail',
        folder: label.scopeKey,
        labelId: label.id,
        labelIds,
        gmailMessageId: message.id,
        threadId: message.threadId || null,
        isRead: !labelIds.includes('UNREAD'),
        subject: parsed.subject,
        messageId: parsed.msgId.raw,
        messageIdNormalized: parsed.msgId.key,
        inReplyTo: parsed.inReplyTo.raw,
        references: parsed.references,
        from: parsed.from,
        senderHeader: parsed.sender,
        isDelegated,
        replyTo: parsed.replyTo,
        to: parsed.to,
        cc: parsed.cc,
        bodyContentType: parsed.bodyContentType,
        rawGmailJson: { relativePath, contentHash, bytes },
        attachments: parsed.attachments,
        unparsedAttachments: parsed.attachments,
        hasUnparsedAttachments,
        coverageGaps: parsed.coverageGaps,
      },
      mailClue: {
        folder: label.scopeKey,
        uidValidity: 'gmail',
        uid: 0,
        messageId: parsed.msgId.key,
        inReplyTo: parsed.inReplyTo.key,
        references: parsed.references,
        fromAddress: fromNorm,
        senderAddress: senderNorm || fromNorm,
        isDelegated,
        hasUnparsedAttachments,
        attachments: parsed.attachments,
      },
    };
  }

  async function syncApprovedLabel(label, { nowMs = now() } = {}) {
    const scopeKey = label.scopeKey;
    const savedRow = store.getSyncCursor(connectionId, scopeKey);
    const expectedCursorValue = savedRow ? savedRow.cursorValue : null;
    const expectedCursorUpdatedAt = savedRow ? savedRow.updatedAt : null;
    const saved = savedRow?.parsedValue;
    const previous = saved?.labelId && saved.labelId !== label.id ? null : saved;
    const cursor = { connectionId, labelId: label.id, label: scopeKey, historyId: previous?.historyId ?? null };
    let historyGap = previous?.historyGap ?? null;
    let pagesFetched = 0;
    let auth;
    let mode = cursor.historyId ? 'incremental' : 'backfill';
    const initialScopeJson = getConnectionRow()?.scope_json ?? null;
    const countPage = () => { pagesFetched += 1; };

    try {
      auth = loadAuthState(nowMs, label.id);
      const changes = new Map();
      let historyId = null;
      let sinceMs = null;
      if (cursor.historyId) {
        const startHistoryId = readHistoryId(cursor.historyId);
        try {
          const lastPage = await paginate(auth, 'history', { labelId: label.id, startHistoryId, maxResults: pageSize }, (page) => {
            for (const record of arrayField(page, 'history')) applyHistory(changes, record, label.id);
            countPage();
          });
          historyId = readHistoryId(lastPage.historyId);
          if (BigInt(historyId) < BigInt(startHistoryId)) throw new GmailApiError('regressed_history_id');
        } catch (error) {
          if (error.status !== 404) throw error;
          if (historyGap?.expiredHistoryId !== startHistoryId) {
            historyGap = { expiredHistoryId: startHistoryId, detectedAt: new Date(nowMs).toISOString() };
          }
          mode = 'rescan';
          changes.clear();
        }
      }
      if (mode !== 'incremental') {
        sinceMs = Math.max(0, nowMs - lookbackDays * DAY_MS);
        historyId = await collectBackfill(auth, label.id, sinceMs, historyGap?.expiredHistoryId, changes, countPage);
      }

      const details = [];
      const removed = [];
      const verifiedInLabelIds = new Set();
      let unavailableCount = 0;
      for (const [id, active] of changes) {
        if (!active) {
          removed.push(id);
          continue;
        }
        if (sinceMs !== null) {
          // Backfill search uses whole seconds and label membership can change after listing.
          const metadata = await getMessage(auth, id, MESSAGE_SCOPE_FIELDS);
          if (metadata) {
            const { hasLabel, inWindow } = messageScope(metadata, label.id, sinceMs);
            if (hasLabel) verifiedInLabelIds.add(id);
            if (!hasLabel) removed.push(id);
            if (!hasLabel || !inWindow) continue;
          } else {
            unavailableCount += 1;
            removed.push(id);
            continue;
          }
        }
        const message = await getMessage(auth, id);
        if (!message) {
          unavailableCount += 1;
          verifiedInLabelIds.delete(id);
          removed.push(id);
          continue;
        }
        const { hasLabel, inWindow, date } = messageScope(message, label.id, sinceMs);
        if (hasLabel) {
          verifiedInLabelIds.add(id);
        } else {
          verifiedInLabelIds.delete(id);
          removed.push(id);
        }
        if (hasLabel && inWindow) details.push({ message, date });
      }

      assertConnectionUsable(label.id, { allowMissing: true, initialScopeJson });
      assertCredentialRevision(auth, now());
      const sources = await mapWithConcurrency(
        details,
        EVIDENCE_READ_CONCURRENCY,
        (detail) => prepareSource(label, detail, nowMs),
      );

      const rescanIncomplete = mode === 'rescan' && unavailableCount > 0;
      const shouldReconcileRescan = mode === 'rescan' && unavailableCount === 0;
      const effectiveHistoryId = rescanIncomplete ? (previous?.historyId ?? null) : historyId;

      const coverageGaps = [];
      if (historyGap) coverageGaps.push('gmail_history_expired');
      if (unavailableCount) coverageGaps.push('gmail_message_unavailable');
      if (rescanIncomplete) coverageGaps.push('gmail_rescan_incomplete');
      const coverageStatus = coverageGaps.length ? 'partial' : 'complete';
      const commitTimestamp = new Date(nowMs).toISOString();
      const nextCursor = {
        ...cursor,
        historyId: effectiveHistoryId,
        historyGap,
        coverageGaps,
        backfillSince: sinceMs === null ? previous?.backfillSince ?? null : new Date(sinceMs).toISOString(),
        lastSyncedAt: commitTimestamp,
        pagesFetched,
        mode,
      };

      let retractedCount = 0;
      const result = await withConnectionStatusGuard(() =>
        store.ingestSources({
          connection,
          project: label.projectId ? { id: label.projectId, name: label.projectName } : null,
          sources,
          cursor: null,
          enqueueIfAllDuplicate: false,
          onBeforeCommit: () => {
            // 1. Re-verify connection status & approved label scope inside BEGIN IMMEDIATE
            assertConnectionUsable(label.id, { allowMissing: false, initialScopeJson });
            // 2. Re-verify credential status & revision inside BEGIN IMMEDIATE
            assertCredentialRevision(auth, now());
            // 3. Optimistic cursor check inside BEGIN IMMEDIATE
            const currentCursor = store.db.prepare(
              'SELECT cursor_value, updated_at FROM sync_cursor WHERE connection_id = ? AND scope_key = ?',
            ).get(connectionId, scopeKey);
            const cursorMatched = expectedCursorValue === null
              ? !currentCursor
              : Boolean(
                  currentCursor &&
                  currentCursor.cursor_value === expectedCursorValue &&
                  currentCursor.updated_at === expectedCursorUpdatedAt,
                );
            if (!cursorMatched) {
              throw new GmailApiError('concurrent_cursor_conflict');
            }

            // 4. Atomic retractions (explicit removals + full 404 rescan reconciliation)
            const retractNativeIds = new Set(removed.map((id) => `gmail:${label.id}:${id}`));
            if (shouldReconcileRescan) {
              const labelPrefix = `gmail:${label.id}:`;
              const existingRows = store.db.prepare(
                `SELECT sv.native_id, sv.occurred_at, smc.folder
                 FROM source_version sv
                 LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
                 WHERE sv.connection_id = ? AND sv.retracted = 0`,
              ).all(connectionId);
              for (const row of existingRows) {
                if (!row.native_id.startsWith(labelPrefix)) continue;
                if (row.folder && row.folder !== label.scopeKey) continue;
                const occMs = Date.parse(row.occurred_at);
                if (Number.isFinite(occMs) && occMs < sinceMs) continue;
                const msgId = row.native_id.slice(labelPrefix.length);
                if (!verifiedInLabelIds.has(msgId)) {
                  retractNativeIds.add(row.native_id);
                }
              }
            }

            retractedCount = 0;
            for (const nativeId of retractNativeIds) {
              const rows = store.db.prepare(
                'SELECT id FROM source_version WHERE connection_id = ? AND native_id = ?',
              ).all(connectionId, nativeId);
              if (!rows.length) continue;
              const upd = store.db.prepare(
                'UPDATE source_version SET retracted = 1 WHERE connection_id = ? AND native_id = ? AND retracted = 0',
              ).run(connectionId, nativeId);
              retractedCount += upd.changes;
              const ids = rows.map((r) => r.id);
              store.db.prepare(
                `UPDATE work_item SET status = 'stale', updated_at = ?
                 WHERE id IN (
                   SELECT DISTINCT work_item_id FROM evidence
                   WHERE source_version_id IN (${ids.map(() => '?').join(',')})
                 ) AND status IN ('published', 'pending_verification')`,
              ).run(commitTimestamp, ...ids);
            }

            // 5. Advance sync cursor inside the same atomic transaction
            store.db.prepare(
              `INSERT INTO sync_cursor (connection_id, scope_key, cursor_value, coverage_status, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(connection_id, scope_key) DO UPDATE SET
                 cursor_value = excluded.cursor_value,
                 coverage_status = excluded.coverage_status,
                 updated_at = excluded.updated_at`,
            ).run(connectionId, scopeKey, JSON.stringify(nextCursor), coverageStatus, commitTimestamp);
          },
          nowMs,
        }),
      );
      const createdCount = result.sources.filter((source) => source.created).length;

      return {
        ok: true, ...nextCursor, coverageStatus, retractedCount, unavailableCount,
        fetchedCount: sources.length, createdCount, deduplicatedCount: sources.length - createdCount,
      };
    } catch (error) {
      if (error?.code === 'ERR_ASSERTION') throw error;
      let failure;
      if (error instanceof GmailApiError) {
        failure = error;
      } else if (String(error?.message || '').includes('gmail_connection_not_active')) {
        const liveConn = getConnectionRow();
        failure = liveConn?.status === 'paused'
          ? new GmailApiError('connection_paused')
          : new GmailApiError('connection_revoked', { revoked: true });
      } else {
        failure = new GmailApiError('sync_failed');
      }

      const failTimestamp = new Date(nowMs).toISOString();
      const failureOutcome = withImmediateTransaction(store.db, () => {
        const liveConn = store.db.prepare('SELECT id, status FROM connection WHERE id = ?').get(connectionId);
        const liveCred = auth
          ? store.db.prepare('SELECT status FROM credential WHERE connection_id = ? AND kind = ?').get(connectionId, auth.kind)
          : store.db.prepare('SELECT status FROM credential WHERE connection_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(connectionId);

        const alreadyRevoked = liveConn?.status === 'revoked' || liveCred?.status === 'revoked';
        const alreadyPaused = liveConn?.status === 'paused';
        const isRevoked = Boolean(failure.revoked || alreadyRevoked);
        const coverageStatus = !isRevoked && pagesFetched > 0 ? 'partial' : 'gap';
        const nextConnectionStatus = isRevoked ? 'revoked' : alreadyPaused ? 'paused' : 'error';

        if (isRevoked && auth && liveCred && liveCred.status !== 'revoked') {
          store.db.prepare(
            `UPDATE credential SET status = 'revoked', updated_at = ? WHERE connection_id = ? AND kind = ?`,
          ).run(failTimestamp, connectionId, auth.kind);
        }

        if (liveConn) {
          store.db.prepare(`UPDATE connection SET status = ? WHERE id = ?`).run(nextConnectionStatus, connectionId);
        } else {
          store.db.prepare(
            `INSERT INTO connection (id, channel, tenant_key, display_name, scope_json, status, last_synced_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
          ).run(
            connectionId,
            connection.channel,
            connection.tenantKey || '',
            connection.displayName || connectionId,
            JSON.stringify(connection.scope || {}),
            nextConnectionStatus,
            failTimestamp,
          );
        }

        const failedCursor = {
          ...previous, ...cursor, historyGap, mode, pagesFetchedBeforeError: pagesFetched,
          coverageGaps: [...new Set([...(previous?.coverageGaps ?? []), ...(historyGap ? ['gmail_history_expired'] : []), failure.code])],
          lastError: failure.message,
        };

        const curRow = store.db.prepare(
          'SELECT cursor_value, updated_at FROM sync_cursor WHERE connection_id = ? AND scope_key = ?',
        ).get(connectionId, scopeKey);
        const cursorConcurrentlyChanged = expectedCursorValue === null
          ? Boolean(curRow)
          : (!curRow || curRow.cursor_value !== expectedCursorValue || curRow.updated_at !== expectedCursorUpdatedAt);

        if (failure.code !== 'concurrent_cursor_conflict' && !cursorConcurrentlyChanged) {
          store.db.prepare(
            `INSERT INTO sync_cursor (connection_id, scope_key, cursor_value, coverage_status, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(connection_id, scope_key) DO UPDATE SET
               cursor_value = excluded.cursor_value,
               coverage_status = excluded.coverage_status,
               updated_at = excluded.updated_at`,
          ).run(connectionId, scopeKey, JSON.stringify(failedCursor), coverageStatus, failTimestamp);
        }

        return { isRevoked, coverageStatus, failedCursor };
      });

      return {
        ok: false,
        ...cursor,
        mode,
        pagesFetched,
        coverageStatus: failureOutcome.coverageStatus,
        coverageGaps: failureOutcome.failedCursor.coverageGaps,
        revoked: failureOutcome.isRevoked,
        code: failure.code,
        error: failure.message,
      };
    }
  }

  // A second call on this collector must read the cursor after the first one commits.
  let pending = Promise.resolve();
  function serialize(sync) {
    const result = pending.then(sync);
    pending = result.catch(() => {});
    return result;
  }

  return {
    getLabels: () => [...labels.values()].map((label) => ({ ...label })),
    async syncLabel(labelId, options = {}) {
      const label = labels.get(typeof labelId === 'string' ? labelId : labelId?.id ?? labelId?.labelId);
      if (!label) throw new Error('Gmail label is outside the approved scope');
      return serialize(() => syncApprovedLabel(label, options));
    },
    syncAll(options = {}) {
      return serialize(async () => {
        const results = [];
        for (const label of labels.values()) results.push(await syncApprovedLabel(label, options));
        return results;
      });
    },
  };
}
