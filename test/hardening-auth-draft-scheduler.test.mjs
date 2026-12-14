import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createStore } from '../src/db/store.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { createFeishuNotifier } from '../src/notify/feishu-notifier.mjs';
import {
  getLocalTimeParts,
  localDateTimeToUtcMs,
  parseDeadlineInfo,
  runNotificationSchedule,
  upsertNotificationRule,
} from '../src/notify/scheduler.mjs';
import { generateReplyDraft } from '../src/pipeline/draft.mjs';
import { buildApp } from '../src/server/app.mjs';
import { processNextJob } from '../src/server/worker.mjs';
import { resolveSchedulerActivation } from '../src/server/worker-start.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h1-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. P0-1 · Device Session Escalation, Revocation & Notification Rule Clamping
// ═════════════════════════════════════════════════════════════════════════════
test('P0-1: device sessions cannot mint pairing codes, revoke other sessions, or widen notification rules', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'p01.sqlite'), vaultDir: join(dir, 'vault') });
    const adminKey = 'adm_h1_super_secret';
    const notifier = createFeishuNotifier({
      store,
      approvedOpenIds: ['ou_owner_a'],
      allowedConnectionIds: ['conn_public'],
      allowedScopes: ['default'],
      sendFeishuMessage: async () => ({ ok: true, message_id: 'om_p01' }),
    });
    const app = buildApp({
      store,
      notifier,
      requireAuth: true,
      adminKey,
    });

    try {
      // Admin mints pairing codes for Device A & Device B
      const codeA = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        headers: { 'x-briefdesk-admin-key': adminKey },
        payload: { deviceName: 'Device A' },
      });
      assert.equal(codeA.statusCode, 200);
      const exA = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: codeA.json().code, deviceName: 'Device A', platform: 'macos' },
      });
      assert.equal(exA.statusCode, 200);
      const sessA = exA.json().session;
      const tokenA = exA.json().token;

      const codeB = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        payload: { adminKey, deviceName: 'Device B' },
      });
      assert.equal(codeB.statusCode, 200);
      const exB = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: codeB.json().code, deviceName: 'Device B', platform: 'ios' },
      });
      assert.equal(exB.statusCode, 200);
      const sessB = exB.json().session;
      const tokenB = exB.json().token;

      // 1a. Ordinary device session MUST NOT mint pairing codes -> 403 admin_required
      const escalatePair = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { deviceName: 'Rogue Backdoor Device' },
      });
      assert.equal(escalatePair.statusCode, 403);
      assert.equal(escalatePair.json().error, 'admin_required');

      // 1b. Ordinary device session MUST NOT revoke another session -> 403 admin_required
      const crossRevoke = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${sessB.id}/revoke`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(crossRevoke.statusCode, 403);
      assert.equal(crossRevoke.json().error, 'admin_required');

      // Verify Device B is still active
      const bHealthBrief = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${tokenB}` },
      });
      assert.equal(bHealthBrief.statusCode, 200);

      // 1c. Notification rules: ordinary device session cannot widen recipientOpenId, allowedConnectionIds, or allowedScopes
      const widenRecipient = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { id: 'r_bad_rcpt', recipientOpenId: 'ou_attacker' },
      });
      assert.equal(widenRecipient.statusCode, 403);
      assert.equal(widenRecipient.json().error, 'recipient_not_approved');

      const widenConn = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          id: 'r_bad_conn',
          recipientOpenId: 'ou_owner_a',
          allowedConnectionIds: ['conn_public', 'conn_secret'],
        },
      });
      assert.equal(widenConn.statusCode, 403);
      assert.equal(widenConn.json().error, 'notification_rule_scope_widening_forbidden');

      const widenScope = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          id: 'r_bad_scope',
          recipientOpenId: 'ou_owner_a',
          allowedScopes: ['default', 'restricted'],
        },
      });
      assert.equal(widenScope.statusCode, 403);
      assert.equal(widenScope.json().error, 'notification_rule_scope_widening_forbidden');

      // Omitting allowedConnectionIds / allowedScopes clamps safely to instance policy
      const clampedRule = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          id: 'r_clamped',
          recipientOpenId: 'ou_owner_a',
          dailyBriefTime: '09:00',
        },
      });
      assert.equal(clampedRule.statusCode, 200);
      assert.deepEqual(clampedRule.json().rule.allowedConnectionIds, ['conn_public']);
      assert.deepEqual(clampedRule.json().rule.allowedScopes, ['default']);

      // 1d. Ordinary device session CAN revoke its OWN session
      const selfRevoke = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${sessA.id}/revoke`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(selfRevoke.statusCode, 200);
      assert.equal(selfRevoke.json().revoked, true);

      const afterSelfRevoke = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(afterSelfRevoke.statusCode, 401);

      // 1e. Admin can revoke Device B
      const adminRevokeB = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${sessB.id}/revoke`,
        headers: { 'x-briefdesk-admin-key': adminKey },
      });
      assert.equal(adminRevokeB.statusCode, 200);
      assert.equal(adminRevokeB.json().revoked, true);
    } finally {
      await app.close();
      store.close();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. P0-4 & P1-2 · Draft Confidentiality, Intersection, TOCTOU & Verbatim Citations
// ═════════════════════════════════════════════════════════════════════════════
test('P0-4 & P1-2: draft blocks restricted/confidential bypass, isolates judgment_run inputs, prevents TOCTOU & rejects fabricated citations', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'p04.sqlite'), vaultDir: join(dir, 'vault') });

    try {
      const ingAuth = await store.ingestSources({
        connection: { id: 'conn_auth_mail', channel: 'email', displayName: '授权邮箱' },
        project: { id: 'proj_x', name: 'Project X' },
        sources: [
          {
            id: 'sv_auth_1',
            nativeId: 'mail-auth-1',
            channel: 'email',
            occurredAt: '2026-12-11T09:00:00+08:00',
            allowedScope: 'default',
            sender: { channel: 'email', nativeId: 'alice@client.com', displayName: 'Alice Chen' },
            metadata: { subject: '方案讨论' },
            text: '请同步下阶段推进节奏，我们下周安排会议对齐。',
          },
          {
            id: 'sv_restricted_1',
            nativeId: 'mail-restricted-1',
            channel: 'email',
            occurredAt: '2026-12-11T09:10:00+08:00',
            allowedScope: 'restricted',
            sender: { channel: 'email', nativeId: 'alice@client.com', displayName: 'Alice Chen' },
            text: 'RESTRICTED_VALUATION_9999: 机密估值 9999 万。',
          },
          {
            id: 'sv_confidential_1',
            nativeId: 'mail-conf-1',
            channel: 'email',
            occurredAt: '2026-12-11T09:15:00+08:00',
            allowedScope: 'confidential',
            sender: { channel: 'email', nativeId: 'alice@client.com', displayName: 'Alice Chen' },
            text: 'CONFIDENTIAL_BOARD_TERM_5555: 董事会保留条款。',
          },
        ],
      });
      const personId = ingAuth.sources[0].personId;

      await store.ingestSources({
        connection: { id: 'conn_revoked_run', channel: 'feishu', displayName: '已撤权飞书' },
        project: { id: 'proj_x', name: 'Project X' },
        sources: [
          {
            id: 'sv_run_only_revoked',
            nativeId: 'om_run_only_rev',
            channel: 'feishu',
            occurredAt: '2026-12-11T09:20:00+08:00',
            allowedScope: 'default',
            sender: { channel: 'feishu', nativeId: 'ou_alice', displayName: 'Alice' },
            text: 'RUN_ONLY_REVOKED_SECRET_4444: 仅在判断输入中的机密底价。',
          },
        ],
      });
      store.updateConnectionStatus({ connectionId: 'conn_revoked_run', status: 'revoked', touchLastSyncedAt: false });

      // A. Work item with ONLY restricted & confidential sources: passing allowedSourceIds MUST NOT bypass!
      const wiRestricted = store.upsertWorkItem({
        publishKey: 'wi:restricted:only',
        personId,
        projectId: 'proj_x',
        status: 'published',
        title: '受限并购讨论',
        summary: '机密估值 9999 万',
        candidate: { title: '受限并购讨论', nextStep: '确认 9999 万' },
        citations: [
          { sourceVersionId: 'sv_restricted_1', quote: 'RESTRICTED_VALUATION_9999: 机密估值 9999 万。' },
          { sourceVersionId: 'sv_confidential_1', quote: 'CONFIDENTIAL_BOARD_TERM_5555: 董事会保留条款。' },
        ],
      });

      let providerCalls = 0;
      const neverCallProvider = {
        name: 'never',
        model: 'never-1',
        async generate() {
          providerCalls += 1;
          throw new Error('should_not_call_provider');
        },
      };

      const bypassRes = await generateReplyDraft({
        store,
        workItemId: wiRestricted.id,
        provider: neverCallProvider,
        allowedSourceIds: ['sv_restricted_1', 'sv_confidential_1'],
      });
      assert.equal(bypassRes.ok, false);
      assert.equal(bypassRes.statusCode, 403);
      assert.equal(bypassRes.error, 'no_authorized_evidence');
      assert.equal(providerCalls, 0);

      // B. Work item citing ONLY sv_auth_1, but whose latest judgment_run included sv_run_only_revoked!
      //    Derived title/summary/recommendation/project MUST be omitted before sending context to model!
      const wiMixedRun = store.upsertWorkItem({
        publishKey: 'wi:mixed:run-input',
        personId,
        projectId: 'proj_x',
        status: 'published',
        title: '机密改写标题_PARAPHRASED_PRICE',
        summary: '机密改写摘要_PARAPHRASED_FLOOR',
        candidate: {
          person: 'Paraphrased Person',
          project: 'Secret Deal Codename',
          recommendation: '机密建议_PARAPHRASED_REC',
          strategy: '机密策略_PARAPHRASED_STRAT',
          nextStep: '机密下一步_PARAPHRASED_NEXT',
          unknowns: ['机密待确认_PARAPHRASED_UNK'],
        },
        citations: [{ sourceVersionId: 'sv_auth_1', quote: '请同步下阶段推进节奏，我们下周安排会议对齐。' }],
      });
      store.recordJudgmentRun({
        workItemId: wiMixedRun.id,
        publishKey: 'wi:mixed:run-input',
        pipeline: 'staged_tiered_review',
        finalStatus: 'published',
        evidenceVersions: [
          { id: 'sv_auth_1', version: 1 },
          { id: 'sv_run_only_revoked', version: 1 },
        ],
        allowedSourceIds: ['sv_auth_1', 'sv_run_only_revoked'],
      });

      let capturedCtx = null;
      const inspectProvider = {
        name: 'inspect-llm',
        model: 'inspect-1',
        async generate(args) {
          capturedCtx = args;
          return {
            jsonText: JSON.stringify({
              subject: 'Re: 方案讨论',
              body: '您好 Alice Chen，下周我们可以安排会议对齐推进节奏。',
              citations: [
                { sourceId: 'sv_auth_1', version: 1, quote: '请同步下阶段推进节奏，我们下周安排会议对齐。' },
              ],
              caveats: [],
              channelHint: 'email',
            }),
            usage: { inputTokens: 100, outputTokens: 50 },
            latencyMs: 5,
            model: 'inspect-1',
          };
        },
      };

      const mixedRes = await generateReplyDraft({
        store,
        workItemId: wiMixedRun.id,
        provider: inspectProvider,
      });
      assert.equal(mixedRes.ok, true);
      assert.equal(capturedCtx.context.derivedContextOmitted, true);
      const serializedPrompt = JSON.stringify(capturedCtx);
      for (const leaked of [
        'PARAPHRASED_PRICE',
        'PARAPHRASED_FLOOR',
        'PARAPHRASED_REC',
        'PARAPHRASED_STRAT',
        'PARAPHRASED_NEXT',
        'PARAPHRASED_UNK',
        'Secret Deal Codename',
        'RUN_ONLY_REVOKED_SECRET_4444',
      ]) {
        assert.equal(serializedPrompt.includes(leaked), false, `Model context leaked derived/revoked text: ${leaked}`);
      }

      // C. P1-2: Model returning fabricated quote or wrong version -> rejected & falls back safely
      //    without preserving fabricated quote OR unverified prices/deadlines/commitments!
      const wiClean = store.upsertWorkItem({
        publishKey: 'wi:clean:cite-check',
        personId,
        projectId: 'proj_x',
        status: 'published',
        title: '推进节奏沟通',
        summary: '下周安排会议对齐',
        candidate: { person: 'Alice Chen', project: 'Project X', nextStep: '约定下周会议时间' },
        citations: [{ sourceVersionId: 'sv_auth_1', quote: '请同步下阶段推进节奏，我们下周安排会议对齐。' }],
      });

      const hallucinatingProvider = {
        name: 'hallucinator',
        model: 'bad-cite-1',
        async generate() {
          return {
            jsonText: JSON.stringify({
              subject: 'Re: 承诺报价 500 万并明天签约',
              body: '我们承诺最终报价 500 万元，明天 12:00 前一定签约交付！',
              citations: [
                { sourceId: 'sv_auth_1', version: 1, quote: '捏造的引文：客户同意 500 万元报价' },
              ],
              caveats: [],
              channelHint: 'email',
            }),
            usage: { inputTokens: 80, outputTokens: 60 },
            latencyMs: 8,
            model: 'bad-cite-1',
          };
        },
      };

      const badCiteRes = await generateReplyDraft({
        store,
        workItemId: wiClean.id,
        provider: hallucinatingProvider,
      });
      assert.equal(badCiteRes.ok, true);
      assert.equal(badCiteRes.generatedDraft.model.usedFallback, true);
      assert.equal(badCiteRes.generatedDraft.citationVerificationFailed, true);
      // Fabricated quote & unverified price/commitment MUST NOT appear in output!
      assert.equal(badCiteRes.generatedDraft.content.includes('500 万'), false);
      assert.equal(badCiteRes.generatedDraft.content.includes('明天 12:00'), false);
      assert.equal(JSON.stringify(badCiteRes.generatedDraft.citations).includes('捏造的引文'), false);
      assert.equal(badCiteRes.generatedDraft.citations[0].quote, '请同步下阶段推进节奏，我们下周安排会议对齐。');

      // Wrong version number also fails verification
      const wrongVersionProvider = {
        name: 'wrong-ver',
        model: 'bad-ver-1',
        async generate() {
          return {
            jsonText: JSON.stringify({
              subject: 'Re: 方案讨论',
              body: '承诺折扣 30%。',
              citations: [
                { sourceId: 'sv_auth_1', version: 99, quote: '请同步下阶段推进节奏，我们下周安排会议对齐。' },
              ],
              caveats: [],
              channelHint: 'email',
            }),
            usage: { inputTokens: 80, outputTokens: 60 },
            latencyMs: 8,
            model: 'bad-ver-1',
          };
        },
      };
      const wrongVerRes = await generateReplyDraft({
        store,
        workItemId: wiClean.id,
        provider: wrongVersionProvider,
      });
      assert.equal(wrongVerRes.generatedDraft.citationVerificationFailed, true);
      assert.equal(wrongVerRes.generatedDraft.content.includes('承诺折扣 30%'), false);

      // D. TOCTOU across await provider.generate(): connection revoked while model call is in flight
      store.saveWorkItemDraft({ workItemId: wiClean.id, content: '敏感旧草稿内容_MUST_NOT_LEAK' });
      const toctouProvider = {
        name: 'slow-toctou',
        model: 'slow-1',
        async generate() {
          // Revoke connection mid-flight while awaiting model response!
          store.updateConnectionStatus({ connectionId: 'conn_auth_mail', status: 'revoked', touchLastSyncedAt: false });
          return {
            jsonText: JSON.stringify({
              subject: 'Re: 方案讨论',
              body: '在撤权瞬间生成的回复正文',
              citations: [
                { sourceId: 'sv_auth_1', version: 1, quote: '请同步下阶段推进节奏，我们下周安排会议对齐。' },
              ],
              caveats: [],
              channelHint: 'email',
            }),
            usage: { inputTokens: 80, outputTokens: 60 },
            latencyMs: 10,
            model: 'slow-1',
          };
        },
      };

      const toctouRes = await generateReplyDraft({
        store,
        workItemId: wiClean.id,
        provider: toctouProvider,
        persist: true,
      });
      assert.equal(toctouRes.ok, false);
      assert.equal(toctouRes.statusCode, 403);
      assert.equal(toctouRes.error, 'no_authorized_evidence');
      assert.equal(toctouRes.generatedDraft, null);
      assert.equal(toctouRes.saved, false);
      assert.equal(toctouRes.existingDraft?.content ?? null, null);
      assert.equal(JSON.stringify(toctouRes).includes('敏感旧草稿内容_MUST_NOT_LEAK'), false);
    } finally {
      store.close();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. P0-5 & P1-1 · Saved Draft Redaction, Strict persist, Optimistic Concurrency & UI Guard
// ═════════════════════════════════════════════════════════════════════════════
test('P0-5 & P1-1: draft redaction on revocation/legacy, 403 redacts existingDraft, persist="false" does not save, 409 conflict & UI race guard', async () => {
  // Verify UI module syntax & race guard symbols
  await execFileAsync('node', ['--check', join(REPO_ROOT, 'src/server/ui/app.mjs')]);
  const uiSrc = await readFile(join(REPO_ROOT, 'src/server/ui/app.mjs'), 'utf8');
  assert.ok(uiSrc.includes('draftEditCounterByItem'));
  assert.ok(uiSrc.includes('const targetItemId = item.id'));
  assert.ok(uiSrc.includes('const startEditCount = state.evidence.draftEditCounterByItem.get(targetItemId) || 0'));

  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'p05.sqlite'), vaultDir: join(dir, 'vault') });
    const app = buildApp({ store, provider: createProvider('mock'), requireAuth: false });

    try {
      const ingA = await store.ingestSources({
        connection: { id: 'conn_a', channel: 'email', displayName: '邮箱 A' },
        sources: [
          {
            id: 'sv_a',
            nativeId: 'mail-a-1',
            channel: 'email',
            occurredAt: '2026-12-11T09:00:00+08:00',
            sender: { channel: 'email', nativeId: 'c@co.com', displayName: 'Client' },
            text: '来自邮箱 A 的报价讨论。',
          },
        ],
      });
      await store.ingestSources({
        connection: { id: 'conn_b', channel: 'feishu', displayName: '飞书 B' },
        sources: [
          {
            id: 'sv_b',
            nativeId: 'om_b_1',
            channel: 'feishu',
            occurredAt: '2026-12-11T09:30:00+08:00',
            sender: { channel: 'feishu', nativeId: 'ou_c', displayName: 'Client' },
            text: '来自飞书 B 的公开排期同步。',
          },
        ],
      });

      const wi = store.upsertWorkItem({
        publishKey: 'wi:p05:main',
        personId: ingA.sources[0].personId,
        status: 'published',
        title: '双来源草稿测试',
        summary: '报价与排期',
        candidate: { person: 'Client', nextStep: '回复排期' },
        citations: [
          { sourceVersionId: 'sv_a', quote: '来自邮箱 A 的报价讨论。' },
          { sourceVersionId: 'sv_b', quote: '来自飞书 B 的公开排期同步。' },
        ],
      });

      // 1. Save draft + optimistic concurrency check (expectedUpdatedAt & expectedRevision)
      const save1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        payload: { content: '第一版草稿内容', expectedUpdatedAt: null },
      });
      assert.equal(save1.statusCode, 200);
      const v1 = save1.json().draft;
      assert.equal(v1.revision, 1);
      assert.deepEqual([...v1.usedSourceIds].sort(), ['sv_a', 'sv_b']);

      // Stale expectedUpdatedAt -> 409 draft_conflict
      const staleTime = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        payload: { content: '冲突写入', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
      });
      assert.equal(staleTime.statusCode, 409);
      assert.equal(staleTime.json().error, 'draft_conflict');

      // Stale expectedRevision -> 409 draft_conflict
      const staleRev = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        payload: { content: '冲突写入2', expectedRevision: 99 },
      });
      assert.equal(staleRev.statusCode, 409);
      assert.equal(staleRev.json().error, 'draft_conflict');

      // Matching expectedUpdatedAt & expectedRevision -> 200 and revision increments to 2
      const save2 = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        payload: {
          content: '第二版用户手写草稿_KEEP_ME',
          expectedUpdatedAt: v1.updatedAt,
          expectedRevision: 1,
        },
      });
      assert.equal(save2.statusCode, 200);
      assert.equal(save2.json().draft.revision, 2);

      // 2. Strict persist parsing: persist: "false" (string!) MUST NOT persist!
      const genStringFalse = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/draft/generate`,
        payload: { persist: 'false', tone: 'concise' },
      });
      assert.equal(genStringFalse.statusCode, 200);
      assert.equal(genStringFalse.json().saved, false);
      const afterStringFalse = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wi.id}/draft` });
      assert.equal(afterStringFalse.json().draft.content, '第二版用户手写草稿_KEEP_ME');

      // 3. Revoke conn_a (one of usedSourceIds) even while conn_b remains active -> draft MUST be redacted!
      store.updateConnectionStatus({ connectionId: 'conn_a', status: 'revoked', touchLastSyncedAt: false });

      const getDraftRevoked = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wi.id}/draft` });
      assert.equal(getDraftRevoked.statusCode, 200);
      assert.equal(getDraftRevoked.json().draft.redacted, true);
      assert.equal(getDraftRevoked.json().draft.content, null);
      assert.equal(getDraftRevoked.body.includes('第二版用户手写草稿_KEEP_ME'), false);

      const getDetailRevoked = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wi.id}` });
      assert.equal(getDetailRevoked.statusCode, 200);
      assert.equal(getDetailRevoked.json().item.draft.redacted, true);
      assert.equal(getDetailRevoked.json().item.draft.content, null);

      // 4. On 403 no_authorized_evidence from draft/generate, existingDraft.content MUST NOT be returned
      const gen403 = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/draft/generate`,
        payload: { allowedSourceIds: [] },
      });
      assert.equal(gen403.statusCode, 403);
      assert.equal(gen403.json().error, 'no_authorized_evidence');
      assert.equal(gen403.json().existingDraft?.content ?? null, null);
      assert.equal(gen403.body.includes('第二版用户手写草稿_KEEP_ME'), false);

      // 5. Legacy draft (no work_item_draft_meta row) on item with revoked source -> redacted!
      store.db.prepare('DELETE FROM work_item_draft_meta WHERE work_item_id = ?').run(wi.id);
      const legacyRead = store.getWorkItemDraft(wi.id);
      assert.equal(legacyRead.draft.redacted, true);
      assert.equal(legacyRead.draft.content, null);
    } finally {
      await app.close();
      store.close();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. P0-6, P1-3, P1-4, P1-5 · Scheduler Scopes, Mixed Digests, Quiet Hours,
//    Relative Deadlines, DST Spring-Forward, Namespace & Atomic Delivery
// ═════════════════════════════════════════════════════════════════════════════
test('P0-6, P1-3, P1-4, P1-5: scope intersection, empty=deny-all, mixed-source digest safety, overnight quiet-hours deferral, relative deadlines, DST & atomic delivery', async () => {
  // 4a. DST spring-forward missing local time (2026-03-08 02:30 America/New_York jumps from 01:59:59 EST to 03:00:00 EDT)
  const dstUtc = localDateTimeToUtcMs(
    { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
    'America/New_York',
  );
  const dstParts = getLocalTimeParts(dstUtc, 'America/New_York');
  assert.equal(dstParts.dateKey, '2026-03-08');
  assert.equal(dstParts.hour, 3, 'DST spring-forward must advance to 03:00 EDT instead of jumping back to 01:30 EST');
  assert.equal(dstParts.minute, 0);
  assert.equal(dstUtc, Date.parse('2026-03-08T07:00:00.000Z'));

  // 4b. Relative deadline anchoring ("今天 14:00" & "明天 10:00")
  const anchorDay1 = Date.parse('2026-12-11T09:00:00+08:00');
  const dlToday = parseDeadlineInfo('今天 14:00', anchorDay1, 'Asia/Shanghai');
  const dlTomorrow = parseDeadlineInfo('明天 10:00', anchorDay1, 'Asia/Shanghai');
  assert.equal(dlToday.dateKey, '2026-12-11');
  assert.equal(dlToday.deadlineMs, Date.parse('2026-12-11T14:00:00+08:00'));
  assert.equal(dlTomorrow.dateKey, '2026-12-12');
  assert.equal(dlTomorrow.deadlineMs, Date.parse('2026-12-12T10:00:00+08:00'));

  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'sched-h1.sqlite'), vaultDir: join(dir, 'vault') });
    const sent = [];

    const notifier = createFeishuNotifier({
      store,
      approvedOpenIds: ['ou_owner_1', 'ou_owner_2'],
      allowedConnectionIds: ['conn_public'],
      allowedScopes: ['default'],
      instanceBaseUrl: 'https://briefdesk.internal',
      sendFeishuMessage: async (msg) => {
        sent.push(msg);
        return { ok: true, message_id: `om_h1_${sent.length}` };
      },
    });

    try {
      // Seed public source (anchored Dec 11 09:00) + secret connection source + revoked run source
      const ingPub = await store.ingestSources({
        connection: { id: 'conn_public', channel: 'email', displayName: '公开邮箱' },
        sources: [
          {
            id: 'sv_pub_1',
            nativeId: 'mail-pub-1',
            channel: 'email',
            occurredAt: '2026-12-11T09:00:00+08:00',
            allowedScope: 'default',
            sender: { channel: 'email', nativeId: 'pub@co.com', displayName: 'Public Contact' },
            text: '今天 14:00 前反馈公开方案。',
          },
        ],
        cursor: { scopeKey: 'INBOX', value: 'uid:1', coverageStatus: 'complete' },
      });
      await store.ingestSources({
        connection: { id: 'conn_secret', channel: 'wecom', displayName: '机密企微' },
        sources: [
          {
            id: 'sv_sec_1',
            nativeId: 'wc-sec-1',
            channel: 'wecom',
            occurredAt: '2026-12-11T09:05:00+08:00',
            allowedScope: 'default',
            sender: { channel: 'wecom', nativeId: 'wm_sec', displayName: 'Secret Contact' },
            text: 'SECRET_CONN_BODY_8888: 严禁推送到通知。',
          },
        ],
        cursor: { scopeKey: 'room_s', value: 'seq:1', coverageStatus: 'complete' },
      });

      // Item 1: public-only with relative deadline "今天 14:00" anchored to 2026-12-11
      const wiAnchored = store.upsertWorkItem({
        publishKey: 'wi:anchored:today',
        personId: ingPub.sources[0].personId,
        status: 'published',
        title: '公开方案确认',
        summary: '今天 14:00 前反馈',
        candidate: { nextStep: '发送公开方案', customerDeadline: '今天 14:00' },
        citations: [{ sourceVersionId: 'sv_pub_1', quote: '今天 14:00 前反馈公开方案。' }],
        nowMs: Date.parse('2026-12-11T09:00:00+08:00'),
      });

      // Item 2: mixed-source item citing sv_pub_1 but whose judgment_run also read sv_sec_1 (outside conn_public!)
      const wiMixedDigest = store.upsertWorkItem({
        publishKey: 'wi:mixed:digest',
        personId: ingPub.sources[0].personId,
        status: 'published',
        title: 'REWRITTEN_MIXED_TITLE_LEAK',
        summary: 'REWRITTEN_MIXED_SUMMARY_LEAK',
        candidate: { nextStep: 'REWRITTEN_MIXED_NEXT_LEAK' },
        citations: [{ sourceVersionId: 'sv_pub_1', quote: '今天 14:00 前反馈公开方案。' }],
        nowMs: Date.parse('2026-12-11T09:00:00+08:00'),
      });
      store.recordJudgmentRun({
        workItemId: wiMixedDigest.id,
        publishKey: 'wi:mixed:digest',
        pipeline: 'staged_tiered_review',
        finalStatus: 'published',
        evidenceVersions: [
          { id: 'sv_pub_1', version: 1 },
          { id: 'sv_sec_1', version: 1 },
        ],
        allowedSourceIds: ['sv_pub_1', 'sv_sec_1'],
      });

      // Item 3: purely from conn_secret (outside notifier policy)
      store.upsertWorkItem({
        publishKey: 'wi:secret:only',
        status: 'published',
        title: 'PURE_SECRET_ITEM_TITLE',
        summary: 'SECRET_CONN_BODY_8888',
        candidate: { nextStep: 'SECRET_CONN_BODY_8888', priority: 'high' },
        citations: [{ sourceVersionId: 'sv_sec_1', quote: 'SECRET_CONN_BODY_8888: 严禁推送到通知。' }],
      });

      // 4c. Empty allowlist = deny-all (NOT unrestricted!)
      upsertNotificationRule(store, {
        id: 'rule_deny_all',
        enabled: true,
        recipientOpenId: 'ou_owner_1',
        timezone: 'Asia/Shanghai',
        dailyBriefTime: '09:00',
        workdaysOnly: false,
        allowedConnectionIds: [],
      });
      const rDeny = await runNotificationSchedule({
        store,
        notifier,
        nowMs: Date.parse('2026-12-11T09:05:00+08:00'),
        dryRun: true,
        ruleIds: ['rule_deny_all'],
      });
      assert.equal(rDeny.digestsSent.length, 1);
      assert.equal(rDeny.digestsSent[0].summary.pendingAction, 0);
      assert.equal(rDeny.digestsSent[0].summary.dueToday, 0);
      assert.equal(rDeny.remindersSent.length, 0);

      // Disjoint intersection: notifier allows ['conn_public'], rule requests ['conn_secret'] -> empty intersection -> 0 items!
      upsertNotificationRule(store, {
        id: 'rule_disjoint',
        enabled: true,
        recipientOpenId: 'ou_owner_1',
        timezone: 'Asia/Shanghai',
        dailyBriefTime: '09:00',
        workdaysOnly: false,
        allowedConnectionIds: ['conn_secret'],
      });
      const rDisjoint = await runNotificationSchedule({
        store,
        notifier,
        nowMs: Date.parse('2026-12-11T09:05:00+08:00'),
        dryRun: true,
        ruleIds: ['rule_disjoint'],
      });
      assert.equal(rDisjoint.digestsSent[0].summary.pendingAction, 0);
      assert.equal(rDisjoint.digestsSent[0].summary.dueToday, 0);
      assert.equal(rDisjoint.digestsSent[0].fullDigestText.includes('PURE_SECRET_ITEM_TITLE'), false);

      // 4d. Overnight quiet hours deferral: dailyBriefTime 23:00 inside quiet 22:00-08:00
      upsertNotificationRule(store, {
        id: 'rule_overnight',
        enabled: true,
        recipientOpenId: 'ou_owner_1',
        timezone: 'Asia/Shanghai',
        dailyBriefTime: '23:00',
        workdaysOnly: true,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        instantPriorityLevels: ['high'],
        dueSoonMinutes: 120,
        includeOverdue: true,
      });

      // Friday 23:05 -> suppressed by quiet hours & deferred
      const fri2305 = Date.parse('2026-12-11T23:05:00+08:00');
      const rFriNight = await runNotificationSchedule({
        store,
        notifier,
        nowMs: fri2305,
        ruleIds: ['rule_overnight'],
      });
      assert.equal(rFriNight.digestsSent.length, 0);
      assert.ok(rFriNight.skippedQuietHours.some((s) => s.type === 'daily_brief' && s.deferred === true));
      assert.equal(sent.length, 0);

      // Saturday 08:05 (after quiet hours end) -> delivers deferred Friday 2026-12-11 digest!
      // ALSO checks:
      //  - wiAnchored ("今天 14:00" anchored to Dec 11) is OVERDUE on Dec 12 08:05 (did NOT drift +24h!)
      //  - wiMixedDigest NEVER leaks REWRITTEN_MIXED_TITLE_LEAK or SECRET_CONN_BODY_8888
      //  - PURE_SECRET_ITEM_TITLE is excluded by notifier intersection
      const sat0805 = Date.parse('2026-12-12T08:05:00+08:00');
      const rSatMorning = await runNotificationSchedule({
        store,
        notifier,
        nowMs: sat0805,
        ruleIds: ['rule_overnight'],
      });
      assert.equal(rSatMorning.digestsSent.length, 1);
      assert.equal(rSatMorning.digestsSent[0].dateKey, '2026-12-11');
      assert.equal(rSatMorning.digestsSent[0].deferred, true);
      assert.equal(rSatMorning.digestsSent[0].idempotencyKey, 'sched:digest:rule_overnight:ou_owner_1:2026-12-11');

      const allSentText = sent.map((m) => m.text).join('\n');
      assert.equal(allSentText.includes('REWRITTEN_MIXED_TITLE_LEAK'), false);
      assert.equal(allSentText.includes('REWRITTEN_MIXED_SUMMARY_LEAK'), false);
      assert.equal(allSentText.includes('REWRITTEN_MIXED_NEXT_LEAK'), false);
      assert.equal(allSentText.includes('PURE_SECRET_ITEM_TITLE'), false);
      assert.equal(allSentText.includes('SECRET_CONN_BODY_8888'), false);

      // Anchored "今天 14:00" from Dec 11 fired as overdue on Dec 12 08:05!
      assert.ok(rSatMorning.remindersSent.some((r) => r.workItemId === wiAnchored.id && r.triggerReason === 'overdue'));

      // Re-run at Saturday 08:20 -> deferred Friday digest is deduped cleanly
      const sentBeforeRepeat = sent.length;
      const rSatRepeat = await runNotificationSchedule({
        store,
        notifier,
        nowMs: Date.parse('2026-12-12T08:20:00+08:00'),
        ruleIds: ['rule_overnight'],
      });
      assert.equal(rSatRepeat.digestsSent.length, 0);
      assert.equal(rSatRepeat.remindersSent.length, 0);
      assert.equal(sent.length, sentBeforeRepeat);

      // 4e. Changing recipientOpenId changes idempotencyKey without 409 conflict
      upsertNotificationRule(store, {
        id: 'rule_overnight',
        enabled: true,
        recipientOpenId: 'ou_owner_2',
        timezone: 'Asia/Shanghai',
        dailyBriefTime: '08:00',
        workdaysOnly: false,
      });
      const rNewRecipient = await runNotificationSchedule({
        store,
        notifier,
        nowMs: Date.parse('2026-12-12T08:30:00+08:00'),
        ruleIds: ['rule_overnight'],
      });
      assert.equal(rNewRecipient.digestsSent.length, 1);
      assert.equal(rNewRecipient.digestsSent[0].idempotencyKey, 'sched:digest:rule_overnight:ou_owner_2:2026-12-12');
      assert.equal(rNewRecipient.errors.length, 0);

      // 4f. Manual API cannot hijack reserved sched: namespace
      const app = buildApp({ store, notifier, requireAuth: false });
      try {
        const hijack = await app.inject({
          method: 'POST',
          url: '/api/v1/notifications/send',
          payload: {
            idempotencyKey: 'sched:digest:fake:ou_owner_1:2026-12-20',
            recipientOpenId: 'ou_owner_1',
            title: 'hijack',
          },
        });
        assert.equal(hijack.statusCode, 400);
        assert.equal(hijack.json().error, 'reserved_scheduler_idempotency_namespace');
      } finally {
        await app.close();
      }

      // 4g. Atomic delivery claim prevents concurrent duplicate send, and 'delivered' is terminal
      let releaseFirstSend;
      const firstSendBlocker = new Promise((r) => {
        releaseFirstSend = r;
      });
      let slowCallCount = 0;
      const slowNotifier = createFeishuNotifier({
        store,
        approvedOpenIds: ['ou_owner_1'],
        sendFeishuMessage: async () => {
          slowCallCount += 1;
          await firstSendBlocker;
          return { ok: true, message_id: `om_atomic_${slowCallCount}` };
        },
      });

      const p1 = slowNotifier.send({
        idempotencyKey: 'atomic-race-key-1',
        recipientOpenId: 'ou_owner_1',
        title: 'Atomic test',
      });
      // Immediately fire concurrent 2nd call while p1 is still in flight
      const res2 = await slowNotifier.send({
        idempotencyKey: 'atomic-race-key-1',
        recipientOpenId: 'ou_owner_1',
        title: 'Atomic test',
      });
      assert.equal(res2.inFlight, true);
      assert.equal(res2.status, 'pending');
      assert.equal(slowCallCount, 1);

      releaseFirstSend();
      const res1 = await p1;
      assert.equal(res1.ok, true);
      assert.equal(res1.status, 'delivered');
      assert.equal(slowCallCount, 1);

      // Late 'unknown' or 'failed' MUST NOT overwrite terminal 'delivered' state!
      const afterLateUnknown = store.finalizeNotificationDelivery({
        idempotencyKey: 'atomic-race-key-1',
        status: 'unknown',
        lastError: 'late_timeout',
      });
      assert.equal(afterLateUnknown.status, 'delivered');
      assert.equal(afterLateUnknown.platformMessageId, 'om_atomic_1');
      assert.equal(afterLateUnknown.lastError, null);

      const afterLateFailed = store.finalizeNotificationDelivery({
        idempotencyKey: 'atomic-race-key-1',
        status: 'failed',
        lastError: 'late_400',
      });
      assert.equal(afterLateFailed.status, 'delivered');
      assert.equal(afterLateFailed.platformMessageId, 'om_atomic_1');
    } finally {
      store.close();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. P0-7 (Worker Atomicity) & P1-11 (Scheduler Explicit Disable)
// ═════════════════════════════════════════════════════════════════════════════
test('P0-7 & P1-11: worker publishes job+work_item+judgment_run in ONE atomic transaction & BRIEFDESK_SCHEDULER_ENABLED=false always disables scheduler', async () => {
  // 5a. P1-11 pure unit checks
  assert.equal(
    resolveSchedulerActivation({
      BRIEFDESK_NOTIFY_FEISHU_APP_ID: 'cli_test',
      BRIEFDESK_NOTIFY_FEISHU_APP_SECRET: 'sec_test',
      BRIEFDESK_SCHEDULER_ENABLED: 'false',
    }).schedulerActive,
    false,
  );
  assert.equal(
    resolveSchedulerActivation({
      BRIEFDESK_NOTIFY_FEISHU_APP_ID: 'cli_test',
      BRIEFDESK_NOTIFY_FEISHU_APP_SECRET: 'sec_test',
      BRIEFDESK_SCHEDULER_ENABLED: '0',
    }).schedulerActive,
    false,
  );
  assert.equal(
    resolveSchedulerActivation({
      BRIEFDESK_NOTIFY_FEISHU_APP_ID: 'cli_test',
      BRIEFDESK_NOTIFY_FEISHU_APP_SECRET: 'sec_test',
    }).schedulerActive,
    true,
  );

  assert.equal(resolveSchedulerActivation({ BRIEFDESK_SCHEDULER_ENABLED: 'true' }).schedulerActive, true);
  assert.equal(resolveSchedulerActivation({}).schedulerActive, false);

  // 5b. P0-7 atomic worker transaction rollback on simulated mid-publish crash
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'worker-atomic.sqlite');
    const vaultDir = join(dir, 'vault');
    const store = createStore({ dbPath, vaultDir });
    const provider = createProvider('mock');

    try {
      await store.ingestSources({
        connection: { id: 'conn_atom', channel: 'email', displayName: '原子测试邮箱' },
        project: { id: 'proj_atom', name: 'Project Atom' },
        sources: [
          {
            id: 'sv_atom_1',
            nativeId: 'mail-atom-1',
            channel: 'email',
            occurredAt: '2026-12-11T10:00:00+08:00',
            sender: { channel: 'email', nativeId: 'atom@co.com', displayName: 'Atom User' },
            text: '请确认原子事务提交测试方案。',
          },
        ],
      });

      // Simulate crash inside the publish transaction right before COMMIT
      await assert.rejects(
        () =>
          processNextJob({
            store,
            provider,
            reviewProvider: provider,
            workerId: 'worker-crash',
            nowMs: Date.now(),
            onBeforeCommit() {
              throw new Error('simulated_crash_after_work_item_before_commit');
            },
          }),
        /simulated_crash_after_work_item_before_commit/,
      );

      // Entire transaction MUST have rolled back: 0 work_items, 0 judgment_runs, 0 completed jobs!
      assert.equal(store.getStats().counts.workItems, 0);
      assert.equal(store.getStats().counts.judgmentRuns, 0);
      assert.equal(store.getStats().counts.jobsCompleted, 0);
      assert.equal(store.getStats().counts.jobsPending, 1);

      // Retry after retryDelayMs -> commits ALL THREE atomically!
      const okOutcome = await processNextJob({
        store,
        provider,
        reviewProvider: provider,
        workerId: 'worker-recover',
        nowMs: Date.now() + 10_000,
      });
      assert.equal(okOutcome.processed, true);
      assert.ok(okOutcome.workItem?.id);
      assert.ok(okOutcome.judgmentRun?.id);
      assert.equal(store.getStats().counts.workItems, 1);
      assert.equal(store.getStats().counts.judgmentRuns, 1);
      assert.equal(store.getStats().counts.jobsCompleted, 1);
    } finally {
      store.close();
    }

    // 5c. P1-11 live subprocess verification of worker-start.mjs with BRIEFDESK_SCHEDULER_ENABLED=false + Feishu creds
    const child = spawn(process.execPath, [join(REPO_ROOT, 'src/server/worker-start.mjs')], {
      env: {
        ...process.env,
        BRIEFDESK_DATA_DIR: join(dir, 'daemon-data'),
        BRIEFDESK_NOTIFY_FEISHU_APP_ID: 'cli_dummy_id',
        BRIEFDESK_NOTIFY_FEISHU_APP_SECRET: 'sec_dummy_secret',
        BRIEFDESK_SCHEDULER_ENABLED: 'false',
        BRIEFDESK_SYNC_INTERVAL_MS: '60000',
        BRIEFDESK_WORKER_POLL_MS: '60000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdout = await new Promise((resolveOut, rejectOut) => {
      let buf = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        rejectOut(new Error(`worker-start timed out; stdout=${buf}`));
      }, 8_000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('BriefDesk Worker/Collector 已启动')) {
          clearTimeout(timer);
          child.kill('SIGTERM');
          resolveOut(buf);
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        rejectOut(err);
      });
    });

    await new Promise((r) => child.once('exit', r));
    assert.ok(stdout.includes('scheduler=off'), `Expected scheduler=off in startup log, got: ${stdout}`);
  });
});
