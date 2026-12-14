import { randomUUID } from 'node:crypto';
import { withImmediateTransaction } from '../schema.mjs';
import { nowIso } from './shared.mjs';

const NOTIFICATION_STATUSES = new Set(['pending', 'delivered', 'failed', 'unknown']);

export function createNotificationsModule({ db }) {
  function mapNotificationRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      platformUuid: row.platform_uuid,
      channel: row.channel,
      recipientOpenId: row.recipient_open_id,
      workItemId: row.work_item_id || null,
      ruleKey: row.rule_key,
      status: row.status,
      title: row.title,
      bodyPreview: row.body_preview,
      instanceUrl: row.instance_url,
      platformMessageId: row.platform_message_id || null,
      attempts: row.attempts,
      lastError: row.last_error || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function getNotificationByKey(arg) {
    const key = typeof arg === 'string' ? arg : arg?.idempotencyKey || arg?.key;
    const norm = String(key || '').trim();
    if (!norm) return null;
    const row = db.prepare(`SELECT * FROM notification_delivery WHERE idempotency_key = ?`).get(norm);
    return mapNotificationRow(row);
  }

  function getNotificationById(arg) {
    const id = typeof arg === 'string' ? arg : arg?.id;
    const norm = String(id || '').trim();
    if (!norm) return null;
    const row = db.prepare(`SELECT * FROM notification_delivery WHERE id = ?`).get(norm);
    return mapNotificationRow(row);
  }

  function listNotifications({
    status = null,
    workItemId = null,
    recipientOpenId = null,
    limit = 50,
  } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const clauses = [];
    const params = [];

    if (status) {
      const cleanStatus = String(status).trim().toLowerCase();
      if (!NOTIFICATION_STATUSES.has(cleanStatus)) {
        throw new Error(`invalid_notification_status: ${status}`);
      }
      clauses.push('status = ?');
      params.push(cleanStatus);
    }
    if (workItemId) {
      clauses.push('work_item_id = ?');
      params.push(String(workItemId).trim());
    }
    if (recipientOpenId) {
      clauses.push('recipient_open_id = ?');
      params.push(String(recipientOpenId).trim());
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT * FROM notification_delivery
         ${whereSql}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit);
    return rows.map(mapNotificationRow);
  }

  function prepareNotificationDelivery({
    idempotencyKey,
    platformUuid,
    channel = 'feishu',
    recipientOpenId,
    workItemId = null,
    ruleKey = 'manual',
    title,
    bodyPreview = '',
    instanceUrl = '',
    dedupeWindowMs = null,
    allowOutsideDedupeWindow = false,
    inFlightTimeoutMs = 60_000,
    claim = false,
    onClaim = null,
    nowMs = Date.now(),
  }) {
    const normKey = String(idempotencyKey || '').trim();
    if (!normKey) throw new Error('idempotency_key_required');
    const normRecipient = String(recipientOpenId || '').trim();
    if (!normRecipient) throw new Error('recipient_open_id_required');
    const normUuid = String(platformUuid || '').trim();
    if (!normUuid) throw new Error('platform_uuid_required');
    const resolvedWorkItemId = workItemId ? String(workItemId).trim() : null;
    const timestamp = nowIso(nowMs);

    return withImmediateTransaction(db, () => {
      const existing = db.prepare(`SELECT * FROM notification_delivery WHERE idempotency_key = ?`).get(normKey);
      if (existing) {
        if (
          existing.recipient_open_id !== normRecipient ||
          (resolvedWorkItemId && existing.work_item_id && existing.work_item_id !== resolvedWorkItemId)
        ) {
          throw new Error('idempotency_key_conflict');
        }
        if (existing.status === 'delivered') {
          return {
            created: false,
            idempotentReplay: true,
            shouldSend: false,
            inFlight: false,
            outsideDedupeWindow: false,
            claimed: false,
            record: mapNotificationRow(existing),
          };
        }
        if (existing.status === 'pending' && Number(existing.attempts) > 0) {
          const updatedMs = Date.parse(existing.updated_at);
          const staleInFlight = Number.isFinite(updatedMs) && nowMs - updatedMs > inFlightTimeoutMs;
          if (!staleInFlight) {
            return {
              created: false,
              idempotentReplay: false,
              shouldSend: false,
              inFlight: true,
              outsideDedupeWindow: false,
              claimed: false,
              record: mapNotificationRow(existing),
            };
          }
        }
        if (existing.status === 'unknown' && !allowOutsideDedupeWindow && Number.isFinite(Number(dedupeWindowMs))) {
          const createdMs = Date.parse(existing.created_at);
          if (Number.isFinite(createdMs) && nowMs - createdMs > Number(dedupeWindowMs)) {
            return {
              created: false,
              idempotentReplay: false,
              shouldSend: false,
              inFlight: false,
              outsideDedupeWindow: true,
              claimed: false,
              record: mapNotificationRow(existing),
            };
          }
        }
        if (claim) {
          const upd = db.prepare(
            `UPDATE notification_delivery
             SET status = 'pending', attempts = attempts + 1, updated_at = ?
             WHERE id = ? AND status != 'delivered'`,
          ).run(timestamp, existing.id);
          const refreshed = db.prepare(`SELECT * FROM notification_delivery WHERE id = ?`).get(existing.id);
          if (upd.changes !== 1 || refreshed.status === 'delivered') {
            return {
              created: false,
              idempotentReplay: refreshed.status === 'delivered',
              shouldSend: false,
              inFlight: false,
              outsideDedupeWindow: false,
              claimed: false,
              record: mapNotificationRow(refreshed),
            };
          }
          onClaim?.();
          return {
            created: false,
            idempotentReplay: false,
            shouldSend: true,
            inFlight: false,
            outsideDedupeWindow: false,
            claimed: true,
            record: mapNotificationRow(refreshed),
          };
        }
        return {
          created: false,
          idempotentReplay: false,
          shouldSend: true,
          inFlight: false,
          outsideDedupeWindow: false,
          claimed: false,
          record: mapNotificationRow(existing),
        };
      }

      if (resolvedWorkItemId) {
        const wi = db.prepare(`SELECT id FROM work_item WHERE id = ?`).get(resolvedWorkItemId);
        if (!wi) throw new Error('work_item_not_found');
      }

      const id = `ntf_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO notification_delivery
         (id, idempotency_key, platform_uuid, channel, recipient_open_id, work_item_id, rule_key,
          status, title, body_preview, instance_url, platform_message_id, attempts, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      ).run(
        id,
        normKey,
        normUuid,
        String(channel || 'feishu').trim() || 'feishu',
        normRecipient,
        resolvedWorkItemId,
        String(ruleKey || 'manual').trim() || 'manual',
        String(title || ''),
        String(bodyPreview || ''),
        String(instanceUrl || ''),
        claim ? 1 : 0,
        timestamp,
        timestamp,
      );

      const inserted = db.prepare(`SELECT * FROM notification_delivery WHERE id = ?`).get(id);
      if (claim) onClaim?.();
      return {
        created: true,
        idempotentReplay: false,
        shouldSend: true,
        inFlight: false,
        outsideDedupeWindow: false,
        claimed: Boolean(claim),
        record: mapNotificationRow(inserted),
      };
    });
  }

  function beginNotificationAttempt({ idempotencyKey, nowMs = Date.now() }) {
    const normKey = String(idempotencyKey || '').trim();
    if (!normKey) throw new Error('idempotency_key_required');
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const existing = db.prepare(`SELECT * FROM notification_delivery WHERE idempotency_key = ?`).get(normKey);
      if (!existing) throw new Error('notification_not_found');
      if (existing.status === 'delivered') {
        return mapNotificationRow(existing);
      }
      db.prepare(
        `UPDATE notification_delivery
         SET status = 'pending', attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND status != 'delivered'`,
      ).run(timestamp, existing.id);
      return mapNotificationRow(db.prepare(`SELECT * FROM notification_delivery WHERE id = ?`).get(existing.id));
    });
  }

  function finalizeNotificationDelivery({
    idempotencyKey,
    status,
    platformMessageId = null,
    lastError = null,
    nowMs = Date.now(),
  }) {
    const normKey = String(idempotencyKey || '').trim();
    const cleanStatus = String(status || '').trim().toLowerCase();
    if (!normKey) throw new Error('idempotency_key_required');
    if (!NOTIFICATION_STATUSES.has(cleanStatus)) {
      throw new Error(`invalid_notification_status: ${status}`);
    }
    const timestamp = nowIso(nowMs);

    return withImmediateTransaction(db, () => {
      const existing = db.prepare(`SELECT * FROM notification_delivery WHERE idempotency_key = ?`).get(normKey);
      if (!existing) throw new Error('notification_not_found');

      // Delivered is a terminal state: late 'unknown', 'failed', or 'pending' MUST NEVER overwrite it.
      if (existing.status === 'delivered' && cleanStatus !== 'delivered') {
        return mapNotificationRow(existing);
      }

      const resolvedMsgId = existing.platform_message_id || platformMessageId || null;
      const resolvedError = cleanStatus === 'delivered' ? null : (lastError ? String(lastError) : existing.last_error || null);

      if (cleanStatus === 'delivered') {
        db.prepare(
          `UPDATE notification_delivery
           SET status = 'delivered',
               platform_message_id = ?,
               last_error = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(resolvedMsgId, timestamp, existing.id);
      } else {
        db.prepare(
          `UPDATE notification_delivery
           SET status = ?,
               platform_message_id = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ? AND status != 'delivered'`,
        ).run(cleanStatus, resolvedMsgId, resolvedError, timestamp, existing.id);
      }

      return mapNotificationRow(db.prepare(`SELECT * FROM notification_delivery WHERE id = ?`).get(existing.id));
    });
  }

  return {
    getNotificationByKey,
    getNotificationById,
    listNotifications,
    prepareNotificationDelivery,
    beginNotificationAttempt,
    finalizeNotificationDelivery,
  };
}
