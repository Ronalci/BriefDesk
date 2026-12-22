import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from '../credentials.mjs';
import { prepareCached, withImmediateTransaction } from '../schema.mjs';
import { upsertSourceIdentityContextTx } from '../source-identity-context.mjs';
import { writeEvidenceFile } from '../vault.mjs';
import { normalizeNativeId } from './identity.mjs';
import { EVIDENCE_READ_CONCURRENCY, mapWithConcurrency, nowIso, orderedPair } from './shared.mjs';

export function createIngestionModule({ db, vaultDir, identity }) {
  const { ensureIdentityTx } = identity;

  function enqueueJobTx({ type, dedupeKey, payload, nowMs = Date.now() }) {
    const existing = prepareCached(db, 'SELECT id, status FROM job_queue WHERE dedupe_key = ?').get(dedupeKey);
    if (existing) {
      return { id: existing.id, created: false, status: existing.status };
    }
    const id = `job_${randomUUID().slice(0, 12)}`;
    prepareCached(
      db,
      `INSERT INTO job_queue (id, type, dedupe_key, status, payload_json, attempts, available_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?)`,
    ).run(id, type, dedupeKey, JSON.stringify(payload), nowMs, nowMs, nowMs);
    return { id, created: true, status: 'pending' };
  }

  /**
   * Atomic vault persistence + single SQLite IMMEDIATE transaction ingest:
   *   1. Write raw payloads atomically to local content-addressed vault
   *   2. Single BEGIN IMMEDIATE transaction writes connection, project, identities,
   *      source_versions, logical jobs (idempotent), and advances sync cursor.
   */
  async function ingestSources({
    connection,
    project = null,
    sources,
    cursor = null,
    jobType = 'judge_case',
    jobDedupeKey = null,
    enqueueIfAllDuplicate = true,
    nowMs = Date.now(),
    onBeforeCommit = null,
  }) {
    const persistedFiles = await mapWithConcurrency(
      sources,
      EVIDENCE_READ_CONCURRENCY,
      async (src) => {
        const file = await writeEvidenceFile(vaultDir, {
          connectionId: connection.id,
          channel: src.channel || connection.channel,
          nativeId: src.nativeId,
          version: src.version ?? 1,
          sender: src.sender,
          occurredAt: src.occurredAt,
          text: src.text,
          metadata: src.metadata || {},
        });
        return { src, file };
      },
    );

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO connection (id, channel, tenant_key, display_name, scope_json, status, last_synced_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_synced_at = excluded.last_synced_at, status = 'active'`,
      ).run(
        connection.id,
        connection.channel,
        connection.tenantKey || '',
        connection.displayName || connection.id,
        JSON.stringify(redactSecrets(connection.scope || {})),
        timestamp,
        timestamp,
      );

      let projectId = null;
      if (project) {
        projectId = project.id;
        db.prepare(
          `INSERT INTO project (id, name, aliases_json, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
        ).run(project.id, project.name, JSON.stringify(project.aliases || []), timestamp);
      }

      const ingestedSources = [];
      const identities = [];

      const selectExactSvStmt = prepareCached(
        db,
        `SELECT id, version, content_hash, retracted FROM source_version
         WHERE connection_id = ? AND native_id = ? AND version = ?`,
      );
      const selectLatestSvStmt = prepareCached(
        db,
        `SELECT id, version, content_hash, file_path, retracted FROM source_version
         WHERE connection_id = ? AND native_id = ?
         ORDER BY version DESC LIMIT 1`,
      );
      const insertSvStmt = prepareCached(
        db,
        `INSERT INTO source_version
         (id, connection_id, channel, native_id, version, content_hash, file_path, sender_identity_id, project_id, occurred_at, allowed_scope, retracted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const { src, file } of persistedFiles) {
        let existingSv = null;
        let resolvedVersion = src.version ?? 1;

        if (src.version != null) {
          existingSv = selectExactSvStmt.get(connection.id, src.nativeId, resolvedVersion);
        } else {
          const latestSv = selectLatestSvStmt.get(connection.id, src.nativeId);
          if (latestSv) {
            let sameSource =
              latestSv.content_hash === file.contentHash &&
              Boolean(latestSv.retracted) === Boolean(src.retracted);
            if (!sameSource && Boolean(latestSv.retracted) === Boolean(src.retracted)) {
              try {
                const prevJson = JSON.parse(readFileSync(join(vaultDir, latestSv.file_path), 'utf8'));
                sameSource =
                  prevJson.text === src.text &&
                  Boolean(prevJson.metadata?.updated) === Boolean(src.metadata?.updated) &&
                  (prevJson.metadata?.updateTime || null) === (src.metadata?.updateTime || null);
              } catch {
                sameSource = false;
              }
            }
            if (sameSource) {
              existingSv = latestSv;
              resolvedVersion = latestSv.version;
            } else {
              resolvedVersion = latestSv.version + 1;
            }
          }
        }

        const isNewSource = !existingSv;
        const sender = src.sender || {};
        const senderChannel = sender.channel || src.channel || connection.channel;
        const senderIdRes = ensureIdentityTx({
          channel: senderChannel,
          tenantKey: sender.tenantKey ?? connection.tenantKey ?? '',
          nativeId: sender.nativeId || sender.displayName || 'unknown',
          displayName: sender.displayName || '',
          senderType: sender.senderType || 'user',
          kind: sender.kind,
          occurredAt: src.occurredAt || timestamp,
          attrs: sender.attrs || [],
          incrementCount: isNewSource,
        });
        identities.push(senderIdRes);

        let delegateRes = null;
        if (src.delegate && src.delegate.nativeId) {
          const delegateChannel = src.delegate.channel || senderChannel;
          const normSenderNative = normalizeNativeId(senderChannel, sender.nativeId || sender.displayName || 'unknown');
          const normDelegateNative = normalizeNativeId(delegateChannel, src.delegate.nativeId);
          if (normDelegateNative && normDelegateNative !== normSenderNative) {
            delegateRes = ensureIdentityTx({
              channel: delegateChannel,
              tenantKey: src.delegate.tenantKey ?? connection.tenantKey ?? '',
              nativeId: src.delegate.nativeId,
              displayName: src.delegate.displayName || '',
              senderType: src.delegate.senderType || 'user',
              kind: src.delegate.kind,
              occurredAt: src.occurredAt || timestamp,
              attrs: [
                ...(src.delegate.attrs || []),
                {
                  type: 'role',
                  rawValue: `delegate_for:${normSenderNative}`,
                  authority: 'authoritative',
                  source: 'email_header_sender',
                },
              ],
              incrementCount: isNewSource,
            });
            // R4: Sender and From are separate identities and MUST NOT be merged
            const [a, b] = orderedPair(senderIdRes.identityId, delegateRes.identityId);
            db.prepare(
              `INSERT OR IGNORE INTO link_constraint (identity_a, identity_b, type, source, reason, created_at)
               VALUES (?, ?, 'cannot', 'system', 'R4_email_sender_delegate', ?)`,
            ).run(a, b, timestamp);
          }
        }

        let sourceVersionId;
        let created = false;
        if (existingSv) {
          sourceVersionId = existingSv.id;
        } else {
          sourceVersionId = src.id || `sv_${randomUUID().slice(0, 12)}`;
          created = true;
          insertSvStmt.run(
            sourceVersionId,
            connection.id,
            src.channel || connection.channel,
            src.nativeId,
            resolvedVersion,
            file.contentHash,
            file.relativePath,
            senderIdRes.identityId,
            projectId,
            src.occurredAt || timestamp,
            src.allowedScope || 'default',
            src.retracted ? 1 : 0,
            timestamp,
          );

          if (src.mailClue) {
            db.prepare(
              `INSERT OR IGNORE INTO source_mail_clue
               (source_version_id, connection_id, folder, uid_validity, uid, message_id, in_reply_to, references_json, from_address, sender_address, is_delegated, has_unparsed_attachments, attachments_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              sourceVersionId,
              connection.id,
              src.mailClue.folder,
              String(src.mailClue.uidValidity ?? ''),
              Number(src.mailClue.uid || 0),
              src.mailClue.messageId || null,
              src.mailClue.inReplyTo || null,
              JSON.stringify(src.mailClue.references || []),
              src.mailClue.fromAddress || null,
              src.mailClue.senderAddress || null,
              src.mailClue.isDelegated ? 1 : 0,
              src.mailClue.hasUnparsedAttachments ? 1 : 0,
              JSON.stringify(src.mailClue.attachments || []),
              timestamp,
            );
          }

          upsertSourceIdentityContextTx(db, sourceVersionId, src.metadata || {}, src.mailClue || null);
        }

        // Auto-suggest assistant_of relation when R4 delegate header is present
        if (delegateRes?.personId && senderIdRes?.personId && delegateRes.personId !== senderIdRes.personId) {
          try {
            db.prepare(
              `INSERT OR IGNORE INTO person_relation
               (id, from_person_id, to_person_id, relation_type, status, source, evidence_source_version_id, note, created_at, updated_at)
               VALUES (?, ?, ?, 'assistant_of', 'suggested', 'rule', ?, '检测到邮件代发关系（R4）', ?, ?)`,
            ).run(
              `prel_${randomUUID().slice(0, 12)}`,
              delegateRes.personId,
              senderIdRes.personId,
              sourceVersionId,
              timestamp,
              timestamp,
            );
          } catch {
            // ignore if person_relation table absent in legacy fixture
          }
        }

        ingestedSources.push({
          id: sourceVersionId,
          nativeId: src.nativeId,
          version: resolvedVersion,
          contentHash: file.contentHash,
          filePath: file.relativePath,
          senderIdentityId: senderIdRes.identityId,
          personId: senderIdRes.personId,
          delegateIdentityId: delegateRes?.identityId || null,
          delegatePersonId: delegateRes?.personId || null,
          retracted: Boolean(src.retracted),
          created,
        });
      }

      let job = null;
      const jobSources = ingestedSources.filter((s) => !s.retracted);
      if (jobSources.length > 0) {
        const dedupeKey =
          jobDedupeKey ||
          `${jobType}:${connection.id}:${jobSources.map((s) => `${s.nativeId}@v${s.version}`).sort().join(',')}`;

        const hasNewSource = jobSources.some((s) => s.created);
        if (hasNewSource || enqueueIfAllDuplicate) {
          job = enqueueJobTx({
            type: jobType,
            dedupeKey,
            payload: {
              connectionId: connection.id,
              projectId,
              sourceVersionIds: jobSources.map((s) => s.id),
            },
            nowMs,
          });
        } else {
          const existingJob = db.prepare('SELECT id, status FROM job_queue WHERE dedupe_key = ?').get(dedupeKey);
          if (existingJob) {
            job = { id: existingJob.id, created: false, status: existingJob.status };
          }
        }
      }

      if (cursor) {
        db.prepare(
          `INSERT INTO sync_cursor (connection_id, scope_key, cursor_value, coverage_status, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(connection_id, scope_key) DO UPDATE SET
             cursor_value = excluded.cursor_value,
             coverage_status = excluded.coverage_status,
             updated_at = excluded.updated_at`,
        ).run(
          connection.id,
          cursor.scopeKey,
          String(cursor.value),
          cursor.coverageStatus || 'complete',
          timestamp,
        );
      }

      if (typeof onBeforeCommit === 'function') {
        onBeforeCommit({ ingestedSources, job });
      }

      return {
        connectionId: connection.id,
        projectId,
        sources: ingestedSources,
        identities,
        job,
      };
    });
  }

  // ── Lease Queue API ───────────────────────────────────────────────────────
  function enqueueJob(params) {
    return withImmediateTransaction(db, () => enqueueJobTx(params));
  }

  function claimNextJob({ workerId, leaseMs = 30_000, maxAttempts = 5, nowMs = Date.now() }) {
    return withImmediateTransaction(db, () => {
      // Transition expired leased jobs that already exhausted maxAttempts to terminal 'failed'
      db.prepare(
        `UPDATE job_queue
         SET status = 'failed',
             last_error = COALESCE(last_error, 'lease_expired_max_attempts'),
             lease_token = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE status = 'leased' AND lease_expires_at <= ? AND attempts >= ?`,
      ).run(nowMs, nowMs, maxAttempts);

      const candidate = db.prepare(
        `SELECT * FROM job_queue
         WHERE (status = 'pending' AND available_at <= ?)
            OR (status = 'leased' AND lease_expires_at <= ? AND attempts < ?)
         ORDER BY created_at ASC
         LIMIT 1`,
      ).get(nowMs, nowMs, maxAttempts);

      if (!candidate) return null;

      const leaseToken = `lease_${randomUUID()}`;
      const expiresAt = nowMs + leaseMs;
      const updated = db.prepare(
        `UPDATE job_queue
         SET status = 'leased',
             lease_token = ?,
             lease_owner = ?,
             lease_expires_at = ?,
             attempts = attempts + 1,
             updated_at = ?
         WHERE id = ?
           AND ((status = 'pending' AND available_at <= ?) OR (status = 'leased' AND lease_expires_at <= ? AND attempts < ?))`,
      ).run(leaseToken, workerId, expiresAt, nowMs, candidate.id, nowMs, nowMs, maxAttempts);

      if (updated.changes !== 1) return null;
      return {
        id: candidate.id,
        type: candidate.type,
        dedupeKey: candidate.dedupe_key,
        attempts: candidate.attempts + 1,
        leaseToken,
        leaseOwner: workerId,
        leaseExpiresAt: expiresAt,
        payload: JSON.parse(candidate.payload_json),
      };
    });
  }

  function renewJobLease({ jobId, leaseToken, leaseMs = 30_000, nowMs = Date.now() }) {
    return withImmediateTransaction(db, () => {
      const expiresAt = nowMs + leaseMs;
      const res = db.prepare(
        `UPDATE job_queue
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'leased' AND lease_token = ? AND lease_expires_at > ?`,
      ).run(expiresAt, nowMs, jobId, leaseToken, nowMs);
      return { ok: res.changes === 1, leaseExpiresAt: res.changes === 1 ? expiresAt : null };
    });
  }

  function completeJobTx({ jobId, leaseToken, result = {}, nowMs = Date.now() }) {
    const res = db.prepare(
      `UPDATE job_queue
       SET status = 'completed',
           result_json = ?,
           lease_token = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND status = 'leased' AND lease_token = ? AND lease_expires_at > ?`,
    ).run(JSON.stringify(result), nowMs, jobId, leaseToken, nowMs);

    if (res.changes !== 1) {
      return { ok: false, reason: 'stale_or_invalid_lease' };
    }
    return { ok: true };
  }

  function completeJob(params) {
    return withImmediateTransaction(db, () => completeJobTx(params));
  }

  function failJob({ jobId, leaseToken, error, retryDelayMs = 5_000, maxAttempts = 5, nowMs = Date.now() }) {
    return withImmediateTransaction(db, () => {
      const row = db.prepare('SELECT attempts FROM job_queue WHERE id = ? AND lease_token = ?').get(jobId, leaseToken);
      if (!row) return { ok: false, reason: 'stale_or_invalid_lease' };
      const terminal = row.attempts >= maxAttempts;
      const effectiveDelayMs =
        retryDelayMs > 0
          ? Math.min(retryDelayMs * (2 ** Math.max(0, row.attempts - 1)), 300_000)
          : 0;
      const res = db.prepare(
        `UPDATE job_queue
         SET status = ?,
             last_error = ?,
             available_at = ?,
             lease_token = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'leased' AND lease_token = ?`,
      ).run(
        terminal ? 'failed' : 'pending',
        String(error || 'unknown_error'),
        nowMs + effectiveDelayMs,
        nowMs,
        jobId,
        leaseToken,
      );
      return { ok: res.changes === 1, terminal };
    });
  }

  return {
    ingestSources,
    enqueueJob,
    claimNextJob,
    renewJobLease,
    completeJob,
    completeJobTx,
    failJob,
  };
}
