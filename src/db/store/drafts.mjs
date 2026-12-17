import { randomUUID } from 'node:crypto';
import { withImmediateTransaction } from '../schema.mjs';
import { isSourceUnauthorized, nowIso, safeParseJson } from './shared.mjs';

export function createDraftsModule({ db }) {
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
    return isSourceUnauthorized(svRow);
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
        const svRows = db.prepare(
          `SELECT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           WHERE sv.id IN (SELECT value FROM json_each(?))`,
        ).all(JSON.stringify(usedSourceIds));
        const byId = new Map(svRows.map((r) => [r.id, r]));
        for (const svId of usedSourceIds) {
          const svRow = byId.get(svId);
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
        const evById = new Map(evidenceRows.map((r) => [r.id, r]));
        const missingIds = [...legacyIds].filter((id) => !evById.has(id));
        if (missingIds.length > 0) {
          const extraRows = db.prepare(
            `SELECT sv.id, sv.allowed_scope, sv.retracted, c.status AS connection_status
             FROM source_version sv
             JOIN connection c ON c.id = sv.connection_id
             WHERE sv.id IN (SELECT value FROM json_each(?))`,
          ).all(JSON.stringify(missingIds));
          for (const row of extraRows) evById.set(row.id, row);
        }
        for (const svId of legacyIds) {
          const svRow = evById.get(svId);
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

  return {
    computeSourceVersionsKey,
    getWorkItemDraft,
    saveWorkItemDraft,
  };
}
