import { withImmediateTransaction } from '../db/schema.mjs';
import { runPipeline } from '../pipeline/judge.mjs';

/**
 * Process one leased job from SQLite queue using BriefDesk's 3-stage pipeline.
 * Strictly validates lease before completing so stale/crashed workers cannot overwrite newer work.
 */
export async function processNextJob({
  store,
  provider,
  reviewProvider = provider,
  workerId = 'judge-worker-1',
  leaseMs = 30_000,
  nowMs = Date.now(),
  pipeline = 'staged_tiered_review',
  onAfterClaim = null,
  onBeforeCommit = null,
}) {
  const job = store.claimNextJob({ workerId, leaseMs, nowMs });
  if (!job) return { processed: false, reason: 'queue_empty' };

  if (typeof onAfterClaim === 'function') {
    await onAfterClaim(job);
  }

  try {
    const payload = job.payload || {};
    let personId = payload.personId ? store.resolvePersonId(payload.personId) : null;
    let sources = await store.loadSourceVersionsForPersonOrIds({
      personId,
      sourceVersionIds: payload.sourceVersionIds || [],
    });

    // If personId was not explicitly passed, infer from first source's confirmed person and load all their cross-channel sources
    if (!personId && sources.length > 0 && sources[0].senderIdentityId) {
      const link = store.db.prepare(
        `SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')`,
      ).get(sources[0].senderIdentityId);
      if (link) {
        personId = store.resolvePersonId(link.person_id);
        const allPersonSources = await store.loadSourceVersionsForPersonOrIds({ personId });
        if (allPersonSources.length > sources.length) {
          sources = allPersonSources;
        }
      }
    }

    const person = personId ? store.getPerson(personId) : null;
    const projectId = payload.projectId || sources.find((s) => s.projectId)?.projectId || null;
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
    });

    // Atomically validate lease + complete job + upsert work_item + record judgment_run
    // inside ONE SQLite BEGIN IMMEDIATE transaction so crashes or concurrent readers (e.g. MCP)
    // NEVER observe a work_item without its matching judgment_run or a completed job without work_item.
    const checkNow = Date.now();
    const persistMs = Math.max(nowMs, checkNow);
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

    return {
      processed: true,
      jobId: job.id,
      workItem: atomicResult.workItem,
      judgmentRun: atomicResult.judgmentRun,
      judged,
    };
  } catch (error) {
    store.failJob({
      jobId: job.id,
      leaseToken: job.leaseToken,
      error: error instanceof Error ? error.message : String(error),
      nowMs: Math.max(nowMs, Date.now()),
    });
    throw error;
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
  const projectName = projectRow?.name || '跟进事项';
  const unknowns = ['缺少已发送邮件记录，回复状态待确认'];
  const riskTriggers = [];
  if (!identityConfirmed) {
    unknowns.push(`存在 ${Math.max(1, pendingSuggestions.length)} 条未确认的跨渠道身份关联，暂不合并结论`);
    riskTriggers.push('identity_ambiguity');
  }
  return {
    summary: {
      title: !identityConfirmed
        ? `待确认身份 · ${personName}（${projectName}）`
        : `待跟进 · ${personName}（${projectName}）`,
      summary: `汇总了来自 ${sources.map((s) => s.channel).join('、')} 的 ${sources.length} 条记录，保留全部原文出处。`,
      person: personName,
      project: projectName,
      customerDeadline: null,
      suggestedFollowupTime: null,
      replyStatus: null,
      hasExternalCommitment: false,
      conflictNotes: [],
      unknowns,
      recommendation: !identityConfirmed
        ? `请先确认 ${personName} 的跨渠道身份建议后再跟进。`
        : `优先核对 ${personName} 的最新沟通记录并决定下一步。`,
      strategy: '先核查跨渠道原文依据，再在原渠道回复。',
      nextStep: '查看判断依据中的全部原文记录。',
      riskTriggers,
      citations,
    },
  };
}
