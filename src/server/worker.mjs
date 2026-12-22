import { withImmediateTransaction } from '../db/schema.mjs';
import { buildPlainFallbackSummary } from '../plain-summary.mjs';
import { runPipeline } from '../pipeline/judge.mjs';

/**
 * Process one leased job from SQLite queue using BriefDesk's 3-stage pipeline.
 * Strictly validates lease before completing so stale/crashed workers cannot overwrite newer work.
 */
export async function processNextJob({
  store,
  provider,
  reviewProvider = provider,
  utilityProvider = provider,
  workerId = 'judge-worker-1',
  leaseMs = 30_000,
  nowMs = Date.now(),
  pipeline = 'staged_tiered_review',
  onAfterClaim = null,
  onBeforeCommit = null,
}) {
  const startedWallMs = Date.now();
  const currentMs = () => nowMs + Math.max(0, Date.now() - startedWallMs);

  const job = store.claimNextJob({ workerId, leaseMs, nowMs });
  if (!job) return { processed: false, reason: 'queue_empty' };

  let heartbeatTimer = null;
  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  if (leaseMs >= 2_000 && typeof store.renewJobLease === 'function') {
    const renewIntervalMs = Math.max(1_000, Math.floor(leaseMs / 3));
    heartbeatTimer = setInterval(() => {
      try {
        const res = store.renewJobLease({
          jobId: job.id,
          leaseToken: job.leaseToken,
          leaseMs,
          nowMs: currentMs(),
        });
        if (!res?.ok) stopHeartbeat();
      } catch {
        stopHeartbeat();
      }
    }, renewIntervalMs);
    heartbeatTimer.unref?.();
  }

  try {
    if (typeof onAfterClaim === 'function') {
      await onAfterClaim(job);
    }
    const payload = job.payload || {};
    const inferredPublishKey = payload.publishKey || null;
    const existingWiForJob = inferredPublishKey
      ? store.db.prepare('SELECT id, person_id, person_locked, project_id, project_locked FROM work_item WHERE publish_key = ?').get(inferredPublishKey)
      : null;
    let personId = existingWiForJob?.person_locked && existingWiForJob.person_id
      ? store.resolvePersonId(existingWiForJob.person_id)
      : (payload.personId ? store.resolvePersonId(payload.personId) : null);
    let sources = await store.loadSourceVersionsForPersonOrIds({
      personId,
      sourceVersionIds: payload.sourceVersionIds || [],
      workItemId: existingWiForJob?.id || null,
    });

    // If personId was not explicitly passed, infer from first source's confirmed person and load all their cross-channel sources
    if (!personId && sources.length > 0 && sources[0].senderIdentityId) {
      const link = store.db.prepare(
        `SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')`,
      ).get(sources[0].senderIdentityId);
      if (link) {
        personId = store.resolvePersonId(link.person_id);
        const existingForPersonProject = store.db.prepare(
          `SELECT id, person_id, person_locked FROM work_item WHERE publish_key = ?`,
        ).get(payload.publishKey || `wi:${personId}:${payload.projectId || sources[0].projectId || 'general'}`);
        const allPersonSources = await store.loadSourceVersionsForPersonOrIds({
          personId,
          workItemId: existingForPersonProject?.id || existingWiForJob?.id || null,
        });
        if (allPersonSources.length > sources.length) {
          sources = allPersonSources;
        }
      }
    }

    const person = personId ? store.getPerson(personId) : null;
    const projectId = existingWiForJob?.project_locked
      ? (existingWiForJob.project_id || null)
      : (payload.projectId || sources.find((s) => s.projectId)?.projectId || null);
    const projectRow = projectId
      ? store.db.prepare('SELECT id, name FROM project WHERE id = ?').get(projectId)
      : null;

    // Check for unresolved suggested cross-channel identity links involving this person or source senders
    const relatedIdentityIds = new Set([
      ...(person?.identities || []).map((i) => i.id),
      ...sources.map((s) => s.senderIdentityId).filter(Boolean),
    ]);
    const pendingSuggestions = [];
    if (personId) {
      const direct = store.db.prepare(
        `SELECT il.identity_id, il.person_id, il.score, i.channel, i.native_id, i.display_name
         FROM identity_link il
         JOIN identity i ON i.id = il.identity_id
         WHERE il.person_id = ? AND il.status = 'suggested' AND i.kind NOT IN ('bot', 'shared')`,
      ).all(personId);
      pendingSuggestions.push(...direct);
    }
    if (relatedIdentityIds.size > 0) {
      const idList = [...relatedIdentityIds];
      const reverse = store.db.prepare(
        `SELECT il.identity_id, il.person_id, il.score, i.channel, i.native_id, i.display_name
         FROM identity_link il
         JOIN identity i ON i.id = il.identity_id
         JOIN person p ON p.id = il.person_id
         WHERE il.identity_id IN (${idList.map(() => '?').join(',')})
           AND il.status = 'suggested'
           AND p.merged_into IS NULL
           AND i.kind NOT IN ('bot', 'shared')`,
      ).all(...idList);
      for (const row of reverse) {
        if (!pendingSuggestions.some((s) => s.identity_id === row.identity_id && s.person_id === row.person_id)) {
          pendingSuggestions.push(row);
        }
      }
    }

    const hasPendingIdentitySuggestions = pendingSuggestions.length > 0;
    const identityConfirmed = payload.identityConfirmed === false ? false : !hasPendingIdentitySuggestions;
    const allowedSourceIds = Array.isArray(payload.allowedSourceIds)
      ? payload.allowedSourceIds
      : sources.map((s) => s.id);

    const testCase = {
      id: job.dedupeKey,
      sources,
      context: {
        date: new Date(nowMs).toISOString().slice(0, 10),
        person: person?.display_name || sources[0]?.sender || '未知联系人',
        personTier: person?.tier || 'B',
        project: projectRow?.name || '未分类项目',
        goal: payload.goal || `跟进 ${person?.display_name || '联系人'} 相关事项`,
        allowedSourceIds,
        suggestedFollowupTime: payload.suggestedFollowupTime ?? null,
        knownReplyStatus: payload.knownReplyStatus ?? null,
        firstDraftReady: payload.firstDraftReady ?? null,
        identityConfirmed,
        defaultVerificationAction:
          payload.defaultVerificationAction ??
          (!identityConfirmed
            ? '存在未确认的跨渠道身份关联建议，请先在身份确认队列中核实是否为同一人。'
            : null),
        mockHints:
          payload.mockHints ||
          buildDynamicMockHints(sources, person, projectRow, { identityConfirmed, pendingSuggestions }),
      },
    };

    const judged = await runPipeline({
      pipeline,
      testCase,
      provider,
      reviewProvider,
      utilityProvider,
    });

    // Atomically validate lease + complete job + upsert work_item + record judgment_run
    // inside ONE SQLite BEGIN IMMEDIATE transaction so crashes or concurrent readers (e.g. MCP)
    // NEVER observe a work_item without its matching judgment_run or a completed job without work_item.
    const persistMs = currentMs();
    const publishKey = payload.publishKey || `wi:${personId || 'anon'}:${projectId || 'general'}`;
    const candidate = judged.candidate || {
      title: `待核实 · ${testCase.context.person}`,
      summary: '缺少有效授权原文或复核未通过。',
      citations: [],
    };
    const evidenceVersions = sources.map((s) => ({
      id: s.id,
      nativeId: s.nativeId,
      version: s.version,
      channel: s.channel,
      retracted: Boolean(s.retracted),
    }));

    const atomicResult = withImmediateTransaction(store.db, () => {
      const completion = store.completeJobTx({
        jobId: job.id,
        leaseToken: job.leaseToken,
        result: {
          finalStatus: judged.finalStatus,
          totals: judged.totals,
        },
        nowMs: persistMs,
      });

      if (!completion.ok) {
        return { ok: false, reason: completion.reason };
      }

      const workItem = store.upsertWorkItemTx({
        publishKey,
        personId,
        projectId,
        status: judged.finalStatus,
        title: candidate.title,
        summary: candidate.summary,
        candidate,
        review: judged.reviewResult,
        identityLinkVersion: person?.identities?.reduce((sum, i) => sum + (i.link_version || 1), 0) || 1,
        citations: (candidate.citations || []).map((c) => ({
          sourceVersionId: c.sourceId,
          quote: c.quote,
        })),
        nowMs: persistMs,
      });

      const judgmentRun = store.recordJudgmentRunTx({
        workItemId: workItem.id,
        jobId: job.id,
        publishKey,
        pipeline,
        finalStatus: judged.finalStatus,
        evidenceVersions,
        allowedSourceIds,
        candidate: judged.candidate,
        review: judged.reviewResult,
        traces: judged.traces,
        totals: judged.totals,
        modelProvider: provider?.name || 'unknown',
        modelName: provider?.model || 'unknown',
        nowMs: persistMs,
      });

      if (typeof onBeforeCommit === 'function') {
        onBeforeCommit({ job, workItem, judgmentRun });
      }

      return { ok: true, workItem, judgmentRun };
    });

    if (!atomicResult.ok) {
      return {
        processed: false,
        jobId: job.id,
        reason: atomicResult.reason,
      };
    }

    if (typeof store.recordAuditEvent === 'function') {
      const failedChecks = Array.isArray(judged.programChecks?.failures)
        ? judged.programChecks.failures.map((f) => f.code).filter(Boolean)
        : [];
      const failedProgram = judged.programChecks?.passed === false || failedChecks.length > 0;
      if (failedProgram || judged.revised || judged.finalStatus === 'pending_verification') {
        const action = failedProgram
          ? 'guardrail_block'
          : judged.revised
            ? 'guardrail_revise'
            : 'guardrail_downgrade';
        const severity = failedProgram ? 'block' : 'warn';
        const parts = [];
        if (failedChecks.length) parts.push(`程序校验拦截：${failedChecks.join(', ')}`);
        if (judged.revised) parts.push('独立复核触发定向修正');
        if (judged.finalStatus === 'pending_verification') parts.push('证据不足降级为待核实');
        store.recordAuditEvent({
          category: 'guardrail',
          action,
          severity,
          actor: 'pipeline',
          targetType: 'work_item',
          targetId: atomicResult.workItem.id,
          summary: `${atomicResult.workItem.title || atomicResult.workItem.id} — ${parts.join(' · ')}`,
          details: {
            judgmentRunId: atomicResult.judgmentRun.id,
            finalStatus: judged.finalStatus,
            revised: Boolean(judged.revised),
            failedCheckCodes: failedChecks,
          },
          nowMs: persistMs,
        });
      }
    }

    return {
      processed: true,
      jobId: job.id,
      workItem: atomicResult.workItem,
      judgmentRun: atomicResult.judgmentRun,
      judged,
    };
  } catch (error) {
    stopHeartbeat();
    try {
      store.failJob({
        jobId: job.id,
        leaseToken: job.leaseToken,
        error: error instanceof Error ? error.message : String(error),
        nowMs: currentMs(),
      });
    } catch {
      // Do not mask the original job processing failure if DB is closed or lease already lost
    }
    throw error;
  } finally {
    stopHeartbeat();
  }
}

function buildDynamicMockHints(sources, person, projectRow, { identityConfirmed = true, pendingSuggestions = [] } = {}) {
  if (!sources.length) return {};
  const citations = sources.map((s) => ({
    sourceId: s.id,
    version: s.version,
    quote: s.text.split(/\n+/).map((line) => line.trim()).find(Boolean) || s.text.slice(0, 60),
  }));
  const personName = person?.display_name || sources[0].sender;
  return {
    summary: {
      ...buildPlainFallbackSummary({
        sources,
        personName,
        projectName: projectRow?.name || '',
        identityConfirmed,
        pendingSuggestionCount: pendingSuggestions.length,
      }),
      citations,
    },
  };
}
