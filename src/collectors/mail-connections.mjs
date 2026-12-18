import { randomUUID } from 'node:crypto';
import { normalizeSyncIntervalMs } from '../db/sync-settings.mjs';

const LEASE_MS = 60_000;
const DRIVERS = { msgraph: 'msgraph', gmail: 'gmail', email: 'imap' };
const CHANNELS = { msgraph: 'msgraph', gmail: 'gmail', imap: 'email' };
const DEFAULT_SCOPE = { msgraph: 'Inbox', gmail: 'INBOX', imap: 'INBOX' };
const ALLOWED_MAIL_PRESETS = new Set(['msgraph', 'gmail', 'imap', 'exmail', 'qqmail', 'aliyun', 'netease']);

export function mailDriver(collectorType) {
  return Object.hasOwn(DRIVERS, collectorType) ? DRIVERS[collectorType] : null;
}

export function normalizeMailRegistration(input = {}) {
  const driver = input?.driver;
  if (!Object.hasOwn(CHANNELS, driver)) throw new Error('invalid_mail_driver');
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName || displayName.length > 120) throw new Error('invalid_mail_name');
  const scopes = input.scopes ?? [DEFAULT_SCOPE[driver]];
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 20 ||
      scopes.some((value) => typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f]/u.test(value))) {
    throw new Error('invalid_mail_scopes');
  }
  const keys = [...new Set(scopes.map((value) => value.trim()))];
  if (driver === 'gmail' && keys.some((key) => !/^[a-z0-9_-]+$/i.test(key))) throw new Error('invalid_mail_scopes');
  const syncIntervalMs =
    input?.syncIntervalMs !== undefined
      ? normalizeSyncIntervalMs(input.syncIntervalMs, { allowNull: true })
      : null;
  const preset = typeof input?.preset === 'string' && ALLOWED_MAIL_PRESETS.has(input.preset.trim())
    ? input.preset.trim()
    : null;
  const scope = {
    provider: driver,
    [driver === 'gmail' ? 'labelIds' : 'folders']: keys,
    ...(preset && driver === 'imap' && preset !== 'imap' ? { mailPreset: preset } : {}),
    ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
  };
  const auth = input.credential || {};
  const string = (value) => typeof value === 'string' ? value.trim() : '';
  let credential;
  if (driver === 'imap') {
    const host = string(auth.host);
    const port = Number(auth.port ?? 993);
    const user = string(auth.user);
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || host.length > 253 ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !user ||
        typeof auth.pass !== 'string' || !auth.pass.trim()) throw new Error('invalid_imap_credentials');
    credential = { kind: 'imap', host, port, secure: true, user, pass: auth.pass };
  } else {
    const accessToken = string(auth.accessToken);
    const refreshToken = string(auth.refreshToken);
    const clientId = string(auth.clientId);
    const clientSecret = string(auth.clientSecret);
    const tenantId = string(auth.tenantId);
    if ((!accessToken && !refreshToken) || (refreshToken && (!clientId || (driver === 'gmail' && !clientSecret)))) {
      throw new Error('invalid_mail_oauth_credentials');
    }
    if (driver === 'msgraph' && tenantId && !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(tenantId)) {
      throw new Error('invalid_msgraph_tenant');
    }
    credential = {
      kind: driver === 'msgraph' ? 'msgraph_oauth' : 'gmail_oauth', provider: driver,
      ...(accessToken ? { accessToken } : {}),
      ...(refreshToken ? { refreshToken, clientId, ...(clientSecret ? { clientSecret } : {}) } : {}),
      ...(driver === 'msgraph' && tenantId ? { tenantId } : {}),
    };
  }
  return { channel: CHANNELS[driver], displayName, scope, credential };
}

export function claimMailSync(store, connectionId) {
  const owner = randomUUID();
  const started = Date.now();
  const claimed = store.db.prepare(
    `INSERT INTO mail_sync_activity (connection_id, owner, lease_until, attempted_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET owner = excluded.owner,
       lease_until = excluded.lease_until, attempted_at = excluded.attempted_at
     WHERE mail_sync_activity.owner IS NULL OR mail_sync_activity.lease_until <= ?`,
  ).run(connectionId, owner, started + LEASE_MS, new Date(started).toISOString(), started);
  if (!claimed.changes) return null;
  const extend = store.db.prepare('UPDATE mail_sync_activity SET lease_until = ? WHERE connection_id = ? AND owner = ?');
  const heartbeat = setInterval(() => {
    try { extend.run(Date.now() + LEASE_MS, connectionId, owner); } catch { /* retry while the lease is live */ }
  }, LEASE_MS / 4);
  heartbeat.unref();
  return (outcome) => {
    clearInterval(heartbeat);
    const results = (outcome?.results ?? []).filter((source) => source.type !== 'calendar');
    const successful = results.length > 0 && results.every((source) => source.ok !== false && source.coverageStatus !== 'gap' && source.coverageStatus !== 'partial');
    try {
      store.db.prepare(
        `UPDATE mail_sync_activity SET owner = NULL, lease_until = NULL,
           succeeded_at = CASE WHEN ? THEN ? ELSE succeeded_at END
         WHERE connection_id = ? AND owner = ?`,
      ).run(Number(successful), new Date().toISOString(), connectionId, owner);
    } catch {
      // ignore if store was closed during graceful shutdown
    }
  };
}

function configuredScopes(conn, driver) {
  const configured = driver === 'gmail' ? conn.scope?.labelIds : conn.scope?.folders;
  const cursors = (conn.cursors || []).filter((row) => row.scopeKey !== 'default');
  const inputs = configured == null ? (cursors.length ? cursors.map((row) => row.scopeKey) : [DEFAULT_SCOPE[driver]]) :
    Array.isArray(configured) ? configured : [configured];
  return [...new Set(inputs.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (driver === 'imap') return entry?.path;
    if (driver === 'gmail') return entry?.scopeKey || entry?.id || entry?.labelId;
    return entry?.scopeKey || entry?.path || entry?.id || entry?.folderId;
  }).filter(Boolean))];
}

export function describeMailConnection(store, conn, driver) {
  if (!driver) return null;
  const activity = store.db.prepare('SELECT * FROM mail_sync_activity WHERE connection_id = ?').get(conn.id);
  const syncing = Boolean(activity?.owner && activity.lease_until > Date.now());
  const connectionIssue = conn.status === 'revoked' || conn.credentialStatus === 'revoked' ? 'revoked' :
    conn.credentialStatus === 'invalid' ? 'credential_invalid' :
    conn.credentialStatus === 'expired' ? 'credential_expired' : null;
  const attachmentRows = store.db.prepare(
    `SELECT c.folder, count(*) AS count FROM source_mail_clue c
     JOIN source_version s ON s.id = c.source_version_id
     WHERE c.connection_id = ? AND c.has_unparsed_attachments = 1 AND s.retracted = 0
       AND s.allowed_scope = 'default'
       AND NOT EXISTS (SELECT 1 FROM source_version newer WHERE newer.connection_id = s.connection_id
                        AND newer.native_id = s.native_id AND newer.version > s.version)
     GROUP BY c.folder`,
  ).all(conn.id);
  const attachments = new Map(attachmentRows.map(({ folder, count }) => [folder, count]));
  const cursors = new Map((conn.cursors || []).map((cursor) => [cursor.scopeKey, cursor]));
  const generalFailure = conn.status === 'error' && cursors.get('default')?.coverageStatus === 'gap';
  const scopes = configuredScopes(conn, driver).map((key) => {
    const cursor = cursors.get(key);
    const data = cursor?.parsedCursor || {};
    const status = connectionIssue || (!cursor && generalFailure) ? 'gap' : cursor?.coverageStatus || 'pending';
    const issues = [];
    if (connectionIssue) issues.push(connectionIssue);
    else if (status === 'pending') issues.push('not_synced');
    else if (status === 'gap') issues.push('scope_failed');
    else if (status === 'partial') issues.push('scope_partial');
    if (!connectionIssue && (data.historyGap || data.coverageGaps?.includes('gmail_history_expired'))) issues.push('history_gap');
    if (!connectionIssue && data.coverageGaps?.includes('gmail_message_unavailable')) issues.push('messages_unavailable');
    const unparsedMessages = connectionIssue ? 0 : attachments.get(key) || 0;
    if (unparsedMessages) issues.push('unparsed_attachments');
    return { key, status, issues, unparsedMessages, updatedAt: cursor?.updatedAt || null };
  });
  let coverageStatus = 'pending';
  if (!scopes.length) coverageStatus = 'disabled';
  else if (connectionIssue || scopes.every(({ status }) => status === 'gap')) coverageStatus = 'gap';
  else if (scopes.every(({ status }) => status === 'complete')) {
    coverageStatus = scopes.some(({ issues }) => issues.length) ? 'partial' : 'complete';
  } else if (scopes.some(({ status }) => status !== 'pending')) coverageStatus = 'partial';
  const syncStatus = connectionIssue === 'revoked' ? 'revoked' : conn.status === 'paused' ? 'paused' :
    !scopes.length ? 'disabled' : syncing ? 'syncing' : !conn.hasCredential ? 'credential_missing' :
    connectionIssue || conn.status === 'error' || scopes.every(({ status }) => status === 'gap') ? 'attention' :
    scopes.some(({ status }) => status === 'gap' || status === 'partial') ? 'attention' :
    scopes.every(({ status }) => status === 'complete') ? 'synced' : 'pending';
  const legacySuccessAt = scopes.length && scopes.every(({ status }) => status === 'complete')
    ? scopes.map(({ updatedAt }) => updatedAt).filter(Boolean).sort().at(-1) : null;
  return {
    driver, scopeKind: driver === 'gmail' ? 'label' : 'folder', syncStatus, coverageStatus, scopes,
    lastAttemptAt: activity?.attempted_at || null,
    lastSuccessAt: activity?.succeeded_at || legacySuccessAt || null,
  };
}
