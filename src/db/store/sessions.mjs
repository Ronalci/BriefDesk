import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PAIRING_TTL_MS,
  generatePairingCode,
  generateSessionToken,
  hashSecret,
  normalizePairingCode,
} from '../../server/auth.mjs';
import { prepareCached, withImmediateTransaction } from '../schema.mjs';
import { nowIso } from './shared.mjs';

export function createSessionsModule({ db }) {
  function sanitizeSessionRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      deviceName: row.device_name,
      platform: row.platform,
      status: row.status,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at || null,
      revokedAt: row.revoked_at || null,
    };
  }

  function createPairingCode({
    deviceName = '',
    createdBy = 'admin',
    ttlMs = null,
    ttlSeconds = null,
    expiresAt = null,
    nowMs = Date.now(),
  } = {}) {
    let resolvedExpiresIso;
    if (expiresAt) {
      const parsed = Date.parse(expiresAt);
      if (!Number.isFinite(parsed)) throw new Error('invalid_expires_at');
      resolvedExpiresIso = new Date(parsed).toISOString();
    } else {
      const effectiveTtlMs =
        ttlMs != null
          ? Number(ttlMs)
          : ttlSeconds != null
            ? Number(ttlSeconds) * 1000
            : DEFAULT_PAIRING_TTL_MS;
      if (!Number.isFinite(effectiveTtlMs)) throw new Error('invalid_pairing_ttl');
      resolvedExpiresIso = nowIso(nowMs + effectiveTtlMs);
    }

    const id = `pair_${randomUUID().slice(0, 12)}`;
    const code = generatePairingCode();
    const codeHash = hashSecret(normalizePairingCode(code));
    const createdAt = nowIso(nowMs);
    const cleanDeviceName = String(deviceName || '').trim();
    const cleanCreatedBy = String(createdBy || 'admin').trim() || 'admin';

    const pruneCutoffIso = nowIso(nowMs - 86_400_000);
    withImmediateTransaction(db, () => {
      prepareCached(
        db,
        `DELETE FROM pairing_code WHERE expires_at <= ? AND (consumed_at IS NULL OR consumed_at <= ?)`,
      ).run(pruneCutoffIso, pruneCutoffIso);
      prepareCached(
        db,
        `INSERT INTO pairing_code (id, code_hash, device_name, created_by, expires_at, consumed_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      ).run(id, codeHash, cleanDeviceName, cleanCreatedBy, resolvedExpiresIso, createdAt);
    });

    return {
      id,
      code,
      deviceName: cleanDeviceName,
      createdBy: cleanCreatedBy,
      expiresAt: resolvedExpiresIso,
      createdAt,
    };
  }

  function exchangePairingCode({
    code,
    deviceName = '',
    platform = 'macos',
    nowMs = Date.now(),
  } = {}) {
    const normalized = normalizePairingCode(code);
    if (!normalized) {
      return { ok: false, statusCode: 400, error: 'pairing_code_required' };
    }
    const codeHash = hashSecret(normalized);
    const timestamp = nowIso(nowMs);

    return withImmediateTransaction(db, () => {
      const row = db.prepare(`SELECT * FROM pairing_code WHERE code_hash = ?`).get(codeHash);
      if (!row) {
        return { ok: false, statusCode: 401, error: 'invalid_pairing_code' };
      }
      if (row.consumed_at) {
        return { ok: false, statusCode: 409, error: 'pairing_code_consumed' };
      }
      const expiresMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        return { ok: false, statusCode: 401, error: 'pairing_code_expired' };
      }

      const upd = db.prepare(
        `UPDATE pairing_code SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`,
      ).run(timestamp, row.id);
      if (upd.changes !== 1) {
        return { ok: false, statusCode: 409, error: 'pairing_code_consumed' };
      }

      const sessionId = `sess_${randomUUID().slice(0, 12)}`;
      const token = generateSessionToken();
      const tokenHash = hashSecret(token);
      const resolvedDeviceName = String(deviceName || '').trim() || row.device_name || 'BriefDesk Client';
      const resolvedPlatform = String(platform || 'macos').trim() || 'macos';

      db.prepare(
        `INSERT INTO device_session (id, device_name, platform, token_hash, status, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
      ).run(sessionId, resolvedDeviceName, resolvedPlatform, tokenHash, timestamp, timestamp);

      const sessionRow = db.prepare(
        `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
         FROM device_session WHERE id = ?`,
      ).get(sessionId);

      return {
        ok: true,
        statusCode: 200,
        session: sanitizeSessionRow(sessionRow),
        token,
      };
    });
  }

  function verifySessionToken(arg1, arg2 = {}) {
    const opts = typeof arg1 === 'string' ? { ...arg2, token: arg1 } : { ...(arg1 || {}) };
    const {
      token,
      touchLastSeen = true,
      lastSeenThrottleMs = 60_000,
      nowMs = Date.now(),
    } = opts;
    const rawToken = typeof token === 'string' ? token.trim() : '';
    if (!rawToken) {
      return { valid: false, ok: false, error: 'session_revoked_or_invalid', session: null };
    }

    const tokenHash = hashSecret(rawToken);
    const row = prepareCached(
      db,
      `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
       FROM device_session WHERE token_hash = ?`,
    ).get(tokenHash);
    if (!row || row.status !== 'active') {
      return {
        valid: false,
        ok: false,
        error: 'session_revoked_or_invalid',
        session: row ? sanitizeSessionRow(row) : null,
      };
    }

    if (touchLastSeen) {
      const prevMs = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
      const shouldUpdate =
        !row.last_seen_at ||
        Number.isNaN(prevMs) ||
        lastSeenThrottleMs <= 0 ||
        Math.abs(nowMs - prevMs) >= lastSeenThrottleMs;
      if (shouldUpdate) {
        const timestamp = nowIso(nowMs);
        prepareCached(
          db,
          `UPDATE device_session SET last_seen_at = ? WHERE id = ? AND status = 'active'`,
        ).run(timestamp, row.id);
        row.last_seen_at = timestamp;
      }
    }

    return {
      valid: true,
      ok: true,
      session: sanitizeSessionRow(row),
    };
  }

  function listDeviceSessions({ status = null } = {}) {
    const cleanStatus = status ? String(status).trim().toLowerCase() : null;
    const rows =
      cleanStatus === 'active' || cleanStatus === 'revoked'
        ? db.prepare(
            `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
             FROM device_session WHERE status = ? ORDER BY created_at DESC, rowid DESC`,
          ).all(cleanStatus)
        : db.prepare(
            `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
             FROM device_session ORDER BY created_at DESC, rowid DESC`,
          ).all();
    return rows.map(sanitizeSessionRow);
  }

  function revokeDeviceSession(arg1, arg2 = {}) {
    const opts = typeof arg1 === 'string' ? { ...arg2, sessionId: arg1 } : { ...(arg1 || {}) };
    const sessionId = opts.sessionId || opts.id;
    const nowMs = opts.nowMs ?? Date.now();
    if (!sessionId) {
      return { ok: false, found: false, error: 'session_not_found' };
    }

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const existing = db.prepare(
        `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
         FROM device_session WHERE id = ?`,
      ).get(sessionId);
      if (!existing) {
        return { ok: false, found: false, error: 'session_not_found' };
      }
      if (existing.status === 'revoked') {
        return {
          ok: true,
          found: true,
          alreadyRevoked: true,
          revoked: true,
          session: sanitizeSessionRow(existing),
        };
      }

      db.prepare(
        `UPDATE device_session SET status = 'revoked', revoked_at = ? WHERE id = ?`,
      ).run(timestamp, sessionId);

      const updated = db.prepare(
        `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
         FROM device_session WHERE id = ?`,
      ).get(sessionId);
      return {
        ok: true,
        found: true,
        alreadyRevoked: false,
        revoked: true,
        session: sanitizeSessionRow(updated),
      };
    });
  }

  return {
    createPairingCode,
    exchangePairingCode,
    verifySessionToken,
    listDeviceSessions,
    revokeDeviceSession,
  };
}
