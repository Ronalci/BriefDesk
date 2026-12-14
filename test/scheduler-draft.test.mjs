import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { createFeishuNotifier } from '../src/notify/feishu-notifier.mjs';
import {
  ensureSchedulerSchema,
  getLocalTimeParts,
  isInQuietHours,
  listDailyBriefRuns,
  listNotificationRules,
  localDateTimeToUtcMs,
  parseDeadlineInfo,
  runNotificationSchedule,
  upsertNotificationRule,
} from '../src/notify/scheduler.mjs';
import { DRAFT_DISCLAIMER, generateReplyDraft } from '../src/pipeline/draft.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-t2-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function createMockNotifierHarness(store, { approvedOpenIds = ['ou_owner_1'], now = () => Date.now() } = {}) {
  const sentMessages = [];
  const notifier = createFeishuNotifier({
    store,
    approvedOpenIds,
    instanceBaseUrl: 'https://briefdesk.internal',
    now,
    sendFeishuMessage: async (msg) => {
      sentMessages.push(msg);
      return { ok: true, message_id: `om_sched_${sentMessages.length}` };
    },
  });
  return { notifier, sentMessages };
}

test('Scheduler timezone, workday, deadline parsing & overnight quiet-hours logic', () => {
  // 2026-12-11 is a Friday. 01:30 UTC == 09:30 Asia/Shanghai (Fri), 20:30 America/New_York (Thu Dec 10)
  const fridayMorningUtc = Date.parse('2026-12-11T01:30:00Z');
  const shanghai = getLocalTimeParts(fridayMorningUtc, 'Asia/Shanghai');
  assert.equal(shanghai.dateKey, '2026-12-11');
  assert.equal(shanghai.weekday, 'Fri');
  assert.equal(shanghai.isWorkday, true);
  assert.equal(shanghai.hour, 9);
  assert.equal(shanghai.minute, 30);
  assert.equal(shanghai.minutesOfDay, 9 * 60 + 30);

  const newYork = getLocalTimeParts(fridayMorningUtc, 'America/New_York');
  assert.equal(newYork.dateKey, '2026-12-10');
  assert.equal(newYork.weekday, 'Thu');
  assert.equal(newYork.isWorkday, true);
  assert.equal(newYork.hour, 20);
  assert.equal(newYork.minute, 30);

  // Weekend check: 2026-12-12 09:30 Asia/Shanghai is Saturday
  const satShanghaiMs = localDateTimeToUtcMs(
    { year: 2026, month: 12, day: 12, hour: 9, minute: 30 },
    'Asia/Shanghai',
  );
  const satParts = getLocalTimeParts(satShanghaiMs, 'Asia/Shanghai');
  assert.equal(satParts.dateKey, '2026-12-12');
  assert.equal(satParts.weekday, 'Sat');
  assert.equal(satParts.isWorkday, false);

  // Overnight quiet hours: 22:00 -> 08:00
  assert.equal(isInQuietHours(21 * 60 + 59, '22:00', '08:00'), false);
  assert.equal(isInQuietHours(22 * 60, '22:00', '08:00'), true);
  assert.equal(isInQuietHours(23 * 60 + 45, '22:00', '08:00'), true);
  assert.equal(isInQuietHours(0, '22:00', '08:00'), true);
  assert.equal(isInQuietHours(7 * 60 + 59, '22:00', '08:00'), true);
  assert.equal(isInQuietHours(8 * 60, '22:00', '08:00'), false);
  assert.equal(isInQuietHours(14 * 60, '22:00', '08:00'), false);

  // Same-day quiet hours: 12:00 -> 13:30
  assert.equal(isInQuietHours(11 * 60 + 59, '12:00', '13:30'), false);
  assert.equal(isInQuietHours(12 * 60, '12:00', '13:30'), true);
  assert.equal(isInQuietHours(13 * 60 + 29, '12:00', '13:30'), true);
  assert.equal(isInQuietHours(13 * 60 + 30, '12:00', '13:30'), false);

  // Deadline parser handles ISO, local datetime, date-only, and Chinese "今天 HH:MM"
  const dlToday = parseDeadlineInfo('今天 14:30', fridayMorningUtc, 'Asia/Shanghai');
  assert.equal(dlToday.dateKey, '2026-12-11');
  assert.equal(dlToday.hasTime, true);
  assert.equal(dlToday.deadlineMs, Date.parse('2026-12-11T06:30:00Z'));

  const dlIso = parseDeadlineInfo('2026-12-11T10:00:00+08:00', fridayMorningUtc, 'Asia/Shanghai');
  assert.equal(dlIso.dateKey, '2026-12-11');
  assert.equal(dlIso.deadlineMs, Date.parse('2026-12-11T02:00:00Z'));
});

test('Daily brief digest: grouping, idempotency across retries/restarts, workday gating & coverage-gap disclosure', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'sched.sqlite'), vaultDir: join(dir, 'vault') });
    ensureSchedulerSchema(store.db);

    const { notifier, sentMessages } = createMockNotifierHarness(store);

    // Healthy connection, zero work items -> "本轮无新事项"
    store.upsertConnectionConfig({
      id: 'conn_outlook_ok',
      channel: 'email',
      displayName: 'Outlook 企业邮',
      status: 'active',
    });
    store.setSyncCursor({
      connectionId: 'conn_outlook_ok',
      scopeKey: 'INBOX',
      value: 'uid:10',
      coverageStatus: 'complete',
      connectionStatus: 'active',
    });

    upsertNotificationRule(store, {
      id: 'rule_morning',
      enabled: true,
      recipientOpenId: 'ou_owner_1',
      timezone: 'Asia/Shanghai',
      dailyBriefTime: '09:00',
      workdaysOnly: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
      instantPriorityLevels: ['high'],
      dueSoonMinutes: 120,
      includeOverdue: true,
    });

    // 1. Friday 08:30 (before 09:00) -> does NOT trigger daily brief
    const fri0830 = Date.parse('2026-12-11T08:30:00+08:00');
    const rBefore = await runNotificationSchedule({ store, notifier, nowMs: fri0830 });
    assert.equal(rBefore.evaluatedRules, 1);
    assert.equal(rBefore.digestsSent.length, 0);
    assert.equal(sentMessages.length, 0);

    // 2. Friday 09:05 -> triggers once with "本轮无新事项"
    const fri0905 = Date.parse('2026-12-11T09:05:00+08:00');
    const rEmptyOk = await runNotificationSchedule({ store, notifier, nowMs: fri0905 });
    assert.equal(rEmptyOk.digestsSent.length, 1);
    assert.equal(rEmptyOk.digestsSent[0].idempotencyKey, 'sched:digest:rule_morning:ou_owner_1:2026-12-11');
    assert.equal(rEmptyOk.digestsSent[0].summary.noNewItems, true);
    assert.equal(rEmptyOk.digestsSent[0].summary.hasCoverageGap, false);
    assert.ok(sentMessages[0].text.includes('本轮无新事项'));

    // 3. Re-running at Friday 09:30 (simulating worker restart/retry) -> idempotently skipped, ZERO duplicate sends
    const fri0930 = Date.parse('2026-12-11T09:30:00+08:00');
    const rRetry = await runNotificationSchedule({ store, notifier, nowMs: fri0930 });
    assert.equal(rRetry.digestsSent.length, 0);
    assert.equal(rRetry.skippedDedupe.length, 1);
    assert.equal(rRetry.skippedDedupe[0].idempotencyKey, 'sched:digest:rule_morning:ou_owner_1:2026-12-11');
    assert.equal(sentMessages.length, 1);

    // 4. Saturday 09:15 (workdaysOnly: true) -> skipped on weekend
    const sat0915 = Date.parse('2026-12-12T09:15:00+08:00');
    const rWeekend = await runNotificationSchedule({ store, notifier, nowMs: sat0915 });
    assert.equal(rWeekend.digestsSent.length, 0);
    assert.equal(sentMessages.length, 1);

    // 5. Add a broken/error connection while still having zero items -> Monday digest MUST disclose gap instead of "本轮无新事项"
    store.upsertConnectionConfig({
      id: 'conn_feishu_broken',
      channel: 'feishu',
      displayName: '飞书投研群',
      status: 'error',
    });
    const mon0900 = Date.parse('2026-12-14T09:00:00+08:00');
    const rEmptyGap = await runNotificationSchedule({ store, notifier, nowMs: mon0900 });
    assert.equal(rEmptyGap.digestsSent.length, 1);
    assert.equal(rEmptyGap.digestsSent[0].idempotencyKey, 'sched:digest:rule_morning:ou_owner_1:2026-12-14');
    assert.equal(rEmptyGap.digestsSent[0].summary.noNewItems, false);
    assert.equal(rEmptyGap.digestsSent[0].summary.hasCoverageGap, true);
    assert.equal(rEmptyGap.digestsSent[0].summary.coverageGaps.length, 1);
    assert.ok(sentMessages[1].text.includes('飞书投研群'));
    assert.ok(sentMessages[1].text.includes('未同步成功'));
    assert.equal(sentMessages[1].text.includes('本轮无新事项'), false);

    // 6. Seed 3 active work items across the 3 groups + 1 completed item (must be excluded) for Tuesday
    const ing = await store.ingestSources({
      connection: { id: 'conn_outlook_ok', channel: 'email', displayName: 'Outlook 企业邮' },
      project: { id: 'proj_alpha', name: 'Project Alpha' },
      sources: [
        {
          id: 'sv_alpha_1',
          nativeId: 'mail-alpha-1',
          channel: 'email',
          occurredAt: '2026-12-14T18:00:00+08:00',
          sender: { channel: 'email', nativeId: 'alice@alpha.com', displayName: 'Alice' },
          text: '请同步项目 Alpha 方案，周二 16:00 前反馈。',
        },
      ],
      cursor: { scopeKey: 'INBOX', value: 'uid:11', coverageStatus: 'complete' },
    });
    const personId = ing.sources[0].personId;

    store.upsertWorkItem({
      publishKey: 'wi:action',
      personId,
      projectId: 'proj_alpha',
      status: 'published',
      title: '准备 Alpha 结构说明',
      summary: '整理常规方案文档',
      candidate: { nextStep: '整理常规方案文档', customerDeadline: null },
      citations: [{ sourceVersionId: 'sv_alpha_1', quote: '请同步项目 Alpha 方案' }],
    });
    store.upsertWorkItem({
      publishKey: 'wi:due-today',
      personId,
      projectId: 'proj_alpha',
      status: 'published',
      title: '今日提交 Alpha 报价',
      summary: '下午四点前发送报价',
      candidate: { nextStep: '发送报价单', customerDeadline: '2026-12-15T16:00:00+08:00' },
      citations: [{ sourceVersionId: 'sv_alpha_1', quote: '周二 16:00 前反馈' }],
    });
    store.upsertWorkItem({
      publishKey: 'wi:pending-confirm',
      personId,
      projectId: 'proj_alpha',
      status: 'pending_verification',
      title: '核实 Alice 身份与历史回复',
      summary: '待核实已发送邮件',
      candidate: { nextStep: '核查已发送邮箱', unknowns: ['是否已发送初稿'] },
      citations: [{ sourceVersionId: 'sv_alpha_1', quote: '请同步项目 Alpha 方案' }],
    });
    store.upsertWorkItem({
      publishKey: 'wi:done-excluded',
      personId,
      projectId: 'proj_alpha',
      status: 'completed',
      title: '已完成旧事项',
      summary: '不应进入简报',
      candidate: { nextStep: '无' },
      citations: [{ sourceVersionId: 'sv_alpha_1', quote: '请同步项目 Alpha 方案' }],
    });

    const tue0910 = Date.parse('2026-12-15T09:10:00+08:00');
    const rGrouped = await runNotificationSchedule({ store, notifier, nowMs: tue0910 });
    assert.equal(rGrouped.digestsSent.length, 1);
    const digest = rGrouped.digestsSent[0];
    assert.equal(digest.summary.pendingAction, 1);
    assert.equal(digest.summary.dueToday, 1);
    assert.equal(digest.summary.pendingConfirmation, 1);
    assert.equal(digest.summary.hasCoverageGap, true);
    assert.ok(digest.fullDigestText.includes('待我处理'));
    assert.ok(digest.fullDigestText.includes('今日到期'));
    assert.ok(digest.fullDigestText.includes('待确认'));
    assert.equal(digest.fullDigestText.includes('已完成旧事项'), false);
    assert.ok(sentMessages[2].text.includes('待我处理 1 / 今日到期 1 / 待确认 1'));
    assert.ok(sentMessages[2].text.includes('飞书投研群'));

    store.close();
  });
});

test('daily brief history persists generation and coverage during Feishu failure, retries and restarts', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'brief-runs.sqlite');
    const vaultDir = join(dir, 'vault');
    const store = createStore({ dbPath, vaultDir });
    const app = buildApp({ store, requireAuth: true, adminKey: 'test-brief-admin' });
    const nowMs = Date.parse('2026-12-14T09:15:00+08:00');
    const rule = upsertNotificationRule(store, {
      id: 'brief-morning',
      timezone: 'Asia/Shanghai',
      recipientOpenId: 'ou_owner_1',
      dailyBriefTime: '09:00',
      allowedConnectionIds: ['approved-mail'],
    });
    const current = () => listDailyBriefRuns(store)[0];

    try {
      store.upsertConnectionConfig({ id: 'approved-mail', channel: 'email', status: 'error' });
      store.upsertConnectionConfig({ id: 'other-chat', channel: 'feishu', status: 'error' });
      await runNotificationSchedule({ store, dryRun: true, nowMs });
      assert.deepEqual(listDailyBriefRuns(store), []);

      const listConnections = store.listConnections;
      store.listConnections = () => { throw new Error('connection status unavailable'); };
      await runNotificationSchedule({ store, nowMs });
      assert.equal(current().generationStatus, 'failed');
      assert.equal(current().coverage, null);
      assert.equal(current().delivery.status, 'not_attempted');
      store.listConnections = listConnections;

      await runNotificationSchedule({ store, nowMs: nowMs + 100 });
      assert.equal(current().generationStatus, 'generated');
      assert.equal(current().coverage.sourceCount, 1);
      assert.deepEqual(current().coverage.gaps.map(({ connectionId }) => connectionId), ['approved-mail']);
      assert.equal(current().delivery.reason, 'notifier_not_configured');

      let attempts = 0;
      const notifier = createFeishuNotifier({
        store,
        approvedOpenIds: ['ou_owner_1'],
        now: () => nowMs,
        async sendFeishuMessage() {
          attempts += 1;
          if (attempts <= 3) assert.equal(current().delivery.status, 'pending');
          if (attempts === 1) return { ok: false, status: 400, definiteFailure: true };
          if (attempts === 2) return { ok: false, status: 503, uncertain: true };
          return { message_id: 'om_brief_ok' };
        },
      });
      await runNotificationSchedule({ store, notifier, nowMs: nowMs + 200 });
      assert.equal(current().delivery.status, 'failed');
      store.setSyncCursor({
        connectionId: 'approved-mail', scopeKey: 'inbox', value: 'id:1',
        coverageStatus: 'complete', connectionStatus: 'active', nowMs: nowMs + 250,
      });
      assert.equal(current().coverage.gaps.length, 1, 'coverage is a persisted generation snapshot');
      await runNotificationSchedule({ store, notifier, nowMs: nowMs + 300 });
      assert.equal(current().delivery.status, 'unknown');
      assert.equal(current().delivery.attempts, 2);
      assert.deepEqual(current().coverage.gaps, []);
      assert.equal(current().recordedAt, new Date(nowMs + 300).toISOString());
      await runNotificationSchedule({ store, notifier, nowMs: nowMs + 400 });
      assert.equal(attempts, 2, 'an uncertain receipt is not automatically sent again');
      const delivery = store.getNotificationByKey(current().id);
      await notifier.send({
        idempotencyKey: delivery.idempotencyKey,
        recipientOpenId: delivery.recipientOpenId,
        ruleKey: delivery.ruleKey,
        nowMs: nowMs + 500,
      });
      assert.equal(current().delivery.status, 'delivered');
      assert.equal(current().delivery.attempts, 3);
      assert.equal(listDailyBriefRuns(store).length, 1);

      await notifier.send({
        idempotencyKey: 'sched:digest:brief-morning:ou_owner_1:2026-12-11',
        recipientOpenId: 'ou_owner_1',
        ruleKey: 'daily_brief:' + rule.id,
        title: 'Older digest',
        nowMs: nowMs - 3 * 86400000,
      });
      assert.equal(listDailyBriefRuns(store)[1].generationStatus, 'unrecorded');
      assert.equal(listDailyBriefRuns(store)[1].coverage, null);

      const url = '/api/v1/brief-runs?limit=1';
      assert.equal((await app.inject({ url })).statusCode, 401);
      const response = await app.inject({ url, headers: { 'x-briefdesk-admin-key': 'test-brief-admin' } });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().runs, [current()]);
      const reopened = createStore({ dbPath, vaultDir });
      try {
        assert.deepEqual(listDailyBriefRuns(reopened, { limit: 1 }), [current()]);
      } finally {
        reopened.close();
      }
    } finally {
      await app.close();
      store.close();
    }
  });
});

test('Instant reminders: high priority, due soon, overdue, quiet hours deferral & dedupe', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'instant.sqlite'), vaultDir: join(dir, 'vault') });
    const { notifier, sentMessages } = createMockNotifierHarness(store);

    const ing = await store.ingestSources({
      connection: { id: 'conn_mail', channel: 'email', displayName: '企业邮箱' },
      project: { id: 'proj_beta', name: 'Project Beta' },
      sources: [
        {
          id: 'sv_beta_1',
          nativeId: 'mail-beta-1',
          channel: 'email',
          occurredAt: '2026-12-11T09:00:00+08:00',
          sender: { channel: 'email', nativeId: 'vip@beta.com', displayName: 'VIP Client' },
          text: '请务必跟进 Beta 关键节点。',
        },
      ],
      cursor: { scopeKey: 'INBOX', value: 'uid:1', coverageStatus: 'complete' },
    });
    const vipPersonId = ing.sources[0].personId;
    store.db.prepare(`UPDATE person SET priority = 'high' WHERE id = ?`).run(vipPersonId);

    const ingNormal = await store.ingestSources({
      connection: { id: 'conn_mail', channel: 'email', displayName: '企业邮箱' },
      project: { id: 'proj_beta', name: 'Project Beta' },
      sources: [
        {
          id: 'sv_beta_2',
          nativeId: 'mail-beta-2',
          channel: 'email',
          occurredAt: '2026-12-11T09:10:00+08:00',
          sender: { channel: 'email', nativeId: 'norm@beta.com', displayName: 'Normal Contact' },
          text: '请按时确认审批单。',
        },
      ],
      cursor: { scopeKey: 'INBOX', value: 'uid:2', coverageStatus: 'complete' },
    });
    const normalPersonId = ingNormal.sources[0].personId;

    // 1. High-priority item (via person.priority = 'high')
    const wiHigh = store.upsertWorkItem({
      publishKey: 'wi:inst:high',
      personId: vipPersonId,
      projectId: 'proj_beta',
      status: 'published',
      title: 'VIP 客户紧急反馈',
      summary: '高优客户询问条款',
      candidate: { nextStep: '立即回复 VIP 客户' },
      citations: [{ sourceVersionId: 'sv_beta_1', quote: '请务必跟进 Beta 关键节点。' }],
    });

    // 2. Due-soon item (due at 15:30, evaluated at 14:00 -> 90m <= 120m)
    const wiDueSoon = store.upsertWorkItem({
      publishKey: 'wi:inst:soon',
      personId: normalPersonId,
      projectId: 'proj_beta',
      status: 'published',
      title: '审批单临近截止',
      summary: '今天 15:30 截止',
      candidate: { nextStep: '提交审批确认', customerDeadline: '2026-12-11T15:30:00+08:00' },
      citations: [{ sourceVersionId: 'sv_beta_2', quote: '请按时确认审批单。' }],
    });

    // 3. Overdue item (due at 11:00, evaluated at 14:00)
    const wiOverdue = store.upsertWorkItem({
      publishKey: 'wi:inst:overdue',
      personId: normalPersonId,
      projectId: 'proj_beta',
      status: 'published',
      title: '已逾期合同复核',
      summary: '上午 11:00 截止',
      candidate: { nextStep: '补发合同复核意见', customerDeadline: '2026-12-11T11:00:00+08:00' },
      citations: [{ sourceVersionId: 'sv_beta_2', quote: '请按时确认审批单。' }],
    });

    // 4. Muted & completed high-priority items (MUST NOT trigger)
    store.upsertWorkItem({
      publishKey: 'wi:inst:muted',
      personId: vipPersonId,
      projectId: 'proj_beta',
      status: 'muted',
      title: '已静音高优事项',
      summary: '不应触发',
      candidate: { nextStep: '静音' },
      citations: [{ sourceVersionId: 'sv_beta_1', quote: '请务必跟进 Beta 关键节点。' }],
    });
    store.upsertWorkItem({
      publishKey: 'wi:inst:completed',
      personId: vipPersonId,
      projectId: 'proj_beta',
      status: 'completed',
      title: '已完成逾期事项',
      summary: '不应触发',
      candidate: { nextStep: '已完成', customerDeadline: '2026-12-10T11:00:00+08:00' },
      citations: [{ sourceVersionId: 'sv_beta_1', quote: '请务必跟进 Beta 关键节点。' }],
    });

    upsertNotificationRule(store, {
      id: 'rule_instant',
      enabled: true,
      recipientOpenId: 'ou_owner_1',
      timezone: 'Asia/Shanghai',
      dailyBriefTime: null,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
      instantPriorityLevels: ['high'],
      dueSoonMinutes: 120,
      includeOverdue: true,
    });

    // A. Quiet hours (23:15 Asia/Shanghai) -> all 3 reminders deferred, 0 sent
    const quietNight = Date.parse('2026-12-11T23:15:00+08:00');
    const rQuiet = await runNotificationSchedule({ store, notifier, nowMs: quietNight });
    assert.equal(rQuiet.remindersSent.length, 0);
    assert.equal(rQuiet.skippedQuietHours.length, 3);
    assert.equal(sentMessages.length, 0);

    // B. Active hours (14:00 Asia/Shanghai) -> all 3 instant reminders fire with exact deterministic keys
    const activeAfternoon = Date.parse('2026-12-11T14:00:00+08:00');
    const rActive = await runNotificationSchedule({ store, notifier, nowMs: activeAfternoon });
    assert.equal(rActive.remindersSent.length, 3);
    assert.equal(rActive.errors.length, 0);

    const byItem = new Map(rActive.remindersSent.map((r) => [r.workItemId, r]));
    assert.equal(byItem.get(wiHigh.id).triggerReason, 'high_priority');
    assert.equal(byItem.get(wiHigh.id).idempotencyKey, `sched:instant:rule_instant:ou_owner_1:${wiHigh.id}:high_priority:2026-12-11`);
    assert.equal(byItem.get(wiDueSoon.id).triggerReason, 'due_soon');
    assert.equal(byItem.get(wiDueSoon.id).idempotencyKey, `sched:instant:rule_instant:ou_owner_1:${wiDueSoon.id}:due_soon:2026-12-11`);
    assert.equal(byItem.get(wiOverdue.id).triggerReason, 'overdue');
    assert.equal(byItem.get(wiOverdue.id).idempotencyKey, `sched:instant:rule_instant:ou_owner_1:${wiOverdue.id}:overdue:2026-12-11`);

    // C. Re-running 10 minutes later -> all 3 deduped, 0 new messages
    const rRepeat = await runNotificationSchedule({ store, notifier, nowMs: activeAfternoon + 10 * 60_000 });
    assert.equal(rRepeat.remindersSent.length, 0);
    assert.equal(rRepeat.skippedDedupe.length, 3);
    assert.equal(sentMessages.length, 3);

    store.close();
  });
});

test('AI reply draft generation: happy path, non-destructive preservation of user draft & strict confidentiality boundary', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'draft.sqlite'), vaultDir: join(dir, 'vault') });
    const mockProvider = createProvider('mock');

    const authIng = await store.ingestSources({
      connection: { id: 'conn_email_auth', channel: 'email', displayName: 'Outlook 企业邮' },
      project: { id: 'proj_cobalt', name: 'Project Cobalt' },
      sources: [
        {
          id: 'sv_cobalt_auth',
          nativeId: 'mail-cobalt-1',
          channel: 'email',
          occurredAt: '2026-12-11T09:00:00+08:00',
          allowedScope: 'default',
          sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
          metadata: { subject: 'Cobalt 结构方案比较' },
          text: '希望比较溢价与票息结构，期待本周收到初版分析。',
        },
      ],
      cursor: { scopeKey: 'INBOX', value: 'uid:100', coverageStatus: 'complete' },
    });
    const personId = authIng.sources[0].personId;

    // Add a revoked source whose secret text must NEVER reach the model or the draft
    await store.ingestSources({
      connection: { id: 'conn_wecom_revoked', channel: 'wecom', displayName: '已撤权企微' },
      project: { id: 'proj_cobalt', name: 'Project Cobalt' },
      sources: [
        {
          id: 'sv_cobalt_revoked',
          nativeId: 'wc-secret-99',
          channel: 'wecom',
          occurredAt: '2026-12-11T09:30:00+08:00',
          allowedScope: 'default',
          sender: { channel: 'wecom', nativeId: 'wm_colin', displayName: 'Colin' },
          text: 'TOP_SECRET_FLOOR_PRICE_7777: 内部底价 7777 万严禁外泄。',
        },
      ],
      cursor: { scopeKey: 'room_secret', value: 'seq:1', coverageStatus: 'gap' },
    });
    store.updateConnectionStatus({ connectionId: 'conn_wecom_revoked', status: 'revoked', touchLastSyncedAt: false });

    const wiMixed = store.upsertWorkItem({
      publishKey: 'wi:draft:mixed',
      personId,
      projectId: 'proj_cobalt',
      status: 'published',
      title: '回复 Colin Cobalt 结构方案',
      summary: '需要比较溢价与票息；包含 TOP_SECRET_FLOOR_PRICE_7777: 内部底价 7777 万严禁外泄。',
      candidate: {
        person: 'Colin Ryan',
        project: 'Project Cobalt',
        recommendation: '先同步下行保护与票息结构框架',
        strategy: '附溢价与票息对照表',
        nextStep: '发送初版结构说明',
        unknowns: ['尚未确认是否已回信'],
      },
      citations: [
        { sourceVersionId: 'sv_cobalt_auth', quote: '希望比较溢价与票息结构，期待本周收到初版分析。' },
        { sourceVersionId: 'sv_cobalt_revoked', quote: 'TOP_SECRET_FLOOR_PRICE_7777: 内部底价 7777 万严禁外泄。' },
      ],
    });

    // Save an existing user-edited draft BEFORE invoking AI draft generation
    const manualText = 'Colin 您好，这是我手写编辑中的草稿，尚未完成。';
    store.saveWorkItemDraft({
      workItemId: wiMixed.id,
      content: manualText,
      updatedBy: 'user-mac',
    });

    // 1. Happy path with mock provider & persist=false -> preserves user's manual draft!
    const resMock = await generateReplyDraft({
      store,
      workItemId: wiMixed.id,
      provider: mockProvider,
      tone: 'professional',
      instruction: '强调周五前提供详细测算表',
      persist: false,
    });
    assert.equal(resMock.ok, true);
    assert.equal(resMock.saved, false);
    assert.equal(resMock.preservedExistingDraft, true);
    assert.equal(resMock.existingDraft.content, manualText);
    assert.ok(resMock.generatedDraft.content.includes('Colin Ryan'));
    assert.ok(resMock.generatedDraft.content.includes('强调周五前提供详细测算表'));
    assert.equal(resMock.generatedDraft.disclaimer, DRAFT_DISCLAIMER);
    assert.deepEqual(resMock.generatedDraft.citationIds, ['sv_cobalt_auth']);
    assert.equal(resMock.generatedDraft.blockedEvidenceCount, 1);
    assert.equal(resMock.generatedDraft.content.includes('TOP_SECRET_FLOOR_PRICE_7777'), false);
    assert.equal(resMock.generatedDraft.content.includes('7777'), false);

    // Verify DB draft was NOT overwritten
    const dbDraftAfter = store.getWorkItemDraft(wiMixed.id);
    assert.equal(dbDraftAfter.draft.content, manualText);

    // 2. Custom provider test: verify revoked source NEVER enters provider.generate(evidence/context),
    //    AND if model attempts to hallucinate a blocked fragment or unauthorized citation, it is scrubbed!
    let capturedPrompt = null;
    const spyProvider = {
      name: 'custom-llm',
      model: 'test-model',
      async generate(args) {
        capturedPrompt = args;
        const payload = {
          subject: 'Re: Cobalt 结构方案比较',
          body: '您好 Colin，已收到关于溢价与票息的沟通。误引用 TOP_SECRET_FLOOR_PRICE_7777 片段。我们本周内提供初版。',
          citations: [
            { sourceId: 'sv_cobalt_auth', version: 1, quote: '希望比较溢价与票息结构，期待本周收到初版分析。' },
            { sourceId: 'sv_cobalt_revoked', version: 1, quote: 'TOP_SECRET_FLOOR_PRICE_7777' },
          ],
          caveats: ['待确认历史回复状态'],
          channelHint: 'email',
        };
        const jsonText = JSON.stringify(payload);
        return { rawText: jsonText, jsonText, usage: { inputTokens: 200, outputTokens: 120 }, latencyMs: 12, model: 'test-model' };
      },
    };

    const resSpy = await generateReplyDraft({
      store,
      workItemId: wiMixed.id,
      provider: spyProvider,
      tone: 'concise',
      persist: true,
      updatedBy: 'user-confirmed-ai',
    });
    assert.equal(resSpy.ok, true);
    assert.equal(resSpy.saved, true);
    assert.equal(resSpy.existingDraft.content, manualText);
    // Input boundary check: provider ONLY received authorized evidence & scrubbed context
    assert.equal(capturedPrompt.stage, 'draft');
    assert.deepEqual(capturedPrompt.evidence.map((e) => e.sourceId), ['sv_cobalt_auth']);
    assert.equal(JSON.stringify(capturedPrompt).includes('TOP_SECRET_FLOOR_PRICE_7777'), false);
    // Output boundary check: leaked fragment redacted & unauthorized citation stripped
    assert.equal(resSpy.generatedDraft.leakedFragmentsRedacted, true);
    assert.equal(resSpy.generatedDraft.content.includes('TOP_SECRET_FLOOR_PRICE_7777'), false);
    assert.deepEqual(resSpy.generatedDraft.citationIds, ['sv_cobalt_auth']);
    // Persist=true updated DB draft
    const dbDraftSaved = store.getWorkItemDraft(wiMixed.id);
    assert.equal(dbDraftSaved.draft.content, resSpy.generatedDraft.content);
    assert.equal(dbDraftSaved.draft.updatedBy, 'user-confirmed-ai');

    // 3. Zero authorized evidence (only revoked source OR retracted source) -> refuses gracefully without calling provider
    const wiRevokedOnly = store.upsertWorkItem({
      publishKey: 'wi:draft:revoked-only',
      personId,
      projectId: 'proj_cobalt',
      status: 'pending_verification',
      title: '纯撤权来源事项',
      summary: '全部来源已撤权',
      candidate: { person: 'Colin Ryan', nextStep: '核实权限' },
      citations: [{ sourceVersionId: 'sv_cobalt_revoked', quote: 'TOP_SECRET_FLOOR_PRICE_7777' }],
    });
    let providerCalled = false;
    const guardProvider = {
      name: 'guard',
      model: 'guard-1',
      async generate() {
        providerCalled = true;
        throw new Error('Should not be called when zero authorized evidence');
      },
    };

    const resDenied = await generateReplyDraft({
      store,
      workItemId: wiRevokedOnly.id,
      provider: guardProvider,
    });
    assert.equal(resDenied.ok, false);
    assert.equal(resDenied.error, 'no_authorized_evidence');
    assert.equal(resDenied.saved, false);
    assert.equal(providerCalled, false);

    // Also test retracted source -> zero authorized evidence -> draft content redacted on read!
    store.retractSource({ connectionId: 'conn_email_auth', nativeId: 'mail-cobalt-1' });
    const resRetracted = await generateReplyDraft({
      store,
      workItemId: wiMixed.id,
      provider: guardProvider,
    });
    assert.equal(resRetracted.ok, false);
    assert.equal(resRetracted.error, 'no_authorized_evidence');
    assert.equal(resRetracted.existingDraft?.content ?? null, null);
    assert.equal(providerCalled, false);
    // Hardened P0-5: saved draft content is redacted on read once zero authorized sources remain
    const redactedRead = store.getWorkItemDraft(wiMixed.id);
    assert.equal(redactedRead.exists, true);
    assert.equal(redactedRead.draft.redacted, true);
    assert.equal(redactedRead.draft.content, null);

    store.close();
  });
});

test('HTTP route integration: auth guard, notification rules CRUD, run-schedule & AI draft generate endpoints', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'http.sqlite'), vaultDir: join(dir, 'vault') });
    const { notifier, sentMessages } = createMockNotifierHarness(store, {
      approvedOpenIds: ['ou_api_owner'],
    });

    const ing = await store.ingestSources({
      connection: { id: 'conn_api_mail', channel: 'email', displayName: '主邮箱' },
      project: { id: 'proj_api', name: 'Project API' },
      sources: [
        {
          id: 'sv_api_1',
          nativeId: 'mail-api-1',
          channel: 'email',
          occurredAt: '2026-12-11T08:00:00+08:00',
          sender: { channel: 'email', nativeId: 'bob@client.com', displayName: 'Bob' },
          metadata: { subject: '合同条款确认' },
          text: '请在今天 10:30 前确认最终条款。',
        },
      ],
      cursor: { scopeKey: 'INBOX', value: 'uid:9', coverageStatus: 'complete' },
    });
    const wi = store.upsertWorkItem({
      publishKey: 'wi:http:1',
      personId: ing.sources[0].personId,
      projectId: 'proj_api',
      status: 'published',
      title: '确认 Bob 合同条款',
      summary: '今日上午 10:30 截止',
      candidate: {
        person: 'Bob',
        project: 'Project API',
        nextStep: '复核并回复条款确认',
        customerDeadline: '2026-12-11T10:30:00+08:00',
      },
      citations: [{ sourceVersionId: 'sv_api_1', quote: '请在今天 10:30 前确认最终条款。' }],
    });

    const app = buildApp({
      store,
      notifier,
      provider: createProvider('mock'),
      requireAuth: true,
      adminKey: 'admin-t2-secret',
    });

    try {
      // 1. Auth middleware must protect all 4 new routes
      for (const req of [
        { method: 'GET', url: '/api/v1/notification-rules' },
        { method: 'PUT', url: '/api/v1/notification-rules', payload: { recipientOpenId: 'ou_api_owner' } },
        { method: 'POST', url: '/api/v1/notifications/run-schedule', payload: { dryRun: true } },
        { method: 'POST', url: `/api/v1/work-items/${wi.id}/draft/generate`, payload: {} },
      ]) {
        const unauth = await app.inject(req);
        assert.equal(unauth.statusCode, 401, `Expected 401 for ${req.method} ${req.url}`);
      }

      const pair = store.createPairingCode({ deviceName: 'T2 Console' });
      const sess = store.exchangePairingCode({ code: pair.code, deviceName: 'T2 Console', platform: 'web' });
      const headers = { authorization: `Bearer ${sess.token}` };

      // 2. PUT & GET /api/v1/notification-rules
      const putRule = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers,
        payload: {
          id: 'rule_api_daily',
          enabled: true,
          recipientOpenId: 'ou_api_owner',
          timezone: 'Asia/Shanghai',
          dailyBriefTime: '09:00',
          workdaysOnly: true,
          quietHoursStart: '22:00',
          quietHoursEnd: '08:00',
          dueSoonMinutes: 120,
          includeOverdue: true,
        },
      });
      assert.equal(putRule.statusCode, 200);
      assert.equal(putRule.json().ok, true);
      assert.equal(putRule.json().rule.id, 'rule_api_daily');

      const getRules = await app.inject({
        method: 'GET',
        url: '/api/v1/notification-rules',
        headers,
      });
      assert.equal(getRules.statusCode, 200);
      assert.equal(getRules.json().rules.length, 1);
      assert.equal(listNotificationRules(store).length, 1);

      // Invalid timezone should return 400
      const badRule = await app.inject({
        method: 'PUT',
        url: '/api/v1/notification-rules',
        headers,
        payload: { recipientOpenId: 'ou_api_owner', timezone: 'Mars/Olympus' },
      });
      assert.equal(badRule.statusCode, 400);

      // 3. POST /api/v1/notifications/run-schedule (dryRun then real run then idempotent replay)
      const fri0915 = Date.parse('2026-12-11T09:15:00+08:00');
      const dryRunRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/run-schedule',
        headers,
        payload: { nowMs: fri0915, dryRun: true },
      });
      assert.equal(dryRunRes.statusCode, 200);
      assert.equal(dryRunRes.json().dryRun, true);
      assert.equal(dryRunRes.json().digestsSent.length, 1);
      assert.equal(dryRunRes.json().remindersSent.length, 1);
      assert.equal(sentMessages.length, 0);

      const liveRunRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/run-schedule',
        headers,
        payload: { nowMs: fri0915, dryRun: false },
      });
      assert.equal(liveRunRes.statusCode, 200);
      assert.equal(liveRunRes.json().digestsSent.length, 1);
      assert.equal(liveRunRes.json().remindersSent.length, 1);
      assert.equal(sentMessages.length, 2);

      // 4. POST /api/v1/work-items/:id/draft/generate
      await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        headers,
        payload: { content: '用户手写草稿 v1' },
      });

      const genPreview = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/draft/generate`,
        headers,
        payload: { tone: 'friendly', instruction: '补充上午10点电话沟通建议', persist: false },
      });
      assert.equal(genPreview.statusCode, 200);
      const genBody = genPreview.json();
      assert.equal(genBody.ok, true);
      assert.equal(genBody.saved, false);
      assert.equal(genBody.existingDraft.content, '用户手写草稿 v1');
      assert.ok(genBody.generatedDraft.content.includes('补充上午10点电话沟通建议'));
      assert.deepEqual(genBody.generatedDraft.citationIds, ['sv_api_1']);
      assert.equal(genBody.generatedDraft.disclaimer, DRAFT_DISCLAIMER);

      // Missing work item -> 404
      const missingRes = await app.inject({
        method: 'POST',
        url: '/api/v1/work-items/wi_nonexistent/draft/generate',
        headers,
        payload: {},
      });
      assert.equal(missingRes.statusCode, 404);

      // Empty allowedSourceIds exclusion -> 403 no_authorized_evidence
      const blockedRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/draft/generate`,
        headers,
        payload: { allowedSourceIds: ['sv_other_only'] },
      });
      assert.equal(blockedRes.statusCode, 403);
      assert.equal(blockedRes.json().error, 'no_authorized_evidence');
    } finally {
      await app.close();
      store.close();
    }
  });
});
