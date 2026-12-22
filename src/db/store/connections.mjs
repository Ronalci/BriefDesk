import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  buildCredentialAad,
  CREDENTIAL_STATUSES,
  decryptCredential,
  DEFAULT_KEY_VERSION,
  effectiveCredentialStatus,
  encryptCredential,
  loadOrCreateMasterKey,
  normalizeMasterKey,
  redactCredentialMetadata,
  redactSecrets,
} from '../credentials.mjs';
import {
  formatConnectionLabel,
  normalizeConversationMode,
  normalizeConversationName,
  organizationNameFromScope,
} from '../../connection-display.mjs';
import { withImmediateTransaction } from '../schema.mjs';
import { recordAuditEvent } from '../audit.mjs';
import {
  buildTestProvider as buildTestProviderFromDb,
  getModelSettings as getModelSettingsFromDb,
  resolveConfiguredProviders as resolveConfiguredProvidersFromDb,
  saveModelSettings as saveModelSettingsInDb,
} from '../model-settings.mjs';
import {
  clearWorkerHeartbeat as clearWorkerHeartbeatInDb,
  getSyncSettings as getSyncSettingsFromDb,
  getWorkerStatus as getWorkerStatusFromDb,
  normalizeSyncIntervalMs,
  recordWorkerHeartbeat as recordWorkerHeartbeatInDb,
  saveSyncSettings as saveSyncSettingsInDb,
} from '../sync-settings.mjs';
import { nowIso, safeParseJson } from './shared.mjs';

export function createConnectionsModule({
  db,
  dbPath,
  masterKey = null,
  keyFilePath = null,
  keyVersion = DEFAULT_KEY_VERSION,
}) {
  let cachedMasterKey = null;

  function getMasterKey() {
    if (cachedMasterKey) return cachedMasterKey;
    if (masterKey) {
      cachedMasterKey = normalizeMasterKey(masterKey);
      return cachedMasterKey;
    }
    if (process.env.BRIEFDESK_MASTER_KEY) {
      cachedMasterKey = normalizeMasterKey(process.env.BRIEFDESK_MASTER_KEY);
      return cachedMasterKey;
    }
    const resolvedKeyFile =
      keyFilePath ||
      process.env.BRIEFDESK_KEY_FILE ||
      (dbPath && dbPath !== ':memory:' ? join(dirname(dbPath), 'master.key') : null);
    if (resolvedKeyFile) {
      cachedMasterKey = loadOrCreateMasterKey(resolvedKeyFile);
      return cachedMasterKey;
    }
    cachedMasterKey = randomBytes(32);
    return cachedMasterKey;
  }

  function getSyncCursor(connectionId, scopeKey) {
    const row = db.prepare(
      `SELECT connection_id, scope_key, cursor_value, coverage_status, updated_at
       FROM sync_cursor WHERE connection_id = ? AND scope_key = ?`,
    ).get(connectionId, scopeKey);
    if (!row) return null;
    return {
      connectionId: row.connection_id,
      scopeKey: row.scope_key,
      cursorValue: row.cursor_value,
      parsedValue: safeParseJson(row.cursor_value),
      coverageStatus: row.coverage_status,
      updatedAt: row.updated_at,
    };
  }

  function setSyncCursor({
    connection = null,
    connectionId = null,
    scopeKey,
    value,
    coverageStatus = 'complete',
    connectionStatus = 'active',
    nowMs = Date.now(),
  }) {
    const connId = connection?.id || connectionId;
    if (!connId) throw new Error('connection_id_required');
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      if (connection) {
        db.prepare(
          `INSERT INTO connection (id, channel, tenant_key, display_name, scope_json, status, last_synced_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = excluded.status,
             last_synced_at = CASE WHEN excluded.status = 'active' THEN excluded.last_synced_at ELSE connection.last_synced_at END`,
        ).run(
          connId,
          connection.channel,
          connection.tenantKey || '',
          connection.displayName || connId,
          JSON.stringify(connection.scope || {}),
          connectionStatus,
          connectionStatus === 'active' ? timestamp : null,
          timestamp,
        );
      } else if (connectionStatus) {
        db.prepare(
          `UPDATE connection SET status = ?, last_synced_at = CASE WHEN ? = 'active' THEN ? ELSE last_synced_at END WHERE id = ?`,
        ).run(connectionStatus, connectionStatus, timestamp, connId);
      }

      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      db.prepare(
        `INSERT INTO sync_cursor (connection_id, scope_key, cursor_value, coverage_status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, scope_key) DO UPDATE SET
           cursor_value = excluded.cursor_value,
           coverage_status = excluded.coverage_status,
           updated_at = excluded.updated_at`,
      ).run(connId, scopeKey, serialized, coverageStatus, timestamp);

      return getSyncCursor(connId, scopeKey);
    });
  }

  function updateConnectionStatus({ connectionId, status, touchLastSyncedAt = true, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    const result = withImmediateTransaction(db, () => {
      const res = db.prepare(
        `UPDATE connection
         SET status = ?,
             last_synced_at = CASE WHEN ? = 'active' AND ? = 1 THEN ? ELSE last_synced_at END
         WHERE id = ?`,
      ).run(status, status, touchLastSyncedAt ? 1 : 0, timestamp, connectionId);
      return { ok: res.changes === 1, connectionId, status };
    });
    if (result.ok && status === 'revoked') {
      recordAuditEvent(db, {
        category: 'access',
        action: 'connection_revoked',
        severity: 'block',
        actor: 'system',
        targetType: 'connection',
        targetId: connectionId,
        summary: `来源连接已撤权（${connectionId}），关联原文、引文与草稿已自动屏蔽`,
        nowMs,
      });
    }
    return result;
  }

  function extractCredentialSecretPayload(credentialInput) {
    if (!credentialInput || typeof credentialInput !== 'object' || Array.isArray(credentialInput)) {
      return credentialInput;
    }
    const { kind: _k, expiresAt: _e, status: _s, keyVersion: _kv, ...rest } = credentialInput;
    const keys = Object.keys(rest);
    if (keys.length === 1 && keys[0] === 'data' && rest.data !== undefined) {
      return rest.data;
    }
    if (keys.length === 1 && keys[0] === 'payload' && rest.payload !== undefined) {
      return rest.payload;
    }
    if (keys.length === 1 && keys[0] === 'secret' && rest.secret && typeof rest.secret === 'object') {
      return rest.secret;
    }
    return rest;
  }

  function saveConnectionCredentialTx({
    connectionId,
    kind = 'default',
    secret,
    data,
    payload,
    credential,
    expiresAt = null,
    status = 'active',
    keyVersion: targetKeyVersion = keyVersion,
    nowMs = Date.now(),
  }) {
    if (!connectionId) throw new Error('connection_id_required');
    if (!CREDENTIAL_STATUSES.includes(status)) {
      throw new Error(`invalid_credential_status: ${status}`);
    }

    const conn = db.prepare('SELECT id FROM connection WHERE id = ?').get(connectionId);
    if (!conn) throw new Error('connection_not_found');

    const rawSecret =
      payload !== undefined
        ? payload
        : data !== undefined
          ? data
          : secret !== undefined
            ? secret
            : credential !== undefined
              ? extractCredentialSecretPayload(credential)
              : undefined;
    if (rawSecret === undefined || rawSecret === null) {
      throw new Error('credential_payload_required');
    }

    const resolvedKv = Number(targetKeyVersion) || DEFAULT_KEY_VERSION;
    const resolvedKind = String(kind || 'default').trim() || 'default';
    const timestamp = nowIso(nowMs);
    const encrypted = encryptCredential(rawSecret, getMasterKey(), {
      keyVersion: resolvedKv,
      aad: buildCredentialAad({ connectionId, kind: resolvedKind, keyVersion: resolvedKv }),
    });

    const id = `cred_${randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO credential
       (id, connection_id, kind, ciphertext_b64, iv_b64, tag_b64, key_version, expires_at, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, kind) DO UPDATE SET
         ciphertext_b64 = excluded.ciphertext_b64,
         iv_b64 = excluded.iv_b64,
         tag_b64 = excluded.tag_b64,
         key_version = excluded.key_version,
         expires_at = excluded.expires_at,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      connectionId,
      resolvedKind,
      encrypted.ciphertextB64,
      encrypted.ivB64,
      encrypted.tagB64,
      resolvedKv,
      expiresAt || null,
      status,
      timestamp,
    );

    const saved = db.prepare(
      `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
       FROM credential WHERE connection_id = ? AND kind = ?`,
    ).get(connectionId, resolvedKind);
    return redactCredentialMetadata(saved, nowMs);
  }

  function saveConnectionCredential(params) {
    return withImmediateTransaction(db, () => saveConnectionCredentialTx(params));
  }

  function getCredentialMetadata({ connectionId, kind = null, nowMs = Date.now() }) {
    if (!connectionId) return null;
    const row = kind
      ? db.prepare(
          `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
           FROM credential WHERE connection_id = ? AND kind = ?`,
        ).get(connectionId, kind)
      : db.prepare(
          `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
           FROM credential WHERE connection_id = ?
           ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC
           LIMIT 1`,
        ).get(connectionId);
    return redactCredentialMetadata(row, nowMs);
  }

  function loadConnectionCredential(arg1, arg2 = {}) {
    const opts = typeof arg1 === 'string' ? { ...arg2, connectionId: arg1 } : { ...(arg1 || {}) };
    const { connectionId, kind = null, allowNonActive = false, nowMs = Date.now() } = opts;
    if (!connectionId) throw new Error('connection_id_required');

    const row = kind
      ? db.prepare(`SELECT * FROM credential WHERE connection_id = ? AND kind = ?`).get(connectionId, kind)
      : db.prepare(
          `SELECT * FROM credential WHERE connection_id = ?
           ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC
           LIMIT 1`,
        ).get(connectionId);
    if (!row) return null;

    const decrypted = decryptCredential(row, getMasterKey(), {
      aad: buildCredentialAad({
        connectionId: row.connection_id,
        kind: row.kind,
        keyVersion: row.key_version,
      }),
      allowNonActive,
      nowMs,
    });

    return {
      id: row.id,
      connectionId: row.connection_id,
      kind: row.kind,
      status: effectiveCredentialStatus(row, nowMs),
      keyVersion: row.key_version,
      expiresAt: row.expires_at || null,
      updatedAt: row.updated_at,
      data: decrypted,
      secret: decrypted,
    };
  }

  function markCredentialStatus({
    connectionId,
    kind = null,
    status,
    connectionStatus = null,
    touchLastSyncedAt = false,
    nowMs = Date.now(),
  }) {
    if (!connectionId) throw new Error('connection_id_required');
    if (!CREDENTIAL_STATUSES.includes(status)) {
      throw new Error(`invalid_credential_status: ${status}`);
    }
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const res = kind
        ? db.prepare(
            `UPDATE credential SET status = ?, updated_at = ? WHERE connection_id = ? AND kind = ?`,
          ).run(status, timestamp, connectionId, kind)
        : db.prepare(
            `UPDATE credential SET status = ?, updated_at = ? WHERE connection_id = ?`,
          ).run(status, timestamp, connectionId);

      if (connectionStatus) {
        db.prepare(
          `UPDATE connection
           SET status = ?,
               last_synced_at = CASE WHEN ? = 'active' AND ? = 1 THEN ? ELSE last_synced_at END
           WHERE id = ?`,
        ).run(connectionStatus, connectionStatus, touchLastSyncedAt ? 1 : 0, timestamp, connectionId);
      }

      return {
        ok: res.changes > 0,
        changes: res.changes,
        connectionId,
        kind,
        status,
      };
    });
  }

  function upsertConnectionConfig({
    id,
    channel,
    tenantKey = '',
    displayName = '',
    scope = {},
    status = 'active',
    credential = undefined,
    nowMs = Date.now(),
  }) {
    const connId = String(id || '').trim();
    const connChannel = String(channel || '').trim();
    if (!connId || !connChannel) {
      throw new Error('connection_id_and_channel_required');
    }
    if (!['active', 'paused', 'revoked', 'error'].includes(status)) {
      throw new Error(`invalid_connection_status: ${status}`);
    }

    const timestamp = nowIso(nowMs);
    const safeScope = redactSecrets(scope && typeof scope === 'object' ? scope : {});

    return withImmediateTransaction(db, () => {
      const existing = db.prepare('SELECT id FROM connection WHERE id = ?').get(connId);
      db.prepare(
        `INSERT INTO connection (id, channel, tenant_key, display_name, scope_json, status, last_synced_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(id) DO UPDATE SET
           channel = excluded.channel,
           tenant_key = excluded.tenant_key,
           display_name = excluded.display_name,
           scope_json = excluded.scope_json,
           status = excluded.status`,
      ).run(
        connId,
        connChannel,
        String(tenantKey || ''),
        String(displayName || connId),
        JSON.stringify(safeScope),
        status,
        timestamp,
      );

      if (credential !== undefined && credential !== null) {
        saveConnectionCredentialTx({
          connectionId: connId,
          kind: credential.kind || connChannel || 'default',
          credential,
          expiresAt: credential.expiresAt ?? null,
          status: credential.status || 'active',
          keyVersion: credential.keyVersion ?? keyVersion,
          nowMs,
        });
      }

      const meta = listConnectionMetadata({ connectionId: connId, nowMs })[0];
      return {
        ...meta,
        created: !existing,
      };
    });
  }

  function rememberConversationName({
    connectionId,
    channel = 'feishu',
    conversationId,
    displayName,
    chatMode,
  }) {
    const connId = String(connectionId || '').trim();
    const contextId = String(conversationId || '').trim();
    const name = normalizeConversationName(displayName, [contextId]);
    const mode = normalizeConversationMode(chatMode);
    if (!connId || !contextId || (!name && !mode)) return { ok: false, changed: false };

    return withImmediateTransaction(db, () => {
      const row = db.prepare('SELECT scope_json FROM connection WHERE id = ?').get(connId);
      if (!row) return { ok: false, changed: false };
      const scope = safeParseJson(row.scope_json) || {};
      const field = channel === 'wecom' ? 'roomNames' : 'chatNames';
      const modeField = channel === 'wecom' ? 'roomModes' : 'chatModes';
      let changed = false;
      if (name) {
        const existing = scope[field] && typeof scope[field] === 'object' && !Array.isArray(scope[field])
          ? { ...scope[field] }
          : {};
        if (existing[contextId] !== name) {
          existing[contextId] = name;
          scope[field] = existing;
          changed = true;
        }
      }
      if (mode) {
        const existingModes = scope[modeField] && typeof scope[modeField] === 'object' && !Array.isArray(scope[modeField])
          ? { ...scope[modeField] }
          : {};
        if (existingModes[contextId] !== mode) {
          existingModes[contextId] = mode;
          scope[modeField] = existingModes;
          changed = true;
        }
      }
      if (!changed) return { ok: true, changed: false };
      const result = db.prepare('UPDATE connection SET scope_json = ? WHERE id = ?')
        .run(JSON.stringify(redactSecrets(scope)), connId);
      return { ok: result.changes === 1, changed: result.changes === 1 };
    });
  }

  function recordModelPreflight({
    provider,
    model,
    endpoint = '',
    ok,
    latencyMs = 0,
    inputTokens = 0,
    outputTokens = 0,
    estimatedCostUsd = 0,
    error = null,
    nowMs = Date.now(),
  }) {
    const id = `mpf_${randomUUID().slice(0, 12)}`;
    const createdAt = nowIso(nowMs);
    const okInt = ok ? 1 : 0;
    const normLatency = Math.max(0, Math.round(Number(latencyMs) || 0));
    const normIn = Math.max(0, Math.round(Number(inputTokens) || 0));
    const normOut = Math.max(0, Math.round(Number(outputTokens) || 0));
    const normCost = Number(Number(estimatedCostUsd || 0).toFixed(6));
    const normError = error ? String(error) : null;

    db.prepare(
      `INSERT INTO model_preflight_log
       (id, provider, model, endpoint, ok, latency_ms, input_tokens, output_tokens, estimated_cost_usd, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      String(provider || 'unknown'),
      String(model || 'unknown'),
      String(endpoint || ''),
      okInt,
      normLatency,
      normIn,
      normOut,
      normCost,
      normError,
      createdAt,
    );

    return {
      id,
      provider: String(provider || 'unknown'),
      model: String(model || 'unknown'),
      endpoint: String(endpoint || ''),
      ok: Boolean(okInt),
      latencyMs: normLatency,
      inputTokens: normIn,
      outputTokens: normOut,
      estimatedCostUsd: normCost,
      error: normError,
      createdAt,
    };
  }

  function mapModelPreflightRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      provider: row.provider,
      model: row.model,
      endpoint: row.endpoint,
      ok: Boolean(row.ok),
      latencyMs: row.latency_ms,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      estimatedCostUsd: row.estimated_cost_usd,
      error: row.error || null,
      createdAt: row.created_at,
    };
  }

  function listModelPreflights({ limit = 20 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 200);
    return db.prepare(
      `SELECT * FROM model_preflight_log ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(safeLimit).map(mapModelPreflightRow);
  }

  function getLatestModelPreflight() {
    const row = db.prepare(
      `SELECT * FROM model_preflight_log ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get();
    return mapModelPreflightRow(row);
  }

  function retractSource({ connectionId, nativeId, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    const result = withImmediateTransaction(db, () => {
      const rows = db.prepare(
        `SELECT id, retracted FROM source_version WHERE connection_id = ? AND native_id = ?`,
      ).all(connectionId, nativeId);
      if (!rows.length) {
        return { found: false, retractedCount: 0, invalidatedWorkItems: 0, sourceVersionIds: [] };
      }

      const updateRes = db.prepare(
        `UPDATE source_version SET retracted = 1 WHERE connection_id = ? AND native_id = ? AND retracted = 0`,
      ).run(connectionId, nativeId);

      const ids = rows.map((r) => r.id);
      const staleRes = db.prepare(
        `UPDATE work_item SET status = 'stale', updated_at = ?
         WHERE id IN (
           SELECT DISTINCT work_item_id FROM evidence
           WHERE source_version_id IN (${ids.map(() => '?').join(',')})
         ) AND status IN ('published', 'pending_verification')`,
      ).run(timestamp, ...ids);

      return {
        found: true,
        retractedCount: updateRes.changes,
        invalidatedWorkItems: staleRes.changes,
        sourceVersionIds: ids,
      };
    });
    if (result.retractedCount > 0) {
      recordAuditEvent(db, {
        category: 'guardrail',
        action: 'source_retracted',
        severity: 'warn',
        actor: 'system',
        targetType: 'source',
        targetId: `${connectionId}:${nativeId}`,
        summary: `来源消息已撤回（${result.retractedCount} 个版本），${result.invalidatedWorkItems} 条关联简报已标记需重算`,
        details: {
          connectionId,
          retractedCount: result.retractedCount,
          invalidatedWorkItems: result.invalidatedWorkItems,
        },
        nowMs,
      });
    }
    return result;
  }

  function findEmailCluesByMessageId(connectionId, messageId) {
    if (!messageId) return [];
    return db.prepare(
      `SELECT smc.*, sv.occurred_at, sv.retracted
       FROM source_mail_clue smc
       JOIN source_version sv ON sv.id = smc.source_version_id
       WHERE smc.connection_id = ? AND smc.message_id = ?
       ORDER BY smc.created_at ASC`,
    ).all(connectionId, messageId).map((row) => ({
      ...row,
      references: safeParseJson(row.references_json) || [],
      attachments: safeParseJson(row.attachments_json) || [],
      isDelegated: Boolean(row.is_delegated),
      hasUnparsedAttachments: Boolean(row.has_unparsed_attachments),
      retracted: Boolean(row.retracted),
    }));
  }

  function listConnectionMetadata({ connectionId = null, includeDeleted = false, nowMs = Date.now() } = {}) {
    const connections = connectionId
      ? (includeDeleted
          ? db.prepare(`SELECT * FROM connection WHERE id = ?`).all(connectionId)
          : db.prepare(`SELECT * FROM connection WHERE id = ? AND status != 'deleted'`).all(connectionId))
      : (includeDeleted
          ? db.prepare(`SELECT * FROM connection ORDER BY created_at ASC, id ASC`).all()
          : db.prepare(`SELECT * FROM connection WHERE status != 'deleted' ORDER BY created_at ASC, id ASC`).all());

    if (connections.length === 0) return [];

    const cursorsByConn = new Map();
    const countsByConn = new Map();
    const credsByConn = new Map();

    const cursorRows = connectionId
      ? db.prepare(
          `SELECT connection_id, scope_key, cursor_value, coverage_status, updated_at
           FROM sync_cursor WHERE connection_id = ? ORDER BY scope_key ASC`,
        ).all(connectionId)
      : db.prepare(
          `SELECT connection_id, scope_key, cursor_value, coverage_status, updated_at
           FROM sync_cursor ORDER BY connection_id ASC, scope_key ASC`,
        ).all();
    for (const c of cursorRows) {
      let arr = cursorsByConn.get(c.connection_id);
      if (!arr) {
        arr = [];
        cursorsByConn.set(c.connection_id, arr);
      }
      arr.push({
        scopeKey: c.scope_key,
        cursorValue: c.cursor_value,
        parsedCursor: safeParseJson(c.cursor_value),
        coverageStatus: c.coverage_status,
        updatedAt: c.updated_at,
      });
    }

    const countRows = connectionId
      ? db.prepare(
          `SELECT connection_id, COUNT(*) AS total, SUM(CASE WHEN retracted = 1 THEN 1 ELSE 0 END) AS retracted
           FROM source_version WHERE connection_id = ? GROUP BY connection_id`,
        ).all(connectionId)
      : db.prepare(
          `SELECT connection_id, COUNT(*) AS total, SUM(CASE WHEN retracted = 1 THEN 1 ELSE 0 END) AS retracted
           FROM source_version GROUP BY connection_id`,
        ).all();
    for (const row of countRows) {
      countsByConn.set(row.connection_id, row);
    }

    const credRows = connectionId
      ? db.prepare(
          `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
           FROM credential WHERE connection_id = ?
           ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC`,
        ).all(connectionId)
      : db.prepare(
          `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
           FROM credential
           ORDER BY connection_id ASC, CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC`,
        ).all();
    for (const row of credRows) {
      let arr = credsByConn.get(row.connection_id);
      if (!arr) {
        arr = [];
        credsByConn.set(row.connection_id, arr);
      }
      arr.push(redactCredentialMetadata(row, nowMs));
    }

    return connections.map((conn) => {
      const cursors = cursorsByConn.get(conn.id) || [];
      const counts = countsByConn.get(conn.id);
      const credentials = credsByConn.get(conn.id) || [];
      const primaryCred = credentials.find((c) => c.status === 'active') || credentials[0] || null;

      let coverageStatus = 'pending';
      if (conn.status === 'revoked') {
        coverageStatus = 'gap';
      } else if (cursors.length > 0) {
        if (cursors.some((c) => c.coverageStatus === 'gap')) coverageStatus = 'gap';
        else if (cursors.some((c) => c.coverageStatus === 'partial')) coverageStatus = 'partial';
        else coverageStatus = 'complete';
      }

      const rawScope = safeParseJson(conn.scope_json) || {};
      const organizationName = organizationNameFromScope(rawScope);
      return {
        id: conn.id,
        channel: conn.channel,
        tenantKey: conn.tenant_key,
        displayName: conn.display_name,
        organizationName,
        sourceLabel: formatConnectionLabel(conn.display_name, organizationName),
        scope: redactSecrets(rawScope),
        status: conn.status,
        coverageStatus,
        lastSyncedAt: conn.last_synced_at,
        createdAt: conn.created_at,
        sourceCount: counts?.total || 0,
        retractedCount: counts?.retracted || 0,
        cursors,
        hasCredential: credentials.length > 0,
        credentialKind: primaryCred?.kind || null,
        credentialStatus: primaryCred?.status || null,
        credentialExpiresAt: primaryCred?.expiresAt || null,
        credentialUpdatedAt: primaryCred?.updatedAt || null,
        credentialKeyVersion: primaryCred?.keyVersion || null,
        credentials,
      };
    });
  }

  function listConnections(nowMs = Date.now()) {
    return listConnectionMetadata({ nowMs });
  }

  function getSyncSettings(opts = {}) {
    return getSyncSettingsFromDb(db, opts);
  }

  function saveSyncSettings(opts = {}) {
    return saveSyncSettingsInDb(db, opts);
  }

  function recordWorkerHeartbeat(opts = {}) {
    return recordWorkerHeartbeatInDb(db, opts);
  }

  function clearWorkerHeartbeat(opts = {}) {
    return clearWorkerHeartbeatInDb(db, opts);
  }

  function getWorkerStatus(opts = {}) {
    return getWorkerStatusFromDb(db, opts);
  }

  function updateConnectionSchedule({ connectionId, syncIntervalMs, status, nowMs = Date.now() } = {}) {
    const connId = String(connectionId || '').trim();
    if (!connId) throw new Error('connection_id_required');
    const hasInterval = syncIntervalMs !== undefined;
    const normalizedInterval = hasInterval
      ? normalizeSyncIntervalMs(syncIntervalMs, { allowNull: true })
      : undefined;
    if (status !== undefined && status !== null && !['active', 'paused'].includes(status)) {
      throw new Error('invalid_connection_status');
    }

    return withImmediateTransaction(db, () => {
      const row = db.prepare(`SELECT id, status, scope_json FROM connection WHERE id = ?`).get(connId);
      if (!row) return null;

      const scope = safeParseJson(row.scope_json) || {};
      if (hasInterval) {
        if (normalizedInterval === null) {
          delete scope.syncIntervalMs;
        } else {
          scope.syncIntervalMs = normalizedInterval;
        }
        db.prepare(`UPDATE connection SET scope_json = ? WHERE id = ?`).run(
          JSON.stringify(redactSecrets(scope)),
          connId,
        );
      }

      if (status !== undefined && status !== null) {
        db.prepare(`UPDATE connection SET status = ? WHERE id = ?`).run(status, connId);
      }

      return listConnectionMetadata({ connectionId: connId, nowMs })[0] || null;
    });
  }

  function updateConnectionDetails({
    connectionId,
    displayName,
    scopePatch = null,
    credential = undefined,
    reactivate = false,
    nowMs = Date.now(),
  } = {}) {
    const connId = String(connectionId || '').trim();
    if (!connId) throw new Error('connection_id_required');
    const row = db
      .prepare(`SELECT id, channel, display_name, status, scope_json FROM connection WHERE id = ? AND status != 'deleted'`)
      .get(connId);
    if (!row) return null;

    const nextName =
      displayName !== undefined
        ? String(displayName || '').trim()
        : row.display_name;
    if (!nextName || nextName.length > 120) {
      throw new Error('invalid_display_name');
    }

    const currentScope = safeParseJson(row.scope_json) || {};
    const nextScope = { ...currentScope };
    if (scopePatch && typeof scopePatch === 'object' && !Array.isArray(scopePatch)) {
      for (const [k, v] of Object.entries(scopePatch)) {
        if (v === undefined) continue;
        if (v === null || v === '') {
          delete nextScope[k];
        } else {
          nextScope[k] = v;
        }
      }
    }

    const nextStatus =
      (credential && typeof credential === 'object') || reactivate
        ? (row.status === 'revoked' || row.status === 'error' ? 'active' : row.status)
        : row.status;

    withImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE connection SET display_name = ?, scope_json = ?, status = ? WHERE id = ?`,
      ).run(nextName, JSON.stringify(nextScope), nextStatus, connId);
    });

    if (credential && typeof credential === 'object') {
      const existingCred =
        (credential.kind
          ? loadConnectionCredential(connId, { kind: credential.kind, allowNonActive: true })
          : null) ||
        loadConnectionCredential(connId, { kind: null, allowNonActive: true });
      const mergedSecret =
        existingCred?.data && typeof existingCred.data === 'object'
          ? { ...existingCred.data, ...credential }
          : { ...credential };
      const kind = existingCred?.kind || credential.kind || row.channel || 'default';
      delete mergedSecret.kind;
      delete mergedSecret.expiresAt;
      delete mergedSecret.status;
      saveConnectionCredential({
        connectionId: connId,
        kind,
        secret: mergedSecret,
        expiresAt: credential.expiresAt ?? existingCred?.expiresAt ?? null,
        status: 'active',
        nowMs,
      });
    }

    return listConnectionMetadata({ connectionId: connId, nowMs })[0] || null;
  }

  function revokeConnection({ connectionId, nowMs = Date.now() } = {}) {
    const connId = String(connectionId || '').trim();
    if (!connId) throw new Error('connection_id_required');
    const row = db
      .prepare(`SELECT id, status, display_name, channel FROM connection WHERE id = ? AND status != 'deleted'`)
      .get(connId);
    if (!row) return null;
    const updatedAt = nowIso(nowMs);
    withImmediateTransaction(db, () => {
      db.prepare(`UPDATE connection SET status = 'revoked' WHERE id = ?`).run(connId);
      db.prepare(`UPDATE credential SET status = 'revoked', updated_at = ? WHERE connection_id = ?`).run(updatedAt, connId);
    });
    return {
      found: true,
      alreadyRevoked: row.status === 'revoked',
      connection: listConnectionMetadata({ connectionId: connId, nowMs })[0] || null,
    };
  }

  function deleteConnection({ connectionId, nowMs = Date.now() } = {}) {
    const connId = String(connectionId || '').trim();
    if (!connId) throw new Error('connection_id_required');
    const row = db
      .prepare(`SELECT id, channel, display_name, status FROM connection WHERE id = ? AND status != 'deleted'`)
      .get(connId);
    if (!row) return { found: false, deleted: false };

    let mode = 'hard';
    let retractedSources = 0;
    withImmediateTransaction(db, () => {
      db.prepare(`DELETE FROM credential WHERE connection_id = ?`).run(connId);
      db.prepare(`DELETE FROM sync_cursor WHERE connection_id = ?`).run(connId);
      db.prepare(`DELETE FROM source_mail_clue WHERE connection_id = ?`).run(connId);
      const countRow = db.prepare(`SELECT COUNT(*) AS c FROM source_version WHERE connection_id = ?`).get(connId);
      const sourceCount = Number(countRow?.c || 0);
      if (sourceCount === 0) {
        db.prepare(`DELETE FROM connection WHERE id = ?`).run(connId);
        mode = 'hard';
      } else {
        const res = db
          .prepare(`UPDATE source_version SET retracted = 1 WHERE connection_id = ? AND retracted = 0`)
          .run(connId);
        retractedSources = Number(res.changes || 0);
        db.prepare(`UPDATE connection SET status = 'deleted' WHERE id = ?`).run(connId);
        mode = 'soft_archived';
      }
    });

    return {
      found: true,
      deleted: true,
      mode,
      retractedSources,
      connection: { id: row.id, channel: row.channel, displayName: row.display_name },
      deletedAt: nowIso(nowMs),
    };
  }

  function getModelSettings(options = {}) {
    return getModelSettingsFromDb(db, options);
  }

  function saveModelSettings(options = {}) {
    return saveModelSettingsInDb(db, {
      ...options,
      getMasterKey,
      keyVersion,
    });
  }

  function resolveConfiguredProviders(options = {}) {
    return resolveConfiguredProvidersFromDb(db, {
      ...options,
      getMasterKey,
    });
  }

  function buildTestProvider(options = {}) {
    return buildTestProviderFromDb(db, {
      ...options,
      getMasterKey,
    });
  }

  return {
    getSyncCursor,
    setSyncCursor,
    updateConnectionStatus,
    getSyncSettings,
    saveSyncSettings,
    recordWorkerHeartbeat,
    clearWorkerHeartbeat,
    getWorkerStatus,
    getModelSettings,
    saveModelSettings,
    resolveConfiguredProviders,
    buildTestProvider,
    updateConnectionSchedule,
    updateConnectionDetails,
    revokeConnection,
    deleteConnection,
    saveConnectionCredential,
    loadConnectionCredential,
    getCredentialMetadata,
    markCredentialStatus,
    upsertConnectionConfig,
    rememberConversationName,
    listConnectionMetadata,
    recordModelPreflight,
    listModelPreflights,
    getLatestModelPreflight,
    retractSource,
    findEmailCluesByMessageId,
    listConnections,
  };
}
