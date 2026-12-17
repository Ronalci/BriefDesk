import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replayRunResult } from '../../pipeline/judge.mjs';
import { withImmediateTransaction } from '../schema.mjs';
import { sha256 } from '../vault.mjs';
import { isSourceUnauthorized, nowIso, safeParseJson } from './shared.mjs';

export function createJudgmentModule({ db, vaultDir, identity }) {
  const { resolvePersonId } = identity;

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

    const refIdList = [...referencedIds];
    const svRowsById = new Map();
    if (refIdList.length > 0) {
      const svRows = db.prepare(
        `SELECT sv.*, c.status AS connection_status
         FROM source_version sv
         JOIN connection c ON c.id = sv.connection_id
         WHERE sv.id IN (SELECT value FROM json_each(?))`,
      ).all(JSON.stringify(refIdList));
      for (const row of svRows) svRowsById.set(row.id, row);
    }
    const latestSvStmt = db.prepare(
      `SELECT * FROM source_version
       WHERE connection_id = ? AND native_id = ?
       ORDER BY version DESC LIMIT 1`,
    );

    for (const svId of referencedIds) {
      const sv = svRowsById.get(svId);
      if (!sv) {
        sourceDiffs.push({
          code: 'source_not_found',
          sourceId: svId,
          reason: `来源 ${svId} 在数据库中不存在。`,
        });
        continue;
      }

      // Check whether a newer version of the same (connection_id, native_id) has been ingested
      const latestSv = latestSvStmt.get(sv.connection_id, sv.native_id);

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

      if (!isSourceUnauthorized(sv) && savedAllowedIds.includes(sv.id)) {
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
        const res = withImmediateTransaction(db, () =>
          db.prepare(`UPDATE work_item SET status = ?, updated_at = ? WHERE id = ? AND status = ?`)
            .run(replayedStatus, nowIso(nowMs), workItemId, previousWorkItemStatus),
        );
        updated = res.changes === 1;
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

  return {
    recordJudgmentRun,
    recordJudgmentRunTx,
    listJudgmentRuns,
    replayWorkItem,
  };
}
