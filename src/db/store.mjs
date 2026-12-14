import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeEmail } from '../identity/matcher.mjs';
import { replayRunResult } from '../pipeline/judge.mjs';
import {
  DEFAULT_PAIRING_TTL_MS,
  generatePairingCode,
  generateSessionToken,
  hashSecret,
  normalizePairingCode,
} from '../server/auth.mjs';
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
} from './credentials.mjs';
import { openDatabase, withImmediateTransaction } from './schema.mjs';
import { readEvidenceFile, sha256, writeEvidenceFile } from './vault.mjs';

const SHARED_EMAIL_PREFIXES = new Set([
  'ir', 'info', 'team', 'support', 'sales', 'hello', 'contact', 'admin', 'hr', 'legal', 'finance',
]);
const BOT_EMAIL_PREFIXES = new Set([
  'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'mailer-daemon', 'notifications', 'bot',
]);

function orderedPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

export function normalizeNativeId(channel, nativeId) {
  const raw = String(nativeId || '').trim();
  if (channel !== 'email') return raw;
  return normalizeEmail(raw) || raw.toLowerCase();
}

export function classifyInitialKind({ channel, nativeId, senderType, kind }) {
  if (kind && ['person', 'shared', 'bot', 'unknown'].includes(kind)) return kind;
  if (senderType === 'app' || senderType === 'bot') return 'bot'; // R6
  if (channel === 'email') {
    const local = normalizeNativeId('email', nativeId).split('@')[0];
    if (BOT_EMAIL_PREFIXES.has(local)) return 'bot'; // R6
    if (SHARED_EMAIL_PREFIXES.has(local)) return 'shared'; // R5
  }
  return 'person';
}

export function createStore({
  dbPath,
  vaultDir,
  masterKey = null,
  keyFilePath = null,
  keyVersion = DEFAULT_KEY_VERSION,
} = {}) {
  const db = openDatabase(dbPath);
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

  function nowIso(nowMs = Date.now()) {
    return new Date(nowMs).toISOString();
  }

  function resolvePersonId(personId) {
    let current = personId;
    const visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      const row = db.prepare('SELECT id, merged_into FROM person WHERE id = ?').get(current);
      if (!row) return null;
      if (!row.merged_into) return row.id;
      current = row.merged_into;
    }
    return current;
  }

  function getActivePersonForIdentity(identityId) {
    const link = db.prepare(
      `SELECT person_id, status, version FROM identity_link
       WHERE identity_id = ? AND status IN ('auto', 'confirmed')`,
    ).get(identityId);
    if (!link) return null;
    return { ...link, person_id: resolvePersonId(link.person_id) };
  }

  function hasCannotConstraintBetweenSets(idsA, idsB) {
    const stmt = db.prepare(
      `SELECT 1 FROM link_constraint WHERE identity_a = ? AND identity_b = ? AND type = 'cannot'`,
    );
    for (const a of idsA) {
      for (const b of idsB) {
        if (a === b) continue;
        const [x, y] = orderedPair(a, b);
        if (stmt.get(x, y)) return { conflict: true, pair: [x, y] };
      }
    }
    return { conflict: false };
  }

  function ensureIdentityTx({
    channel,
    tenantKey = '',
    nativeId,
    displayName = '',
    senderType = 'user',
    kind,
    occurredAt,
    attrs = [],
    incrementCount = true,
  }) {
    const normNative = normalizeNativeId(channel, nativeId);
    const existing = db.prepare(
      `SELECT * FROM identity WHERE channel = ? AND tenant_key = ? AND native_id = ?`,
    ).get(channel, tenantKey, normNative);

    let identityId;
    let resolvedKind;
    if (existing) {
      identityId = existing.id;
      resolvedKind = existing.kind;
      db.prepare(
        `UPDATE identity
         SET display_name = COALESCE(NULLIF(?, ''), display_name),
             last_seen_at = CASE WHEN last_seen_at IS NULL OR ? > last_seen_at THEN ? ELSE last_seen_at END,
             message_count = message_count + ?
         WHERE id = ?`,
      ).run(displayName, occurredAt, occurredAt, incrementCount ? 1 : 0, identityId);
    } else {
      identityId = `id_${randomUUID().slice(0, 12)}`;
      resolvedKind = classifyInitialKind({ channel, nativeId: normNative, senderType, kind });
      db.prepare(
        `INSERT INTO identity (id, channel, tenant_key, native_id, kind, display_name, first_seen_at, last_seen_at, message_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(identityId, channel, tenantKey, normNative, resolvedKind, displayName || normNative, occurredAt, occurredAt);
    }

    for (const attr of attrs) {
      const normVal = String(attr.normValue ?? attr.rawValue ?? '').trim().toLowerCase();
      if (!normVal) continue;
      db.prepare(
        `INSERT OR IGNORE INTO identity_attr
         (id, identity_id, type, norm_value, raw_value, authority, source, evidence_version, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `attr_${randomUUID().slice(0, 12)}`,
        identityId,
        attr.type,
        normVal,
        String(attr.rawValue ?? normVal),
        attr.authority || 'observed',
        attr.source || channel,
        attr.evidenceVersion ?? 1,
        occurredAt,
      );
    }

    // Bots and shared mailboxes do not get linked to a person (R5/R6)
    if (resolvedKind === 'bot' || resolvedKind === 'shared') {
      return { identityId, personId: null, kind: resolvedKind };
    }

    const active = getActivePersonForIdentity(identityId);
    if (active) {
      return { identityId, personId: active.person_id, kind: resolvedKind };
    }

    // Authoritative Rule R1/R2: auto-link only via authoritative union_id/user_id or directory email
    let autoMatchedPersonId = null;
    let autoMethod = null;
    for (const attr of attrs) {
      if (attr.authority !== 'authoritative') continue;
      const normVal = String(attr.normValue ?? attr.rawValue ?? '').trim().toLowerCase();
      if (attr.type === 'union_id' || attr.type === 'user_id') {
        const peer = db.prepare(
          `SELECT il.person_id, i.id AS peer_identity_id
           FROM identity_attr ia
           JOIN identity i ON i.id = ia.identity_id
           JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
           WHERE ia.type = ? AND ia.norm_value = ? AND ia.authority = 'authoritative'
             AND i.tenant_key = ? AND i.id != ?
           LIMIT 1`,
        ).get(attr.type, normVal, tenantKey, identityId);
        if (peer) {
          const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
          if (!check.conflict) {
            autoMatchedPersonId = resolvePersonId(peer.person_id);
            autoMethod = 'R1';
            break;
          }
        }
      }
      if (attr.type === 'email') {
        const peer = db.prepare(
          `SELECT il.person_id, i.id AS peer_identity_id
           FROM identity i
           JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
           WHERE i.channel = 'email' AND i.native_id = ? AND i.id != ?
           LIMIT 1`,
        ).get(normalizeNativeId('email', normVal), identityId);
        if (peer) {
          const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
          if (!check.conflict) {
            autoMatchedPersonId = resolvePersonId(peer.person_id);
            autoMethod = 'R2';
            break;
          }
        }
      }
    }

    // Symmetric R2: if email identity arrives after directory-verified Feishu/WeCom identity
    if (!autoMatchedPersonId && channel === 'email') {
      const peer = db.prepare(
        `SELECT il.person_id, i.id AS peer_identity_id
         FROM identity_attr ia
         JOIN identity i ON i.id = ia.identity_id
         JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
         WHERE ia.type = 'email' AND ia.norm_value = ? AND ia.authority = 'authoritative'
           AND i.id != ?
         LIMIT 1`,
      ).get(normNative, identityId);
      if (peer) {
        const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
        if (!check.conflict) {
          autoMatchedPersonId = resolvePersonId(peer.person_id);
          autoMethod = 'R2';
        }
      }
    }

    if (autoMatchedPersonId) {
      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
         VALUES (?, ?, 'auto', ?, 1.0, ?, 'system', ?, 1)`,
      ).run(identityId, autoMatchedPersonId, autoMethod, JSON.stringify({ rule: autoMethod }), occurredAt);
      return { identityId, personId: autoMatchedPersonId, kind: resolvedKind };
    }

    // Create a standalone person for this unlinked identity
    const personId = `per_${randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO person (id, display_name, is_self, priority, created_at)
       VALUES (?, ?, 0, 'normal', ?)`,
    ).run(personId, displayName || normNative, occurredAt);

    db.prepare(
      `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
       VALUES (?, ?, 'auto', 'init', 1.0, '{}', 'system', ?, 1)`,
    ).run(identityId, personId, occurredAt);

    return { identityId, personId, kind: resolvedKind };
  }

  function enqueueJobTx({ type, dedupeKey, payload, nowMs = Date.now() }) {
    const existing = db.prepare('SELECT id, status FROM job_queue WHERE dedupe_key = ?').get(dedupeKey);
    if (existing) {
      return { id: existing.id, created: false, status: existing.status };
    }
    const id = `job_${randomUUID().slice(0, 12)}`;
    db.prepare(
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
    const persistedFiles = [];
    for (const src of sources) {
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
      persistedFiles.push({ src, file });
    }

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

      for (const { src, file } of persistedFiles) {
        let existingSv = null;
        let resolvedVersion = src.version ?? 1;

        if (src.version != null) {
          existingSv = db.prepare(
            `SELECT id, version, content_hash, retracted FROM source_version
             WHERE connection_id = ? AND native_id = ? AND version = ?`,
          ).get(connection.id, src.nativeId, resolvedVersion);
        } else {
          const latestSv = db.prepare(
            `SELECT id, version, content_hash, file_path, retracted FROM source_version
             WHERE connection_id = ? AND native_id = ?
             ORDER BY version DESC LIMIT 1`,
          ).get(connection.id, src.nativeId);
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
          db.prepare(
            `INSERT INTO source_version
             (id, connection_id, channel, native_id, version, content_hash, file_path, sender_identity_id, project_id, occurred_at, allowed_scope, retracted, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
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

  function claimNextJob({ workerId, leaseMs = 30_000, nowMs = Date.now() }) {
    return withImmediateTransaction(db, () => {
      const candidate = db.prepare(
        `SELECT * FROM job_queue
         WHERE (status = 'pending' AND available_at <= ?)
            OR (status = 'leased' AND lease_expires_at <= ?)
         ORDER BY created_at ASC
         LIMIT 1`,
      ).get(nowMs, nowMs);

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
           AND ((status = 'pending' AND available_at <= ?) OR (status = 'leased' AND lease_expires_at <= ?))`,
      ).run(leaseToken, workerId, expiresAt, nowMs, candidate.id, nowMs, nowMs);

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
        nowMs + retryDelayMs,
        nowMs,
        jobId,
        leaseToken,
      );
      return { ok: res.changes === 1, terminal };
    });
  }

  // ── Identity P0 Service ───────────────────────────────────────────────────
  function getPerson(personId) {
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;
    const person = db.prepare('SELECT * FROM person WHERE id = ?').get(resolvedId);
    const identities = db.prepare(
      `SELECT i.*, il.status AS link_status, il.method AS link_method, il.score AS link_score, il.version AS link_version
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
       ORDER BY i.channel, i.native_id`,
    ).all(resolvedId);

    const attrs = identities.length
      ? db.prepare(
          `SELECT * FROM identity_attr WHERE identity_id IN (${identities.map(() => '?').join(',')})`,
        ).all(...identities.map((i) => i.id))
      : [];

    return {
      ...person,
      redirectedFrom: resolvedId !== personId ? personId : null,
      identities,
      attrs,
    };
  }

  function suggestIdentityLink({ identityId, personId, method = 'score', score = 0.8, evidence = {} }) {
    return withImmediateTransaction(db, () => {
      const resolvedPersonId = resolvePersonId(personId);
      if (!resolvedPersonId) throw new Error('person_not_found');

      const ident = db.prepare(`SELECT id, kind FROM identity WHERE id = ?`).get(identityId);
      if (!ident) throw new Error('identity_not_found');
      if (ident.kind === 'bot' || ident.kind === 'shared') {
        return { created: false, blockedByKind: true, kind: ident.kind };
      }

      const activeForIdent = getActivePersonForIdentity(identityId);
      if (activeForIdent && activeForIdent.person_id === resolvedPersonId) {
        return { created: false, alreadyLinked: true, status: activeForIdent.status };
      }

      const personIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(resolvedPersonId).map((r) => r.identity_id);

      const check = hasCannotConstraintBetweenSets([identityId], personIdentities);
      if (check.conflict) {
        return { created: false, blockedByConstraint: true };
      }

      const existing = db.prepare(
        `SELECT status FROM identity_link WHERE identity_id = ? AND person_id = ?`,
      ).get(identityId, resolvedPersonId);
      if (existing) {
        if (existing.status === 'suggested') {
          db.prepare(
            `UPDATE identity_link SET method = ?, score = ?, evidence = ?
             WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`,
          ).run(method, score, JSON.stringify(evidence), identityId, resolvedPersonId);
          return { created: false, updated: true, identityId, personId: resolvedPersonId, status: 'suggested' };
        }
        return { created: false, status: existing.status };
      }

      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, version)
         VALUES (?, ?, 'suggested', ?, ?, ?, 1)`,
      ).run(identityId, resolvedPersonId, method, score, JSON.stringify(evidence));
      return { created: true, identityId, personId: resolvedPersonId, status: 'suggested' };
    });
  }

  function listIdentitySuggestions({ limit = null, weeklyCap = null } = {}) {
    const rows = db.prepare(
      `SELECT il.identity_id, il.person_id, il.status, il.method, il.score, il.evidence,
              i.channel, i.native_id, i.display_name AS identity_name, i.message_count AS identity_message_count,
              p.display_name AS person_name, p.priority, p.is_self,
              cand_link.person_id AS candidate_person_id,
              cand_p.priority AS candidate_priority,
              cand_p.is_self AS candidate_is_self,
              (
                SELECT COUNT(*) FROM work_item wi
                WHERE wi.status IN ('published', 'pending_verification')
                  AND wi.person_id IN (il.person_id, COALESCE(cand_link.person_id, ''))
              ) AS open_work_item_count,
              (
                SELECT COALESCE(SUM(i2.message_count), 0)
                FROM identity_link il2
                JOIN identity i2 ON i2.id = il2.identity_id
                WHERE il2.person_id = il.person_id AND il2.status IN ('auto', 'confirmed')
              ) AS target_message_count
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       JOIN person p ON p.id = il.person_id
       LEFT JOIN identity_link cand_link ON cand_link.identity_id = il.identity_id AND cand_link.status IN ('auto', 'confirmed')
       LEFT JOIN person cand_p ON cand_p.id = cand_link.person_id
       WHERE il.status = 'suggested'
         AND p.merged_into IS NULL
         AND i.kind NOT IN ('bot', 'shared')`,
    ).all().map((row) => {
      const evidence = safeParseJson(row.evidence) || {};
      const rules = Array.isArray(evidence.rules) ? evidence.rules : [];
      const isPriority =
        row.priority === 'high' ||
        row.candidate_priority === 'high' ||
        Boolean(row.is_self) ||
        Boolean(row.candidate_is_self);
      const totalMessages = (row.identity_message_count || 0) + (row.target_message_count || 0);
      return {
        identity_id: row.identity_id,
        person_id: row.person_id,
        candidate_person_id: row.candidate_person_id || evidence.candidatePersonId || null,
        status: row.status,
        method: row.method,
        score: row.score,
        channel: row.channel,
        native_id: row.native_id,
        identity_name: row.identity_name,
        person_name: row.person_name,
        priority: row.priority,
        is_self: Boolean(row.is_self),
        openWorkItemCount: row.open_work_item_count || 0,
        messageCount: totalMessages,
        breakdown: Array.isArray(evidence.breakdown) ? evidence.breakdown : [],
        recallReasons: Array.isArray(evidence.recallReasons) ? evidence.recallReasons : [],
        rules,
        evidence,
        _sortPriority: isPriority ? 1 : 0,
        _sortOpenWi: (row.open_work_item_count || 0) > 0 ? 1 : 0,
        _sortRuleBoost: rules.includes('R7') ? 2 : rules.includes('R8') ? 1 : 0,
        _sortMessages: totalMessages,
      };
    });

    rows.sort((a, b) => {
      if (b._sortPriority !== a._sortPriority) return b._sortPriority - a._sortPriority;
      if (b._sortOpenWi !== a._sortOpenWi) return b._sortOpenWi - a._sortOpenWi;
      if (b._sortRuleBoost !== a._sortRuleBoost) return b._sortRuleBoost - a._sortRuleBoost;
      if (b._sortMessages !== a._sortMessages) return b._sortMessages - a._sortMessages;
      return (b.score || 0) - (a.score || 0);
    });

    const cleaned = rows.map(({ _sortPriority, _sortOpenWi, _sortRuleBoost, _sortMessages, ...rest }) => rest);
    const effectiveLimit = limit ?? weeklyCap;
    if (effectiveLimit != null && effectiveLimit !== Infinity) {
      return cleaned.slice(0, Math.max(0, Number(effectiveLimit)));
    }
    return cleaned;
  }

  function mergePeople({ targetPersonId, sourcePersonId, decidedBy = 'user', reason = '', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      const targetId = resolvePersonId(targetPersonId);
      const sourceId = resolvePersonId(sourcePersonId);
      if (!targetId || !sourceId) throw new Error('person_not_found');
      if (targetId === sourceId) return { ok: true, targetPersonId: targetId, merged: false };

      const targetIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(targetId).map((r) => r.identity_id);
      const sourceIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(sourceId).map((r) => r.identity_id);

      const check = hasCannotConstraintBetweenSets(targetIdentities, sourceIdentities);
      if (check.conflict) {
        return { ok: false, error: 'identity_conflict', conflictPair: check.pair };
      }

      // Move active links from sourceId to targetId
      for (const identId of sourceIdentities) {
        db.prepare(`DELETE FROM identity_link WHERE identity_id = ? AND person_id = ?`).run(identId, sourceId);
        db.prepare(
          `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
           VALUES (?, ?, 'confirmed', 'user', 1.0, ?, ?, ?, 1)
           ON CONFLICT(identity_id, person_id) DO UPDATE SET
             status = 'confirmed',
             method = 'user',
             decided_by = excluded.decided_by,
             decided_at = excluded.decided_at,
             version = identity_link.version + 1`,
        ).run(identId, targetId, JSON.stringify({ mergedFrom: sourceId, reason }), decidedBy, timestamp);
      }

      // Remove any dangling suggested links pointing to sourceId or between merged identities
      db.prepare(`DELETE FROM identity_link WHERE person_id = ? AND status = 'suggested'`).run(sourceId);
      for (const identId of targetIdentities) {
        db.prepare(`DELETE FROM identity_link WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`)
          .run(identId, targetId);
      }

      // Path compression: redirect sourceId and any person previously merged into sourceId directly to targetId
      db.prepare(`UPDATE person SET merged_into = ? WHERE id = ? OR merged_into = ?`).run(targetId, sourceId, sourceId);

      // Re-point open work items & mark stale so downstream re-summarizes across combined channels
      db.prepare(`UPDATE work_item SET person_id = ?, status = 'stale', updated_at = ? WHERE person_id = ?`)
        .run(targetId, timestamp, sourceId);

      const eventPayload = { targetPersonId: targetId, sourcePersonId: sourceId, movedIdentities: sourceIdentities, reason };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'merge', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);

      return { ok: true, merged: true, ...eventPayload };
    });
  }

  function splitIdentityFromPerson({ personId, identityId, decidedBy = 'user', reason = '', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      const resolvedPersonId = resolvePersonId(personId);
      if (!resolvedPersonId) throw new Error('person_not_found');

      const activeLink = db.prepare(
        `SELECT * FROM identity_link WHERE identity_id = ? AND person_id = ? AND status IN ('auto', 'confirmed')`,
      ).get(identityId, resolvedPersonId);
      if (!activeLink) throw new Error('identity_link_not_active');

      const remainingIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed') AND identity_id != ?`,
      ).all(resolvedPersonId, identityId).map((r) => r.identity_id);

      const ident = db.prepare('SELECT * FROM identity WHERE id = ?').get(identityId);

      // Mark old link rejected
      db.prepare(
        `UPDATE identity_link
         SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
         WHERE identity_id = ? AND person_id = ?`,
      ).run(decidedBy, timestamp, identityId, resolvedPersonId);

      // Add permanent 'cannot' constraints against remaining identities of the old person
      for (const otherId of remainingIdentities) {
        const [a, b] = orderedPair(identityId, otherId);
        db.prepare(
          `INSERT OR IGNORE INTO link_constraint (identity_a, identity_b, type, source, reason, created_at)
           VALUES (?, ?, 'cannot', ?, ?, ?)`,
        ).run(a, b, decidedBy, reason || 'user_split', timestamp);
      }

      // Create new person for split identity
      const newPersonId = `per_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO person (id, display_name, is_self, priority, created_at)
         VALUES (?, ?, 0, 'normal', ?)`,
      ).run(newPersonId, ident.display_name || ident.native_id, timestamp);

      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
         VALUES (?, ?, 'confirmed', 'user', 1.0, ?, ?, ?, 1)`,
      ).run(identityId, newPersonId, JSON.stringify({ splitFrom: resolvedPersonId, reason }), decidedBy, timestamp);

      // Invalidate dependent work_items (acceptance case #2 in 跨渠道身份识别方案 §8)
      const staleRes = db.prepare(
        `UPDATE work_item SET status = 'stale', updated_at = ?
         WHERE person_id = ? AND status IN ('published', 'pending_verification')`,
      ).run(timestamp, resolvedPersonId);

      const eventPayload = {
        originalPersonId: resolvedPersonId,
        newPersonId,
        identityId,
        invalidatedWorkItems: staleRes.changes,
        cannotConstraintsAdded: remainingIdentities.length,
      };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'split', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);

      return { ok: true, ...eventPayload };
    });
  }

  function decideIdentitySuggestion({ identityId, personId = null, decision, decidedBy = 'user', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    if (decision === 'skip') return { ok: true, decision: 'skip' };
    if (!['same', 'different'].includes(decision)) {
      throw new Error('invalid_decision');
    }

    if (idempotencyKey) {
      const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
      if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
    }

    let resolvedTargetPersonId = personId ? resolvePersonId(personId) : null;
    if (!resolvedTargetPersonId) {
      const suggestionsForIdent = db.prepare(
        `SELECT il.person_id FROM identity_link il
         JOIN person p ON p.id = il.person_id
         WHERE il.identity_id = ? AND il.status = 'suggested' AND p.merged_into IS NULL`,
      ).all(identityId);
      if (suggestionsForIdent.length === 1) {
        resolvedTargetPersonId = resolvePersonId(suggestionsForIdent[0].person_id);
      } else {
        throw new Error('person_not_found');
      }
    }

    if (decision === 'same') {
      const current = getActivePersonForIdentity(identityId);
      if (current && current.person_id !== resolvedTargetPersonId) {
        return mergePeople({
          targetPersonId: resolvedTargetPersonId,
          sourcePersonId: current.person_id,
          decidedBy,
          reason: 'suggestion_confirmed',
          idempotencyKey,
          nowMs,
        });
      }
      return withImmediateTransaction(db, () => {
        if (idempotencyKey) {
          const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
          if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
        }
        db.prepare(
          `UPDATE identity_link SET status = 'confirmed', decided_by = ?, decided_at = ?, version = version + 1
           WHERE identity_id = ? AND person_id = ?`,
        ).run(decidedBy, timestamp, identityId, resolvedTargetPersonId);
        const eventPayload = { decision: 'same', personId: resolvedTargetPersonId, identityId };
        db.prepare(
          `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
           VALUES (?, 'confirm', ?, ?, ?, ?)`,
        ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);
        return { ok: true, ...eventPayload };
      });
    }

    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      db.prepare(
        `UPDATE identity_link SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
         WHERE identity_id = ? AND person_id = ?`,
      ).run(decidedBy, timestamp, identityId, resolvedTargetPersonId);

      const peerIds = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(resolvedTargetPersonId).map((r) => r.identity_id);

      const candidateActive = getActivePersonForIdentity(identityId);
      const candidateSet = candidateActive
        ? db.prepare(
            `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
          ).all(candidateActive.person_id).map((r) => r.identity_id)
        : [identityId];

      for (const cid of candidateSet) {
        for (const peerId of peerIds) {
          if (cid === peerId) continue;
          const [a, b] = orderedPair(cid, peerId);
          db.prepare(
            `INSERT OR IGNORE INTO link_constraint (identity_a, identity_b, type, source, reason, created_at)
             VALUES (?, ?, 'cannot', ?, 'suggestion_rejected', ?)`,
          ).run(a, b, decidedBy, timestamp);
        }
      }

      const eventPayload = { decision: 'different', identityId, personId: resolvedTargetPersonId };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'reject', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);
      return { ok: true, ...eventPayload };
    });
  }

  function setPersonSelf(arg1, arg2) {
    const opts =
      typeof arg1 === 'string'
        ? { personId: arg1, isSelf: arg2 !== undefined ? Boolean(arg2) : true }
        : { ...(arg1 || {}) };
    const { personId, isSelf = true, decidedBy = 'user', nowMs = Date.now() } = opts;
    if (!personId) throw new Error('person_not_found');

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const flag = isSelf ? 1 : 0;
      db.prepare(`UPDATE person SET is_self = ? WHERE id = ?`).run(flag, resolvedId);
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, 'confirm', ?, ?, ?)`,
      ).run(
        `iev_${randomUUID().slice(0, 12)}`,
        decidedBy,
        JSON.stringify({ action: 'set_self', personId: resolvedId, isSelf: Boolean(flag) }),
        timestamp,
      );
      return {
        ok: true,
        personId: resolvedId,
        isSelf: Boolean(flag),
        person: getPerson(resolvedId),
      };
    });
  }

  function listPeople({ limit = 100, includeMerged = false } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const peopleRows = includeMerged
      ? db.prepare(`SELECT * FROM person ORDER BY is_self DESC, created_at ASC`).all()
      : db.prepare(`SELECT * FROM person WHERE merged_into IS NULL ORDER BY is_self DESC, created_at ASC`).all();

    const mapped = peopleRows.map((p) => {
      const targetId = p.merged_into ? resolvePersonId(p.id) : p.id;
      const identities = db.prepare(
        `SELECT i.*, il.status AS link_status, il.method AS link_method, il.version AS link_version
         FROM identity_link il
         JOIN identity i ON i.id = il.identity_id
         WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
         ORDER BY i.channel, i.native_id`,
      ).all(targetId);

      const identIds = identities.map((i) => i.id);
      const sourceMsgStats = identIds.length
        ? db.prepare(
            `SELECT COUNT(*) AS active_count, MAX(occurred_at) AS last_at
             FROM source_version
             WHERE sender_identity_id IN (${identIds.map(() => '?').join(',')}) AND retracted = 0`,
          ).get(...identIds)
        : { active_count: 0, last_at: null };

      const projects = identIds.length
        ? db.prepare(
            `SELECT DISTINCT pr.id, pr.name
             FROM source_version sv
             JOIN project pr ON pr.id = sv.project_id
             WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')}) AND sv.retracted = 0`,
          ).all(...identIds)
        : [];

      const wiProjects = db.prepare(
        `SELECT DISTINCT pr.id, pr.name
         FROM work_item wi
         JOIN project pr ON pr.id = wi.project_id
         WHERE wi.person_id = ?`,
      ).all(p.id);
      const projectMap = new Map([...projects, ...wiProjects].map((pr) => [pr.id, pr]));

      const workItems = db.prepare(
        `SELECT id, publish_key, project_id, status, title, updated_at
         FROM work_item
         WHERE person_id = ?
         ORDER BY updated_at DESC`,
      ).all(p.id);

      const openWorkItemCount = workItems.filter(
        (w) => w.status === 'published' || w.status === 'pending_verification',
      ).length;
      const pendingSuggestionsCount = db.prepare(
        `SELECT COUNT(*) AS c FROM identity_link WHERE person_id = ? AND status = 'suggested'`,
      ).get(p.id).c;

      const identMsgSum = identities.reduce((sum, i) => sum + (i.message_count || 0), 0);
      const messageCount = Math.max(sourceMsgStats?.active_count || 0, identMsgSum);
      const latestWorkItem = workItems[0] || null;

      return {
        ...p,
        isSelf: Boolean(p.is_self),
        identityCount: identities.length,
        messageCount,
        channels: [...new Set(identities.map((i) => i.channel))],
        lastSeenAt: sourceMsgStats?.last_at || identities.map((i) => i.last_seen_at).filter(Boolean).sort().pop() || null,
        projects: [...projectMap.values()],
        workItemCount: workItems.length,
        openWorkItemCount,
        latestWorkItem,
        recentWorkItems: workItems.slice(0, 5),
        pendingSuggestionsCount,
        identities,
      };
    });

    mapped.sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      const prioRank = { high: 0, normal: 1, low: 2 };
      const pa = prioRank[a.priority] ?? 1;
      const pb = prioRank[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount;
      return String(a.created_at || '').localeCompare(String(b.created_at || ''));
    });

    return mapped.slice(0, safeLimit);
  }

  function setIdentityKind({ identityId, kind, decidedBy = 'user', nowMs = Date.now() }) {
    if (!['person', 'shared', 'bot'].includes(kind)) throw new Error('invalid_kind');
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const ident = db.prepare('SELECT id, kind FROM identity WHERE id = ?').get(identityId);
      if (!ident) throw new Error('identity_not_found');
      db.prepare('UPDATE identity SET kind = ? WHERE id = ?').run(kind, identityId);

      if (kind === 'shared' || kind === 'bot') {
        db.prepare(
          `UPDATE identity_link SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
           WHERE identity_id = ? AND status IN ('auto', 'confirmed', 'suggested')`,
        ).run(decidedBy, timestamp, identityId);
      }

      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, 'kind_change', ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify({ identityId, from: ident.kind, to: kind }), timestamp);

      return { ok: true, identityId, kind };
    });
  }

  // ── Work Items, Provenance & Idempotent Decisions ─────────────────────────
  function upsertWorkItemTx({
    publishKey,
    personId,
    projectId = null,
    status,
    title,
    summary,
    candidate,
    review = null,
    identityLinkVersion = 1,
    citations = [],
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    const resolvedPersonId = personId ? resolvePersonId(personId) : null;
    const existing = db.prepare('SELECT id FROM work_item WHERE publish_key = ?').get(publishKey);
    const id = existing ? existing.id : `wi_${randomUUID().slice(0, 12)}`;

    if (existing) {
      db.prepare(
        `UPDATE work_item
         SET person_id = ?, project_id = ?, status = ?, title = ?, summary = ?,
             candidate_json = ?, review_json = ?, identity_link_version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        resolvedPersonId,
        projectId,
        status,
        title,
        summary,
        JSON.stringify(candidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        id,
      );
      db.prepare('DELETE FROM evidence WHERE work_item_id = ?').run(id);
    } else {
      db.prepare(
        `INSERT INTO work_item
         (id, publish_key, person_id, project_id, status, title, summary, candidate_json, review_json, identity_link_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        publishKey,
        resolvedPersonId,
        projectId,
        status,
        title,
        summary,
        JSON.stringify(candidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        timestamp,
      );
    }

    for (const cite of citations) {
      db.prepare(
        `INSERT INTO evidence (id, work_item_id, source_version_id, quote, anchor_json)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        `ev_${randomUUID().slice(0, 12)}`,
        id,
        cite.sourceVersionId || cite.sourceId,
        cite.quote,
        JSON.stringify(cite.anchor || {}),
      );
    }

    return { id, publishKey, created: !existing, status };
  }

  function upsertWorkItem(params) {
    return withImmediateTransaction(db, () => upsertWorkItemTx(params));
  }

  const PUBLIC_EMAIL_DOMAINS_FOR_ORG = new Set([
    'gmail.com', 'googlemail.com', 'qq.com', 'foxmail.com', '163.com', '126.com',
    'yeah.net', 'sina.com', 'sohu.com', 'aliyun.com', 'outlook.com', 'hotmail.com',
    'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'yahoo.com',
    'proton.me', 'protonmail.com',
  ]);

  function resolvePersonCompany(personId, projectOrgId = null) {
    if (projectOrgId) {
      const org = db.prepare(`SELECT id, name FROM organization WHERE id = ?`).get(projectOrgId);
      if (org?.name) return { id: org.id, name: org.name };
    }
    if (!personId) return null;
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;

    const aff = db.prepare(
      `SELECT o.id, o.name
       FROM affiliation a
       JOIN organization o ON o.id = a.organization_id
       WHERE a.person_id = ?
       ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
       LIMIT 1`,
    ).get(resolvedId);
    if (aff?.name) return { id: aff.id, name: aff.name };

    const attr = db.prepare(
      `SELECT ia.raw_value
       FROM identity_link il
       JOIN identity_attr ia ON ia.identity_id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
         AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
       ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END, ia.observed_at DESC
       LIMIT 1`,
    ).get(resolvedId);
    if (attr?.raw_value) return { id: `company:${attr.raw_value.trim().toLowerCase()}`, name: attr.raw_value.trim() };

    const emailIdent = db.prepare(
      `SELECT i.native_id
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed') AND i.channel = 'email'
       LIMIT 1`,
    ).get(resolvedId);
    if (emailIdent?.native_id?.includes('@')) {
      const domain = emailIdent.native_id.split('@')[1].toLowerCase();
      if (domain && !PUBLIC_EMAIL_DOMAINS_FOR_ORG.has(domain)) {
        return { id: `domain:${domain}`, name: domain };
      }
    }
    return null;
  }

  function enrichBriefRow(row) {
    const candidate = safeParseJson(row.candidate_json) || {};
    const review = row.review_json ? safeParseJson(row.review_json) : null;
    const company = row.company_id ? { id: row.company_id, name: row.company_name } : null;
    const channels = row.channels_json ? (safeParseJson(row.channels_json) || []) : [];
    const {
      latest_event_id,
      latest_event_title,
      channels_json,
      draft_id,
      draft_updated_at,
      ...workItem
    } = row;

    return {
      ...workItem,
      company_id: company?.id || null,
      company_name: company?.name || null,
      companyName: company?.name || null,
      event_id: row.latest_event_id || row.opportunity_id || row.id,
      event_title: row.latest_event_title || row.title,
      channels,
      hasDraft: Boolean(row.draft_id),
      draftUpdatedAt: row.draft_updated_at || null,
      candidate,
      review,
    };
  }

  function listBriefItems() {
    const publicEmailDomains = [...PUBLIC_EMAIL_DOMAINS_FOR_ORG];
    const placeholders = publicEmailDomains.map(() => '?').join(',');
    return db.prepare(
      `WITH RECURSIVE active_person(id, merged_into) AS (
         SELECT id, merged_into FROM person
         UNION ALL
         SELECT p.id, p.merged_into FROM person p
         JOIN active_person ap ON ap.merged_into = p.id
       ),
       resolved_person AS (
         SELECT DISTINCT person.id AS source_id, ap.id
         FROM person JOIN active_person ap ON ap.id = person.id
         WHERE ap.merged_into IS NULL
       ),
       resolved_email AS (
         SELECT rp.source_id AS person_id,
                (SELECT i.native_id
                 FROM identity_link il JOIN identity i ON i.id = il.identity_id
                 WHERE il.person_id = rp.id AND il.status IN ('auto', 'confirmed')
                   AND i.channel = 'email'
                 LIMIT 1) AS native_id
         FROM resolved_person rp
       ),
       person_company AS (
         SELECT rp.source_id AS person_id,
                COALESCE(
                  (SELECT o.id || char(31) || o.name
                   FROM affiliation a JOIN organization o ON o.id = a.organization_id
                   WHERE a.person_id = rp.id AND o.name <> ''
                   ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
                   LIMIT 1),
                  (SELECT 'company:' || lower(trim(ia.raw_value)) || char(31) || trim(ia.raw_value)
                   FROM identity_link il JOIN identity_attr ia ON ia.identity_id = il.identity_id
                   WHERE il.person_id = rp.id AND il.status IN ('auto', 'confirmed')
                     AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
                   ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END,
                            ia.observed_at DESC
                   LIMIT 1),
                  (SELECT 'domain:' || lower(substr(re.native_id, instr(re.native_id, '@') + 1)) ||
                          char(31) || lower(substr(re.native_id, instr(re.native_id, '@') + 1))
                   FROM resolved_email re
                   WHERE re.person_id = rp.id AND instr(re.native_id, '@') > 0
                     AND length(substr(re.native_id, instr(re.native_id, '@') + 1)) > 0
                     AND lower(substr(re.native_id, instr(re.native_id, '@') + 1)) NOT IN (${placeholders})
                   LIMIT 1)
                ) AS company
         FROM resolved_person rp
       ),
       latest_event AS (
         SELECT e.work_item_id, ev.id AS event_id, ev.title AS event_title,
                row_number() OVER (
                  PARTITION BY e.work_item_id ORDER BY ev.occurred_at DESC, ev.id ASC
                ) AS position
         FROM evidence e JOIN event ev ON ev.source_version_id = e.source_version_id
       ),
       item_channels AS (
         SELECT work_item_id, json_group_array(channel) AS channels_json
         FROM (
           SELECT DISTINCT e.work_item_id, sv.channel
           FROM evidence e
           JOIN source_version sv ON sv.id = e.source_version_id
         )
         GROUP BY work_item_id
       )
       SELECT wi.*, p.display_name AS person_name, pr.name AS project_name,
              pr.organization_id AS project_org_id,
              substr(pc.value, 1, instr(pc.value, char(31)) - 1) AS company_id,
              substr(pc.value, instr(pc.value, char(31)) + 1) AS company_name,
              le.event_id AS latest_event_id, le.event_title AS latest_event_title,
              ic.channels_json, wd.id AS draft_id, wd.updated_at AS draft_updated_at
       FROM work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       LEFT JOIN organization pr_org ON pr_org.id = pr.organization_id
       LEFT JOIN (
         SELECT wi_inner.id AS work_item_id,
                CASE WHEN pr_org_inner.name IS NOT NULL AND pr_org_inner.name <> ''
                     THEN pr_inner.organization_id || char(31) || pr_org_inner.name
                     ELSE pc_inner.company END AS value
         FROM work_item wi_inner
         LEFT JOIN project pr_inner ON pr_inner.id = wi_inner.project_id
         LEFT JOIN organization pr_org_inner ON pr_org_inner.id = pr_inner.organization_id
         LEFT JOIN person_company pc_inner ON pc_inner.person_id = wi_inner.person_id
       ) pc ON pc.work_item_id = wi.id
       LEFT JOIN latest_event le ON le.work_item_id = wi.id AND le.position = 1
       LEFT JOIN item_channels ic ON ic.work_item_id = wi.id
       LEFT JOIN work_item_draft wd ON wd.work_item_id = wi.id
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    ).all(...publicEmailDomains).map(enrichBriefRow);
  }

  function queryBrief({ groupBy = null, status = 'all', q = '', limit = null, cursor = null } = {}) {
    const normalizedGroupBy = groupBy ? String(groupBy).trim().toLowerCase() : null;
    if (normalizedGroupBy && !['person', 'project', 'event', 'company'].includes(normalizedGroupBy)) {
      throw new Error('invalid_group_by');
    }
    const normalizedStatus = status ? String(status).trim().toLowerCase() : 'all';
    if (!['pending', 'completed', 'published', 'pending_verification', 'stale', 'muted', 'all'].includes(normalizedStatus)) {
      throw new Error('invalid_status_filter');
    }
    const keyword = String(q || '').trim().toLowerCase();
    let page = null;
    if (cursor !== null && cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        if (typeof decoded.updatedAt !== 'string' || typeof decoded.id !== 'string') throw new Error('invalid');
        page = decoded;
      } catch {
        throw new Error('invalid_cursor');
      }
    }

    const allItems = listBriefItems();
    const queryFiltered = keyword
      ? allItems.filter((item) => {
          const haystack = [
            item.title,
            item.summary,
            item.person_name,
            item.project_name,
            item.company_name,
            item.candidate?.person,
            item.candidate?.project,
            item.candidate?.recommendation,
            item.candidate?.nextStep,
          ]
            .filter(Boolean)
            .join('\n')
            .toLowerCase();
          return haystack.includes(keyword);
        })
      : allItems;

    const counts = {
      total: queryFiltered.length,
      pending: 0,
      completed: 0,
      published: 0,
      pending_verification: 0,
      stale: 0,
      muted: 0,
    };
    for (const item of queryFiltered) {
      if (item.status === 'published') counts.published += 1;
      else if (item.status === 'pending_verification') counts.pending_verification += 1;
      else if (item.status === 'stale') counts.stale += 1;
      else if (item.status === 'completed') counts.completed += 1;
      else if (item.status === 'muted') counts.muted += 1;

      if (item.status === 'published' || item.status === 'pending_verification' || item.status === 'stale') {
        counts.pending += 1;
      }
    }

    const filteredItems = queryFiltered.filter((item) => {
      if (normalizedStatus === 'all') return true;
      if (normalizedStatus === 'pending') {
        return item.status === 'published' || item.status === 'pending_verification' || item.status === 'stale';
      }
      return item.status === normalizedStatus;
    });
    let items = filteredItems;
    let nextCursor = null;
    if (limit !== null && limit !== undefined) {
      const numericLimit = Number(limit);
      if (!Number.isInteger(numericLimit) || numericLimit < 1 || numericLimit > 500) {
        throw new Error('invalid_limit');
      }
      const safeLimit = numericLimit;
      if (page) {
        items = items.filter((item) => item.updated_at < page.updatedAt
          || (item.updated_at === page.updatedAt && item.id > page.id));
      }
      if (items.length > safeLimit) {
        const last = items[safeLimit - 1];
        nextCursor = Buffer.from(JSON.stringify({ updatedAt: last.updated_at, id: last.id }))
          .toString('base64url');
        items = items.slice(0, safeLimit);
      }
    }

    let groups = null;
    if (normalizedGroupBy) {
      const groupMap = new Map();
      for (const item of items) {
        let key;
        let label;
        if (normalizedGroupBy === 'person') {
          key = item.person_id || 'unassigned';
          label = item.person_name || item.candidate?.person || '未归属联系人';
        } else if (normalizedGroupBy === 'project') {
          key = item.project_id || 'unclassified';
          label = item.project_name || item.candidate?.project || '未分类项目';
        } else if (normalizedGroupBy === 'company') {
          key = item.company_id || 'unaffiliated';
          label = item.company_name || '未关联公司';
        } else {
          key = item.event_id || item.id;
          label = item.event_title || item.title;
        }
        if (!groupMap.has(key)) {
          groupMap.set(key, { key, label, groupBy: normalizedGroupBy, count: 0, items: [] });
        }
        const grp = groupMap.get(key);
        grp.items.push(item);
        grp.count += 1;
      }
      groups = [...groupMap.values()];
    }

    return {
      items,
      groups,
      counts,
      groupBy: normalizedGroupBy,
      status: normalizedStatus,
      q: String(q || '').trim(),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  function computeSourceVersionsKey(workItemId) {
    const rows = db.prepare(
      `SELECT sv.id, sv.version
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       WHERE e.work_item_id = ?
       ORDER BY sv.id ASC, sv.version ASC`,
    ).all(workItemId);
    return rows.map((r) => `${r.id}@v${r.version}`).join(',');
  }

  function isSourceRowRevokedOrRestricted(svRow) {
    if (!svRow) return true;
    return (
      svRow.connection_status === 'revoked' ||
      svRow.allowed_scope === 'revoked' ||
      svRow.allowed_scope === 'restricted' ||
      svRow.allowed_scope === 'confidential'
    );
  }

  function isSourceRowAuthorized(svRow) {
    return Boolean(svRow) && !isSourceRowRevokedOrRestricted(svRow) && !Boolean(svRow.retracted);
  }

  function evaluateDraftAuthorization(workItemId, metaRow) {
    const evidenceRows = db.prepare(
      `SELECT DISTINCT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       WHERE e.work_item_id = ?`,
    ).all(workItemId);

    const parsedMetaIds = metaRow ? safeParseJson(metaRow.used_source_ids_json) : null;
    const hasMeta = Boolean(metaRow && Array.isArray(parsedMetaIds));
    const usedSourceIds = hasMeta
      ? [...new Set(parsedMetaIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : null;

    let shouldRedact = false;
    let redactionReason = null;

    // (a) Any used source (or any item/judgment_run source for legacy drafts) is revoked/restricted/confidential
    if (hasMeta) {
      if (usedSourceIds.length > 0) {
        const svStmt = db.prepare(
          `SELECT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           WHERE sv.id = ?`,
        );
        for (const svId of usedSourceIds) {
          const svRow = svStmt.get(svId);
          if (!svRow || isSourceRowRevokedOrRestricted(svRow)) {
            shouldRedact = true;
            redactionReason = 'used_source_revoked_or_restricted';
            break;
          }
        }
      }
    } else {
      // Legacy draft without metadata: check all linked evidence + latest judgment_run inputs
      const legacyIds = new Set(evidenceRows.map((r) => r.id));
      const latestRun = db.prepare(
        `SELECT evidence_versions_json, allowed_source_ids_json
         FROM judgment_run
         WHERE work_item_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      ).get(workItemId);
      if (latestRun) {
        for (const ev of safeParseJson(latestRun.evidence_versions_json) || []) {
          if (ev?.id) legacyIds.add(String(ev.id));
        }
        for (const sid of safeParseJson(latestRun.allowed_source_ids_json) || []) {
          if (sid) legacyIds.add(String(sid));
        }
      }
      if (legacyIds.size > 0) {
        const svStmt = db.prepare(
          `SELECT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           WHERE sv.id = ?`,
        );
        for (const svId of legacyIds) {
          const svRow = svStmt.get(svId);
          if (!svRow || isSourceRowRevokedOrRestricted(svRow)) {
            shouldRedact = true;
            redactionReason = 'legacy_source_revoked_or_restricted';
            break;
          }
        }
      }
    }

    // (b) Zero authorized non-retracted sources remain on the work item
    if (!shouldRedact && evidenceRows.length > 0) {
      const remainingAuthorized = evidenceRows.filter(isSourceRowAuthorized).length;
      if (remainingAuthorized === 0) {
        shouldRedact = true;
        redactionReason = 'no_authorized_sources_remaining';
      }
    }

    return {
      shouldRedact,
      redactionReason,
      usedSourceIds: usedSourceIds ?? [],
      revision: metaRow ? Number(metaRow.revision) || 1 : 1,
    };
  }

  function mapDraftRow(row, currentSourceVersionsKey, { metaRow = null } = {}) {
    if (!row) return null;
    const authEval = evaluateDraftAuthorization(row.work_item_id, metaRow);
    const base = {
      id: row.id,
      workItemId: row.work_item_id,
      sourceVersionsKey: row.source_versions_key,
      currentSourceVersionsKey,
      sourceVersionsChanged: row.source_versions_key !== currentSourceVersionsKey,
      content: authEval.shouldRedact ? null : row.content,
      redacted: authEval.shouldRedact,
      ...(authEval.shouldRedact
        ? {
            redactionReason: authEval.redactionReason,
            notice: '该草稿引用的来源已撤权、受限或无可用授权依据，草稿正文已按保密边界隐藏。',
          }
        : {}),
      usedSourceIds: authEval.usedSourceIds,
      revision: authEval.revision,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    };
    return base;
  }

  function getWorkItemDraft(workItemId) {
    const wi = db.prepare('SELECT id FROM work_item WHERE id = ?').get(workItemId);
    if (!wi) return null;
    const currentSourceVersionsKey = computeSourceVersionsKey(workItemId);
    const row = db.prepare('SELECT * FROM work_item_draft WHERE work_item_id = ?').get(workItemId);
    const metaRow = row
      ? db.prepare('SELECT * FROM work_item_draft_meta WHERE work_item_id = ?').get(workItemId)
      : null;
    return {
      workItemId,
      exists: Boolean(row),
      currentSourceVersionsKey,
      draft: mapDraftRow(row, currentSourceVersionsKey, { metaRow }),
    };
  }

  function saveWorkItemDraft({
    workItemId,
    content,
    sourceVersionsKey = null,
    updatedBy = 'user',
    usedSourceIds = null,
    expectedUpdatedAt = undefined,
    expectedRevision = undefined,
    origin = 'user',
    nowMs = Date.now(),
  }) {
    if (typeof content !== 'string') {
      throw new Error('draft_content_required');
    }
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const wi = db.prepare('SELECT id FROM work_item WHERE id = ?').get(workItemId);
      if (!wi) throw new Error('work_item_not_found');

      const existing = db.prepare('SELECT * FROM work_item_draft WHERE work_item_id = ?').get(workItemId);
      const existingMeta = db.prepare('SELECT * FROM work_item_draft_meta WHERE work_item_id = ?').get(workItemId);

      if (expectedUpdatedAt !== undefined) {
        if (expectedUpdatedAt === null) {
          if (existing) throw new Error('draft_conflict');
        } else if (!existing || existing.updated_at !== String(expectedUpdatedAt)) {
          throw new Error('draft_conflict');
        }
      }

      if (expectedRevision !== undefined && expectedRevision !== null) {
        const currentRevision = existingMeta ? Number(existingMeta.revision) : (existing ? 1 : 0);
        if (!Number.isFinite(Number(expectedRevision)) || Number(expectedRevision) !== currentRevision) {
          throw new Error('draft_conflict');
        }
      }

      let resolvedUsedSourceIds;
      if (Array.isArray(usedSourceIds)) {
        resolvedUsedSourceIds = [...new Set(usedSourceIds.map((v) => String(v || '').trim()).filter(Boolean))];
        const svStmt = db.prepare(
          `SELECT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           WHERE sv.id = ?`,
        );
        for (const svId of resolvedUsedSourceIds) {
          const svRow = svStmt.get(svId);
          if (!isSourceRowAuthorized(svRow)) {
            throw new Error('source_authorization_revoked');
          }
        }
      } else {
        const evidenceRows = db.prepare(
          `SELECT DISTINCT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
           FROM evidence e
           JOIN source_version sv ON sv.id = e.source_version_id
           JOIN connection c ON c.id = sv.connection_id
           WHERE e.work_item_id = ?`,
        ).all(workItemId);
        resolvedUsedSourceIds = evidenceRows.filter(isSourceRowAuthorized).map((r) => r.id);
      }

      const currentSourceVersionsKey = computeSourceVersionsKey(workItemId);
      const resolvedKey = Array.isArray(sourceVersionsKey)
        ? sourceVersionsKey.join(',')
        : typeof sourceVersionsKey === 'string'
          ? sourceVersionsKey
          : currentSourceVersionsKey;

      const nextRevision = existingMeta ? Number(existingMeta.revision) + 1 : (existing ? 2 : 1);
      const id = `dft_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO work_item_draft (id, work_item_id, source_versions_key, content, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(work_item_id) DO UPDATE SET
           source_versions_key = excluded.source_versions_key,
           content = excluded.content,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      ).run(id, workItemId, resolvedKey, content, String(updatedBy || 'user'), timestamp);

      db.prepare(
        `INSERT INTO work_item_draft_meta (work_item_id, used_source_ids_json, revision, origin, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(work_item_id) DO UPDATE SET
           used_source_ids_json = excluded.used_source_ids_json,
           revision = excluded.revision,
           origin = excluded.origin,
           updated_at = excluded.updated_at`,
      ).run(workItemId, JSON.stringify(resolvedUsedSourceIds), nextRevision, String(origin || 'user'), timestamp);

      const row = db.prepare('SELECT * FROM work_item_draft WHERE work_item_id = ?').get(workItemId);
      const metaRow = db.prepare('SELECT * FROM work_item_draft_meta WHERE work_item_id = ?').get(workItemId);
      return {
        workItemId,
        currentSourceVersionsKey,
        draft: mapDraftRow(row, currentSourceVersionsKey, { metaRow }),
      };
    });
  }

  async function getPersonTimeline(personId) {
    const basePerson = getPerson(personId);
    if (!basePerson) return null;
    const resolvedId = basePerson.id;
    const identIds = basePerson.identities.map((i) => i.id);

    const sourceRows = identIds.length
      ? db.prepare(
          `SELECT sv.*, c.display_name AS connection_name, c.status AS connection_status,
                  pr.name AS project_name, pr.organization_id AS project_org_id,
                  smc.has_unparsed_attachments, smc.attachments_json
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           LEFT JOIN project pr ON pr.id = sv.project_id
           LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
           WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')})
             AND sv.retracted = 0`,
        ).all(...identIds)
      : [];

    const svIds = sourceRows.map((s) => s.id);
    const workItemLinksBySv = new Map();
    if (svIds.length > 0) {
      const evLinks = db.prepare(
        `SELECT DISTINCT e.source_version_id, wi.id, wi.title, wi.status, wi.updated_at
         FROM evidence e
         JOIN work_item wi ON wi.id = e.work_item_id
         WHERE e.source_version_id IN (${svIds.map(() => '?').join(',')})`,
      ).all(...svIds);
      for (const link of evLinks) {
        if (!workItemLinksBySv.has(link.source_version_id)) {
          workItemLinksBySv.set(link.source_version_id, []);
        }
        workItemLinksBySv.get(link.source_version_id).push({
          id: link.id,
          title: link.title,
          status: link.status,
          updatedAt: link.updated_at,
        });
      }
    }

    const sourceNotices = [];
    const seenNotices = new Set();
    const timeline = [];

    for (const row of sourceRows) {
      const isUnauthorized = row.connection_status === 'revoked' || row.allowed_scope === 'revoked';
      let availability = 'available';
      let availabilityNotice = null;
      let summary = null;
      let subject = null;
      let externalUrl = null;

      if (isUnauthorized) {
        availability = 'unauthorized';
        availabilityNotice = `来源「${row.connection_name || row.connection_id}」未授权或已被撤权，原文已隐藏。`;
        const noticeKey = `unauth:${row.connection_id}`;
        if (!seenNotices.has(noticeKey)) {
          seenNotices.add(noticeKey);
          sourceNotices.push({
            type: 'unauthorized',
            connectionId: row.connection_id,
            sourceName: row.connection_name || row.connection_id,
            message: availabilityNotice,
          });
        }
      } else {
        try {
          const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          const cleanText = String(raw?.text || '').replace(/\s+/g, ' ').trim();
          summary = cleanText.length > 160 ? `${cleanText.slice(0, 160)}...` : cleanText;
          subject = raw?.metadata?.subject || null;
          externalUrl = raw?.metadata?.externalUrl || raw?.metadata?.url || null;
          if (raw?.metadata?.linkExpired) {
            availabilityNotice = '外部原文链接已失效，仅保留本地归档原文。';
          }
        } catch {
          availability = 'missing';
          availabilityNotice = '原文文件缺失或完整性校验失败，暂无法查看原文。';
          const noticeKey = `missing:${row.id}`;
          if (!seenNotices.has(noticeKey)) {
            seenNotices.add(noticeKey);
            sourceNotices.push({
              type: 'missing_source',
              sourceVersionId: row.id,
              connectionId: row.connection_id,
              sourceName: row.connection_name || row.connection_id,
              message: availabilityNotice,
            });
          }
        }
      }

      const hasUnparsedAttachments = Boolean(row.has_unparsed_attachments);
      timeline.push({
        id: row.id,
        sourceVersionId: row.id,
        channel: row.channel,
        nativeId: row.native_id,
        version: row.version,
        occurredAt: row.occurred_at,
        createdAt: row.created_at,
        sourceName: row.connection_name || row.connection_id,
        connectionId: row.connection_id,
        connectionStatus: row.connection_status,
        projectId: row.project_id || null,
        projectName: row.project_name || null,
        authorized: !isUnauthorized,
        availability,
        availabilityNotice,
        canOpenOriginal: !isUnauthorized && availability === 'available',
        externalUrl: !isUnauthorized && availability === 'available' ? externalUrl : null,
        subject,
        summary,
        hasUnparsedAttachments,
        attachmentNotice: hasUnparsedAttachments ? '包含未解析附件，请在原渠道查看完整附件。' : null,
        relatedWorkItems: workItemLinksBySv.get(row.id) || [],
      });
    }

    // Strict reverse-chronological order with deterministic tie-breaker
    timeline.sort((a, b) => {
      const ta = Date.parse(a.occurredAt);
      const tb = Date.parse(b.occurredAt);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      const cmpOcc = String(b.occurredAt || '').localeCompare(String(a.occurredAt || ''));
      if (cmpOcc !== 0) return cmpOcc;
      const cmpCreated = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      if (cmpCreated !== 0) return cmpCreated;
      return String(a.id).localeCompare(String(b.id));
    });

    // Surface connection coverage gaps (partial / gap cursors or revoked connections)
    const connIds = [...new Set(sourceRows.map((r) => r.connection_id))];
    if (connIds.length > 0) {
      const gapCursors = db.prepare(
        `SELECT sc.connection_id, sc.scope_key, sc.coverage_status, c.display_name
         FROM sync_cursor sc
         JOIN connection c ON c.id = sc.connection_id
         WHERE sc.connection_id IN (${connIds.map(() => '?').join(',')})
           AND sc.coverage_status IN ('partial', 'gap')`,
      ).all(...connIds);
      for (const gc of gapCursors) {
        const key = `gap:${gc.connection_id}:${gc.scope_key}`;
        if (!seenNotices.has(key)) {
          seenNotices.add(key);
          sourceNotices.push({
            type: 'coverage_gap',
            connectionId: gc.connection_id,
            scopeKey: gc.scope_key,
            coverageStatus: gc.coverage_status,
            sourceName: gc.display_name || gc.connection_id,
            message: `来源「${gc.display_name || gc.connection_id}」(${gc.scope_key}) 覆盖状态为 ${gc.coverage_status}，可能存在缺失记录。`,
          });
        }
      }
    }

    const workItemRows = db.prepare(
      `SELECT wi.*, pr.name AS project_name, pr.organization_id AS project_org_id
       FROM work_item wi
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.person_id = ?
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    ).all(resolvedId);
    const workItems = workItemRows.map(enrichBriefRow);

    const projectMap = new Map();
    for (const row of sourceRows) {
      if (row.project_id && row.project_name) {
        projectMap.set(row.project_id, {
          id: row.project_id,
          name: row.project_name,
          organizationId: row.project_org_id || null,
        });
      }
    }
    for (const wi of workItems) {
      if (wi.project_id && wi.project_name) {
        projectMap.set(wi.project_id, {
          id: wi.project_id,
          name: wi.project_name,
          organizationId: wi.project_org_id || null,
        });
      }
    }
    const projects = [...projectMap.values()];

    // Related people sharing any project or organization/company
    const projectIds = projects.map((p) => p.id);
    const company = resolvePersonCompany(resolvedId, projects[0]?.organizationId || null);
    const relatedMap = new Map();

    if (projectIds.length > 0) {
      const svPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, sv.project_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN person p ON p.id = il.person_id
         WHERE sv.project_id IN (${projectIds.map(() => '?').join(',')})
           AND sv.retracted = 0
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(...projectIds, resolvedId);
      const wiPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, wi.project_id
         FROM work_item wi
         JOIN person p ON p.id = wi.person_id
         WHERE wi.project_id IN (${projectIds.map(() => '?').join(',')})
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(...projectIds, resolvedId);

      for (const peer of [...svPeers, ...wiPeers]) {
        if (!relatedMap.has(peer.id)) {
          relatedMap.set(peer.id, {
            id: peer.id,
            displayName: peer.display_name,
            priority: peer.priority,
            relation: 'shared_project',
            sharedProjectIds: [],
          });
        }
        const entry = relatedMap.get(peer.id);
        if (peer.project_id && !entry.sharedProjectIds.includes(peer.project_id)) {
          entry.sharedProjectIds.push(peer.project_id);
        }
      }
    }

    if (company?.name) {
      const otherPeople = db.prepare(
        `SELECT id, display_name, priority FROM person WHERE merged_into IS NULL AND id != ?`,
      ).all(resolvedId);
      for (const other of otherPeople) {
        if (relatedMap.has(other.id)) continue;
        const otherCompany = resolvePersonCompany(other.id, null);
        if (otherCompany?.name && otherCompany.name.toLowerCase() === company.name.toLowerCase()) {
          relatedMap.set(other.id, {
            id: other.id,
            displayName: other.display_name,
            priority: other.priority,
            relation: 'same_company',
            sharedProjectIds: [],
          });
        }
      }
    }

    const relatedPeople = [...relatedMap.values()];

    return {
      person: {
        ...basePerson,
        company: company?.name || null,
        companyId: company?.id || null,
        timeline,
        projects,
        workItems,
        relatedPeople,
        sourceNotices,
      },
      timeline,
      projects,
      workItems,
      relatedPeople,
      sourceNotices,
    };
  }

  async function getWorkItemWithEvidence(workItemId) {
    const item = db.prepare(
      `SELECT wi.*, p.display_name AS person_name, pr.name AS project_name, pr.organization_id AS project_org_id
       FROM work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.id = ?`,
    ).get(workItemId);
    if (!item) return null;

    const evidenceRows = db.prepare(
      `SELECT e.id, e.quote, e.anchor_json,
              sv.id AS source_version_id, sv.connection_id, sv.channel, sv.native_id, sv.version,
              sv.content_hash, sv.file_path, sv.occurred_at, sv.retracted, sv.allowed_scope,
              c.display_name AS connection_name, c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       WHERE e.work_item_id = ?`,
    ).all(workItemId);

    const hydratedEvidence = [];
    for (const row of evidenceRows) {
      const isUnauthorized =
        row.connection_status === 'revoked' ||
        row.allowed_scope === 'revoked' ||
        row.allowed_scope === 'restricted' ||
        row.allowed_scope === 'confidential';
      if (isUnauthorized) {
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: false,
          availability: 'unauthorized',
          availabilityNotice: `来源「${row.connection_name || row.connection_id}」未授权或已被撤权，受限原文已隐藏。`,
          quote: null,
          originalText: null,
          sender: null,
          metadata: {},
        });
        continue;
      }

      try {
        const original = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: true,
          availability: 'available',
          availabilityNotice: null,
          quote: row.quote,
          originalText: original.text,
          sender: original.sender,
          metadata: original.metadata || {},
        });
      } catch {
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: true,
          availability: 'missing',
          availabilityNotice: '原文文件缺失或校验失败，保留已提取引文。',
          quote: row.quote,
          originalText: null,
          sender: null,
          metadata: {},
        });
      }
    }

    const decisions = db.prepare(
      `SELECT * FROM decision WHERE work_item_id = ? ORDER BY created_at DESC`,
    ).all(workItemId);

    const draftInfo = getWorkItemDraft(workItemId);
    const company = resolvePersonCompany(item.person_id, item.project_org_id);

    return {
      ...item,
      companyName: company?.name || null,
      candidate: JSON.parse(item.candidate_json),
      review: item.review_json ? JSON.parse(item.review_json) : null,
      evidence: hydratedEvidence,
      decisions,
      draft: draftInfo?.draft || null,
      currentSourceVersionsKey: draftInfo?.currentSourceVersionsKey || '',
    };
  }

  function recordDecision({ workItemId, action, note = '', decidedBy = 'user', idempotencyKey, nowMs = Date.now() }) {
    if (!['proceed', 'verify', 'defer', 'close', 'mute'].includes(action)) {
      throw new Error('invalid_decision_action');
    }
    if (!idempotencyKey || !String(idempotencyKey).trim()) {
      throw new Error('idempotency_key_required');
    }
    const normalizedKey = String(idempotencyKey).trim();

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM decision WHERE idempotency_key = ?').get(normalizedKey);
      if (existing) {
        if (existing.work_item_id !== workItemId) {
          throw new Error('idempotency_key_conflict');
        }
        const wiRow = db.prepare('SELECT status FROM work_item WHERE id = ?').get(workItemId);
        return {
          created: false,
          idempotentReplay: true,
          decision: existing,
          workItemStatus: wiRow?.status || null,
        };
      }

      const wi = db.prepare('SELECT id, status FROM work_item WHERE id = ?').get(workItemId);
      if (!wi) throw new Error('work_item_not_found');

      const id = `dec_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO decision (id, work_item_id, action, note, decided_by, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, workItemId, action, note, decidedBy, normalizedKey, timestamp);

      let nextStatus = wi.status;
      if (action === 'close') {
        nextStatus = 'completed';
        db.prepare(`UPDATE work_item SET status = 'completed', updated_at = ? WHERE id = ?`).run(timestamp, workItemId);
      } else if (action === 'mute') {
        nextStatus = 'muted';
        db.prepare(`UPDATE work_item SET status = 'muted', updated_at = ? WHERE id = ?`).run(timestamp, workItemId);
      }

      const decision = db.prepare('SELECT * FROM decision WHERE id = ?').get(id);
      return {
        created: true,
        idempotentReplay: false,
        decision,
        workItemStatus: nextStatus,
      };
    });
  }

  async function loadSourceVersionsForPersonOrIds({ personId = null, sourceVersionIds = [] }) {
    let rows = [];
    if (personId) {
      const resolved = resolvePersonId(personId);
      rows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN identity i ON i.id = sv.sender_identity_id
         WHERE il.person_id = ? AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(resolved);
    } else if (sourceVersionIds.length) {
      rows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         LEFT JOIN identity i ON i.id = sv.sender_identity_id
         WHERE sv.id IN (${sourceVersionIds.map(() => '?').join(',')}) AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(...sourceVersionIds);
    }

    const loaded = [];
    for (const row of rows) {
      const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
      loaded.push({
        id: row.id,
        nativeId: row.native_id,
        version: row.version,
        channel: row.channel,
        date: row.occurred_at.slice(0, 10),
        occurredAt: row.occurred_at,
        sender: row.sender_name || row.sender_native_id || '未知发件人',
        senderIdentityId: row.sender_identity_id,
        projectId: row.project_id,
        retracted: Boolean(row.retracted),
        text: raw.text,
        metadata: raw.metadata || {},
      });
    }
    return loaded;
  }

  function safeParseJson(str) {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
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
    return withImmediateTransaction(db, () => {
      const res = db.prepare(
        `UPDATE connection
         SET status = ?,
             last_synced_at = CASE WHEN ? = 'active' AND ? = 1 THEN ? ELSE last_synced_at END
         WHERE id = ?`,
      ).run(status, status, touchLastSyncedAt ? 1 : 0, timestamp, connectionId);
      return { ok: res.changes === 1, connectionId, status };
    });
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
    return withImmediateTransaction(db, () => {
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

  function listConnectionMetadata({ connectionId = null, nowMs = Date.now() } = {}) {
    const connections = connectionId
      ? db.prepare(`SELECT * FROM connection WHERE id = ?`).all(connectionId)
      : db.prepare(`SELECT * FROM connection ORDER BY created_at ASC, id ASC`).all();

    return connections.map((conn) => {
      const cursors = db.prepare(
        `SELECT scope_key, cursor_value, coverage_status, updated_at
         FROM sync_cursor WHERE connection_id = ? ORDER BY scope_key ASC`,
      ).all(conn.id).map((c) => ({
        scopeKey: c.scope_key,
        cursorValue: c.cursor_value,
        parsedCursor: safeParseJson(c.cursor_value),
        coverageStatus: c.coverage_status,
        updatedAt: c.updated_at,
      }));

      const counts = db.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN retracted = 1 THEN 1 ELSE 0 END) AS retracted
         FROM source_version WHERE connection_id = ?`,
      ).get(conn.id);

      const credentials = db.prepare(
        `SELECT id, connection_id, kind, key_version, expires_at, status, updated_at
         FROM credential WHERE connection_id = ?
         ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC`,
      ).all(conn.id).map((row) => redactCredentialMetadata(row, nowMs));

      const primaryCred = credentials.find((c) => c.status === 'active') || credentials[0] || null;

      let coverageStatus = 'pending';
      if (conn.status === 'revoked') {
        coverageStatus = 'gap';
      } else if (cursors.length > 0) {
        if (cursors.some((c) => c.coverageStatus === 'gap')) coverageStatus = 'gap';
        else if (cursors.some((c) => c.coverageStatus === 'partial')) coverageStatus = 'partial';
        else coverageStatus = 'complete';
      }

      return {
        id: conn.id,
        channel: conn.channel,
        tenantKey: conn.tenant_key,
        displayName: conn.display_name,
        scope: redactSecrets(safeParseJson(conn.scope_json) || {}),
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

  function mapJudgmentRunRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      workItemId: row.work_item_id || null,
      jobId: row.job_id || null,
      publishKey: row.publish_key,
      pipeline: row.pipeline,
      finalStatus: row.final_status,
      evidenceVersions: safeParseJson(row.evidence_versions_json) || [],
      allowedSourceIds: safeParseJson(row.allowed_source_ids_json) || [],
      candidate: row.candidate_json ? safeParseJson(row.candidate_json) : null,
      review: row.review_json ? safeParseJson(row.review_json) : null,
      traces: safeParseJson(row.traces_json) || [],
      totals: safeParseJson(row.totals_json) || {},
      modelProvider: row.model_provider,
      modelName: row.model_name,
      createdAt: row.created_at,
    };
  }

  function recordJudgmentRunTx({
    workItemId = null,
    jobId = null,
    publishKey,
    pipeline,
    finalStatus,
    evidenceVersions = [],
    allowedSourceIds = [],
    candidate = null,
    review = null,
    traces = [],
    totals = {},
    modelProvider = 'unknown',
    modelName = 'unknown',
    nowMs = Date.now(),
  }) {
    const id = `jrun_${randomUUID().slice(0, 12)}`;
    const createdAt = nowIso(nowMs);
    db.prepare(
      `INSERT INTO judgment_run
       (id, work_item_id, job_id, publish_key, pipeline, final_status,
        evidence_versions_json, allowed_source_ids_json, candidate_json, review_json,
        traces_json, totals_json, model_provider, model_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      workItemId || null,
      jobId || null,
      String(publishKey || ''),
      String(pipeline || 'staged_tiered_review'),
      String(finalStatus || 'pending_verification'),
      JSON.stringify(evidenceVersions || []),
      JSON.stringify(allowedSourceIds || []),
      candidate ? JSON.stringify(candidate) : null,
      review ? JSON.stringify(review) : null,
      JSON.stringify(traces || []),
      JSON.stringify(totals || {}),
      String(modelProvider || 'unknown'),
      String(modelName || 'unknown'),
      createdAt,
    );
    const row = db.prepare(`SELECT * FROM judgment_run WHERE id = ?`).get(id);
    return mapJudgmentRunRow(row);
  }

  function recordJudgmentRun(params) {
    return withImmediateTransaction(db, () => recordJudgmentRunTx(params));
  }

  function listJudgmentRuns({ workItemId, limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    if (!workItemId) {
      return db.prepare(
        `SELECT * FROM judgment_run ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ).all(safeLimit).map(mapJudgmentRunRow);
    }
    return db.prepare(
      `SELECT * FROM judgment_run WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(workItemId, safeLimit).map(mapJudgmentRunRow);
  }

  function readSourceTextSync(svRow) {
    if (!svRow?.file_path || !vaultDir) return '';
    try {
      const text = readFileSync(join(vaultDir, svRow.file_path), 'utf8');
      if (svRow.content_hash && sha256(Buffer.from(text, 'utf8')) !== svRow.content_hash) {
        return '';
      }
      const parsed = JSON.parse(text);
      return String(parsed?.text || '');
    } catch {
      return '';
    }
  }

  function replayWorkItem({ workItemId, currentAllowedSourceIds = null, apply = true, nowMs = Date.now() }) {
    const wi = db.prepare(`SELECT * FROM work_item WHERE id = ?`).get(workItemId);
    if (!wi) throw new Error('work_item_not_found');

    const latestRunRow = db.prepare(
      `SELECT * FROM judgment_run WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(workItemId);
    const latestRun = mapJudgmentRunRow(latestRunRow);

    const evidenceRows = db.prepare(
      `SELECT e.*, sv.connection_id, sv.native_id, sv.sender_identity_id
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       WHERE e.work_item_id = ?`,
    ).all(workItemId);

    const candidate = latestRun?.candidate || safeParseJson(wi.candidate_json);
    const savedAllowedIds = latestRun
      ? latestRun.allowedSourceIds
      : [...new Set(evidenceRows.map((e) => e.source_version_id))];
    const savedStatus = latestRun?.finalStatus || wi.status;

    const savedResult = {
      caseId: latestRun?.publishKey || wi.publish_key,
      pipeline: latestRun?.pipeline || 'staged_tiered_review',
      finalStatus: savedStatus === 'stale' ? 'published' : savedStatus,
      candidate,
    };

    const referencedIds = new Set([
      ...savedAllowedIds,
      ...(latestRun?.evidenceVersions || []).map((e) => e.id).filter(Boolean),
      ...(candidate?.citations || []).map((c) => c.sourceId).filter(Boolean),
      ...evidenceRows.map((e) => e.source_version_id),
    ]);

    const currentOriginals = [];
    const currentAllowedDerived = [];
    const sourceDiffs = [];

    for (const svId of referencedIds) {
      const sv = db.prepare(
        `SELECT sv.*, c.status AS connection_status
         FROM source_version sv
         JOIN connection c ON c.id = sv.connection_id
         WHERE sv.id = ?`,
      ).get(svId);
      if (!sv) {
        sourceDiffs.push({
          code: 'source_not_found',
          sourceId: svId,
          reason: `来源 ${svId} 在数据库中不存在。`,
        });
        continue;
      }

      // Check whether a newer version of the same (connection_id, native_id) has been ingested
      const latestSv = db.prepare(
        `SELECT * FROM source_version
         WHERE connection_id = ? AND native_id = ?
         ORDER BY version DESC LIMIT 1`,
      ).get(sv.connection_id, sv.native_id);

      const effectiveVersion = latestSv ? Math.max(sv.version, latestSv.version) : sv.version;
      const effectiveRetracted = Boolean(sv.retracted || latestSv?.retracted);
      const effectiveText = readSourceTextSync(latestSv && latestSv.version > sv.version ? latestSv : sv);

      currentOriginals.push({
        id: sv.id,
        nativeId: sv.native_id,
        version: effectiveVersion,
        retracted: effectiveRetracted,
        text: effectiveText,
        connectionStatus: sv.connection_status,
      });

      if (sv.connection_status !== 'revoked' && savedAllowedIds.includes(sv.id)) {
        currentAllowedDerived.push(sv.id);
      }

      if (effectiveRetracted) {
        sourceDiffs.push({
          code: 'retracted_source',
          sourceId: sv.id,
          nativeId: sv.native_id,
          reason: `来源 ${sv.id} (${sv.native_id}) 已被撤回或删除。`,
        });
      } else if (effectiveVersion !== sv.version) {
        sourceDiffs.push({
          code: 'stale_version',
          sourceId: sv.id,
          previousVersion: sv.version,
          currentVersion: effectiveVersion,
          reason: `来源 ${sv.id} 已更新至 v${effectiveVersion}（原依据版本 v${sv.version}）。`,
        });
      }
      if (sv.connection_status === 'revoked') {
        sourceDiffs.push({
          code: 'connection_revoked',
          sourceId: sv.id,
          connectionId: sv.connection_id,
          reason: `来源 ${sv.id} 所属连接 ${sv.connection_id} 已被撤权。`,
        });
      }
    }

    const effectiveAllowedIds = Array.isArray(currentAllowedSourceIds)
      ? currentAllowedSourceIds
      : currentAllowedDerived;
    const effectiveAllowedSet = new Set(effectiveAllowedIds);
    const removedSourceIds = savedAllowedIds.filter((id) => !effectiveAllowedSet.has(id));
    const permissionsNarrowed = removedSourceIds.length > 0;

    const baseReplay = replayRunResult(savedResult, currentOriginals, effectiveAllowedIds);

    // Check current identity confirmation / split status for the associated person
    const resolvedPersonId = wi.person_id ? resolvePersonId(wi.person_id) : null;
    let pendingSuggestionsCount = 0;
    const orphanedEvidenceSenders = [];
    if (resolvedPersonId) {
      const activeIds = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(resolvedPersonId).map((r) => r.identity_id);
      const activeSet = new Set(activeIds);

      const directPending = db.prepare(
        `SELECT COUNT(*) AS c FROM identity_link il
         JOIN identity i ON i.id = il.identity_id
         WHERE il.person_id = ? AND il.status = 'suggested' AND i.kind NOT IN ('bot', 'shared')`,
      ).get(resolvedPersonId).c;

      const reversePending = activeIds.length
        ? db.prepare(
            `SELECT COUNT(*) AS c FROM identity_link il
             JOIN person p ON p.id = il.person_id
             WHERE il.identity_id IN (${activeIds.map(() => '?').join(',')})
               AND il.status = 'suggested' AND p.merged_into IS NULL`,
          ).get(...activeIds).c
        : 0;

      pendingSuggestionsCount = directPending + reversePending;

      for (const ev of evidenceRows) {
        if (ev.sender_identity_id && !activeSet.has(ev.sender_identity_id)) {
          orphanedEvidenceSenders.push(ev.sender_identity_id);
        }
      }
    }

    const identityCheck = {
      confirmed: pendingSuggestionsCount === 0 && orphanedEvidenceSenders.length === 0,
      pendingSuggestionsCount,
      orphanedEvidenceSenders: [...new Set(orphanedEvidenceSenders)],
    };

    const diffs = [...baseReplay.programCheck.failures];
    for (const sd of sourceDiffs) {
      if (!diffs.some((d) => d.code === sd.code && d.sourceId === sd.sourceId)) {
        diffs.push(sd);
      }
    }
    if (permissionsNarrowed) {
      diffs.push({
        code: 'permissions_narrowed',
        removedSourceIds,
        reason: `用户权限已缩窄，移除来源: ${removedSourceIds.join(', ')}。`,
      });
    }
    if (pendingSuggestionsCount > 0) {
      diffs.push({
        code: 'identity_ambiguity',
        count: pendingSuggestionsCount,
        reason: `联系人存在 ${pendingSuggestionsCount} 条未确认跨渠道身份建议。`,
      });
    }
    if (orphanedEvidenceSenders.length > 0) {
      diffs.push({
        code: 'identity_split_or_unlinked',
        identityIds: identityCheck.orphanedEvidenceSenders,
        reason: '部分原文发件账号已从该联系人拆分或解除关联。',
      });
    }

    let replayedStatus = baseReplay.replayedStatus;
    if (
      replayedStatus === 'published' &&
      (permissionsNarrowed || !identityCheck.confirmed)
    ) {
      replayedStatus = 'pending_verification';
    }

    const previousWorkItemStatus = wi.status;
    let updated = false;
    if (apply && previousWorkItemStatus !== replayedStatus) {
      const shouldDowngrade = replayedStatus === 'pending_verification';
      const canUpgradeFromActive =
        replayedStatus === 'published' && previousWorkItemStatus === 'published';
      if (shouldDowngrade || canUpgradeFromActive) {
        db.prepare(`UPDATE work_item SET status = ?, updated_at = ? WHERE id = ?`)
          .run(replayedStatus, nowIso(nowMs), workItemId);
        updated = true;
      }
    }

    const reasons = diffs.map((d) => d.reason).filter(Boolean);

    return {
      ok: true,
      workItemId,
      runId: latestRun?.id || null,
      pipeline: savedResult.pipeline,
      applied: updated,
      applyRequested: Boolean(apply),
      previousWorkItemStatus,
      previousRunStatus: latestRun?.finalStatus || wi.status,
      replayedStatus,
      currentWorkItemStatus: updated ? replayedStatus : previousWorkItemStatus,
      statusChanged: previousWorkItemStatus !== replayedStatus || savedResult.finalStatus !== replayedStatus,
      permissionsNarrowed,
      removedSourceIds,
      allowedSourceIds: effectiveAllowedIds,
      programCheck: baseReplay.programCheck,
      identityCheck,
      diffs,
      reasons,
    };
  }

  // ── Instance Pairing Codes & Revocable Device Sessions ─────────────────────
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

    withImmediateTransaction(db, () => {
      db.prepare(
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
    const { token, touchLastSeen = true, nowMs = Date.now() } = opts;
    const rawToken = typeof token === 'string' ? token.trim() : '';
    if (!rawToken) {
      return { valid: false, ok: false, error: 'session_revoked_or_invalid', session: null };
    }

    const tokenHash = hashSecret(rawToken);
    const row = db.prepare(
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

    const timestamp = nowIso(nowMs);
    if (touchLastSeen) {
      db.prepare(`UPDATE device_session SET last_seen_at = ? WHERE id = ? AND status = 'active'`).run(
        timestamp,
        row.id,
      );
      row.last_seen_at = timestamp;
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

  const NOTIFICATION_STATUSES = new Set(['pending', 'delivered', 'failed', 'unknown']);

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

  function getStats() {
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const counts = {
      connections: db.prepare('SELECT COUNT(*) AS c FROM connection').get().c,
      credentials: db.prepare('SELECT COUNT(*) AS c FROM credential').get().c,
      sourceVersions: db.prepare('SELECT COUNT(*) AS c FROM source_version').get().c,
      identities: db.prepare('SELECT COUNT(*) AS c FROM identity').get().c,
      people: db.prepare('SELECT COUNT(*) AS c FROM person WHERE merged_into IS NULL').get().c,
      identitySuggestions: db.prepare(
        `SELECT COUNT(*) AS c FROM identity_link il
         JOIN person p ON p.id = il.person_id
         WHERE il.status = 'suggested' AND p.merged_into IS NULL`,
      ).get().c,
      workItems: db.prepare('SELECT COUNT(*) AS c FROM work_item').get().c,
      judgmentRuns: db.prepare('SELECT COUNT(*) AS c FROM judgment_run').get().c,
      decisions: db.prepare('SELECT COUNT(*) AS c FROM decision').get().c,
      drafts: db.prepare('SELECT COUNT(*) AS c FROM work_item_draft').get().c,
      notifications: db.prepare('SELECT COUNT(*) AS c FROM notification_delivery').get().c,
      activeSessions: db.prepare(`SELECT COUNT(*) AS c FROM device_session WHERE status = 'active'`).get().c,
      jobsPending: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'pending'`).get().c,
      jobsLeased: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'leased'`).get().c,
      jobsCompleted: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'completed'`).get().c,
      modelPreflights: db.prepare('SELECT COUNT(*) AS c FROM model_preflight_log').get().c,
    };
    return { journalMode, counts };
  }

  function close() {
    db.close();
  }

  return {
    db,
    vaultDir,
    ingestSources,
    enqueueJob,
    claimNextJob,
    renewJobLease,
    completeJob,
    completeJobTx,
    failJob,
    resolvePersonId,
    getPerson,
    getPersonTimeline,
    listPeople,
    setPersonSelf,
    suggestIdentityLink,
    listIdentitySuggestions,
    mergePeople,
    splitIdentityFromPerson,
    decideIdentitySuggestion,
    setIdentityKind,
    upsertWorkItem,
    upsertWorkItemTx,
    listBriefItems,
    queryBrief,
    getWorkItemWithEvidence,
    getWorkItemDraft,
    saveWorkItemDraft,
    recordJudgmentRun,
    recordJudgmentRunTx,
    listJudgmentRuns,
    replayWorkItem,
    recordDecision,
    loadSourceVersionsForPersonOrIds,
    getSyncCursor,
    setSyncCursor,
    updateConnectionStatus,
    saveConnectionCredential,
    loadConnectionCredential,
    getCredentialMetadata,
    markCredentialStatus,
    upsertConnectionConfig,
    listConnectionMetadata,
    recordModelPreflight,
    listModelPreflights,
    getLatestModelPreflight,
    retractSource,
    findEmailCluesByMessageId,
    listConnections,
    createPairingCode,
    exchangePairingCode,
    verifySessionToken,
    listDeviceSessions,
    revokeDeviceSession,
    getNotificationByKey,
    getNotificationById,
    listNotifications,
    prepareNotificationDelivery,
    beginNotificationAttempt,
    finalizeNotificationDelivery,
    getStats,
    close,
  };
}
