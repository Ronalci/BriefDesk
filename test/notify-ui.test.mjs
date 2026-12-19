import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createStore } from '../src/db/store.mjs';
import { buildInstanceWorkItemUrl, createFeishuNotifier, derivePlatformUuid } from '../src/notify/feishu-notifier.mjs';
import { buildApp } from '../src/server/app.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m7-ui-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedBriefFixture(store) {
  store.db.prepare(
    `INSERT INTO organization (id, name, domains_json, aliases_json) VALUES (?, ?, ?, ?)`,
  ).run('org_cobalt', 'Cobalt Capital', '["cobalt.com"]', '[]');

  const emailRes = await store.ingestSources({
    connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮' },
    project: { id: 'proj_cobalt', name: 'Project Cobalt' },
    sources: [
      {
        id: 'sv_auth_email',
        nativeId: 'mail-cobalt-auth-1',
        channel: 'email',
        occurredAt: '2026-06-01T09:30:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'colin@cobalt.com',
          displayName: 'Colin Ryan',
          attrs: [{ type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'signature' }],
        },
        metadata: { subject: 'Cobalt 结构方案讨论' },
        text: '希望比较溢价与票息，期待本周初版方案。原始邮件正文绝密附录：INTERNAL_MARGIN_99123。',
      },
    ],
    cursor: { scopeKey: 'INBOX', value: 'uid:50', coverageStatus: 'complete' },
  });

  const personId = emailRes.sources[0].personId;

  // Ingest a second source from a connection that will be revoked (must NEVER leak in notifications or UI)
  await store.ingestSources({
    connection: { id: 'conn_wecom_revoked', channel: 'wecom', displayName: '已撤权企微群' },
    project: { id: 'proj_cobalt', name: 'Project Cobalt' },
    sources: [
      {
        id: 'sv_revoked_wecom',
        nativeId: 'wc-secret-1',
        channel: 'wecom',
        occurredAt: '2026-06-02T10:00:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'wecom',
          nativeId: 'wm_colin',
          displayName: 'Colin WeCom',
          attrs: [{ type: 'email', normValue: 'colin@cobalt.com', rawValue: 'colin@cobalt.com', authority: 'authoritative', source: 'wecom_dir' }],
        },
        text: 'SECRET_REVOKED_BODY_TOKEN: 未授权撤权底价 8888 万切勿外泄。',
      },
    ],
    cursor: { scopeKey: 'room_1', value: 'seq:9', coverageStatus: 'gap' },
  });
  store.updateConnectionStatus({ connectionId: 'conn_wecom_revoked', status: 'revoked', touchLastSyncedAt: false });

  // Also ingest an unlinked Feishu identity to create an identity suggestion for UI confirmation panel
  const feishuRes = await store.ingestSources({
    connection: { id: 'conn_feishu', channel: 'feishu', tenantKey: 't1', displayName: 'Cobalt 内部群' },
    project: { id: 'proj_cobalt', name: 'Project Cobalt' },
    sources: [
      {
        id: 'sv_feishu_colin',
        nativeId: 'om_colin_chat_1',
        channel: 'feishu',
        occurredAt: '2026-06-04T15:10:00+08:00',
        sender: {
          channel: 'feishu',
          tenantKey: 't1',
          nativeId: 'ou_colin_chat',
          displayName: 'Colin Ryan',
        },
        text: 'Any update on the Cobalt structure analysis?',
      },
    ],
    cursor: { scopeKey: 'oc_cobalt', value: 'ts:1780557000', coverageStatus: 'partial' },
  });

  store.suggestIdentityLink({
    identityId: feishuRes.sources[0].senderIdentityId,
    personId,
    method: 'score',
    score: 8.5,
    evidence: {
      recallReasons: ['姓名完全匹配 Colin Ryan', '共同参与 Project Cobalt'],
      breakdown: [{ rule: 'name_exact', weight: 6 }, { rule: 'shared_project', weight: 2.5 }],
    },
  });

  store.db.prepare(`UPDATE project SET organization_id = ? WHERE id = ?`).run('org_cobalt', 'proj_cobalt');

  const workItem = store.upsertWorkItem({
    publishKey: 'wi:cobalt:notify-ui',
    personId,
    projectId: 'proj_cobalt',
    status: 'published',
    title: '跟进 Colin Cobalt 结构分析',
    summary: '核对回复状态并说明下行保护；包含 SECRET_REVOKED_BODY_TOKEN: 未授权撤权底价 8888 万切勿外泄。',
    candidate: {
      title: '跟进 Colin Cobalt 结构分析',
      person: 'Colin Ryan',
      project: 'Project Cobalt',
      recommendation: '优先查 Outlook 已发送邮件并回复 Colin',
      strategy: '先说明下行保护，再补溢价与票息对照',
      nextStep: '查看已发送邮件后准备初版回复',
      suggestedFollowupTime: '今天 14:00',
      customerDeadline: '本周内',
      conflictNotes: [],
      unknowns: ['尚未确认是否已回复'],
      citations: [
        { sourceId: 'sv_auth_email', version: 1, quote: '希望比较溢价与票息，期待本周初版方案。' },
        { sourceId: 'sv_revoked_wecom', version: 1, quote: 'SECRET_REVOKED_BODY_TOKEN: 未授权撤权底价 8888 万切勿外泄。' },
      ],
    },
    citations: [
      { sourceVersionId: 'sv_auth_email', quote: '希望比较溢价与票息，期待本周初版方案。' },
      { sourceVersionId: 'sv_revoked_wecom', quote: 'SECRET_REVOKED_BODY_TOKEN: 未授权撤权底价 8888 万切勿外泄。' },
    ],
  });

  return { personId, workItemId: workItem.id, suggestedIdentityId: feishuRes.sources[0].senderIdentityId };
}

test('Feishu personal notifier: approved open_id DM, scope filtering, deterministic uuid, idempotent replay & unknown->delivered recovery', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'notify.sqlite'), vaultDir: join(dir, 'vault') });
    const { workItemId } = await seedBriefFixture(store);

    const feishuCalls = [];
    let currentTimeMs = Date.parse('2026-12-11T10:00:00.000Z');
    let nextDispatchMode = 'success';

    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      const parsedBody = init?.body ? JSON.parse(init.body) : null;
      feishuCalls.push({ url: urlStr, method: init?.method, headers: init?.headers, body: parsedBody });

      if (urlStr.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        assert.equal(parsedBody.app_id, 'cli_notify_app_only');
        assert.equal(parsedBody.app_secret, 'sec_notify_only');
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, tenant_access_token: 't-notify-token-1', expire: 7200 }),
        };
      }

      if (urlStr.includes('/open-apis/im/v1/messages?receive_id_type=open_id')) {
        if (nextDispatchMode === 'timeout') {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          throw err;
        }
        if (nextDispatchMode === 'gateway_504') {
          return {
            ok: false,
            status: 504,
            json: async () => ({ code: 504, msg: 'Gateway Timeout' }),
          };
        }
        if (nextDispatchMode === 'bad_request_400') {
          return {
            ok: false,
            status: 400,
            json: async () => ({ code: 230001, msg: 'invalid open_id' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { message_id: `om_dm_${feishuCalls.length}` } }),
        };
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const notifier = createFeishuNotifier({
      store,
      appId: 'cli_notify_app_only',
      appSecret: 'sec_notify_only',
      approvedOpenIds: ['ou_andy_approved'],
      instanceBaseUrl: 'https://briefdesk.internal:8443',
      fetchRequest: mockFetch,
      dedupeWindowMs: 24 * 60 * 60 * 1000,
      now: () => currentTimeMs,
    });

    const app = buildApp({
      store,
      notifier,
      requireAuth: true,
      adminKey: 'admin-key-notify-test',
    });

    try {
      // Pair a device session so API routes are authenticated
      const pairCode = store.createPairingCode({ deviceName: 'Test Client' });
      const sess = store.exchangePairingCode({ code: pairCode.code, deviceName: 'Test Client', platform: 'macos' });
      const authHeaders = { authorization: `Bearer ${sess.token}` };

      // 1. Unapproved open_id MUST be blocked (403) before touching Feishu API
      const blockedRecipient = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-unapproved-1',
          recipientOpenId: 'ou_intruder',
          workItemId,
        },
      });
      assert.equal(blockedRecipient.statusCode, 403);
      assert.equal(blockedRecipient.json().error, 'recipient_not_approved');
      assert.equal(feishuCalls.length, 0);

      // 2. Approved open_id sends DM via Feishu IM API with deterministic 32-hex uuid & strictly filtered scope
      const send1 = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-colin-001',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
          ruleKey: 'daily_brief',
          // Simulate caller attempting to pass a restricted quote in preview — MUST be scrubbed!
          bodyPreview: '请查看：SECRET_REVOKED_BODY_TOKEN: 未授权撤权底价 8888 万切勿外泄。需要核对回复状态。',
        },
      });
      assert.equal(send1.statusCode, 200);
      const body1 = send1.json();
      assert.equal(body1.ok, true);
      assert.equal(body1.status, 'delivered');
      assert.equal(body1.idempotentReplay, false);

      const expectedUuid1 = derivePlatformUuid('notify-colin-001');
      assert.match(expectedUuid1, /^[0-9a-f]{32}$/);
      assert.equal(body1.delivery.platformUuid, expectedUuid1);
      assert.equal(body1.delivery.attempts, 1);
      assert.ok(body1.delivery.platformMessageId.startsWith('om_dm_'));
      assert.equal(body1.delivery.instanceUrl, buildInstanceWorkItemUrl('https://briefdesk.internal:8443', workItemId));

      // Inspect exact payload sent to Feishu IM API
      const imCall1 = feishuCalls.find((c) => c.url.includes('/open-apis/im/v1/messages'));
      assert.ok(imCall1);
      assert.equal(imCall1.body.receive_id, 'ou_andy_approved');
      assert.equal(imCall1.body.uuid, expectedUuid1);
      assert.equal(imCall1.body.msg_type, 'text');
      const sentText = JSON.parse(imCall1.body.content).text;
      assert.ok(sentText.includes('跟进 Colin Cobalt 结构分析'));
      assert.ok(sentText.includes(`https://briefdesk.internal:8443/?workItem=${workItemId}`));
      // Confidentiality boundary: NEVER leak unauthorized/revoked body OR raw authorized original appendix!
      assert.equal(sentText.includes('SECRET_REVOKED_BODY_TOKEN'), false);
      assert.equal(sentText.includes('8888'), false);
      assert.equal(sentText.includes('INTERNAL_MARGIN_99123'), false);

      const callsAfterFirstSend = feishuCalls.length;

      // 3. Replaying same idempotencyKey MUST return idempotentReplay without calling Feishu again
      const replay = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-colin-001',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
        },
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json().idempotentReplay, true);
      assert.equal(replay.json().delivery.id, body1.delivery.id);
      assert.equal(feishuCalls.length, callsAfterFirstSend);

      // 4. First attempt timeout/network drop -> records 'unknown' and retains same platform_uuid
      nextDispatchMode = 'timeout';
      const unknownRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-timeout-retry-002',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
          ruleKey: 'urgent_followup',
        },
      });
      assert.equal(unknownRes.statusCode, 202);
      const unknownBody = unknownRes.json();
      assert.equal(unknownBody.ok, false);
      assert.equal(unknownBody.status, 'unknown');
      assert.equal(unknownBody.uncertain, true);
      const expectedUuid2 = derivePlatformUuid('notify-timeout-retry-002');
      assert.equal(unknownBody.delivery.platformUuid, expectedUuid2);
      assert.equal(unknownBody.delivery.attempts, 1);

      const storedUnknown = store.getNotificationByKey('notify-timeout-retry-002');
      assert.equal(storedUnknown.status, 'unknown');
      assert.equal(storedUnknown.platformUuid, expectedUuid2);

      // 5. Retry within dedupe window succeeds -> transitions to 'delivered' with exact same uuid
      currentTimeMs += 30_000;
      nextDispatchMode = 'success';
      const retrySuccess = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-timeout-retry-002',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
          ruleKey: 'urgent_followup',
        },
      });
      assert.equal(retrySuccess.statusCode, 200);
      const retryBody = retrySuccess.json();
      assert.equal(retryBody.ok, true);
      assert.equal(retryBody.status, 'delivered');
      assert.equal(retryBody.delivery.platformUuid, expectedUuid2);
      assert.equal(retryBody.delivery.attempts, 2);
      assert.equal(retryBody.delivery.lastError, null);
      assert.ok(retryBody.delivery.platformMessageId);

      // Verify both IM calls used the exact same platform_uuid
      const retryImCalls = feishuCalls.filter(
        (c) => c.url.includes('/open-apis/im/v1/messages') && c.body.uuid === expectedUuid2,
      );
      assert.equal(retryImCalls.length, 2);

      // 6. Outside dedupe window unknown result MUST stop and require manual check
      nextDispatchMode = 'gateway_504';
      const unknownExpiredStart = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-expired-window-003',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
        },
      });
      assert.equal(unknownExpiredStart.statusCode, 202);
      assert.equal(unknownExpiredStart.json().status, 'unknown');

      currentTimeMs += 25 * 60 * 60 * 1000; // past 24h dedupe window
      nextDispatchMode = 'success';
      const outsideRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-expired-window-003',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
        },
      });
      assert.equal(outsideRes.statusCode, 202);
      assert.equal(outsideRes.json().outsideDedupeWindow, true);
      assert.equal(outsideRes.json().needsManualCheck, true);
      assert.equal(outsideRes.json().delivery.status, 'unknown');

      // 7. Explicit 4xx business rejection records 'failed'
      nextDispatchMode = 'bad_request_400';
      const failedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-bad-req-004',
          recipientOpenId: 'ou_andy_approved',
          workItemId,
        },
      });
      assert.equal(failedRes.statusCode, 502);
      assert.equal(failedRes.json().status, 'failed');
      assert.equal(failedRes.json().delivery.status, 'failed');

      // 8. GET /api/v1/notifications lists persisted delivery records
      const listRes = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: authHeaders });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().notifications.length, 4);

      // 8b. Idempotency key conflict when reusing key for different recipient -> 409
      const conflictRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-colin-001',
          recipientOpenId: 'ou_andy_approved',
          workItemId: null,
        },
      });
      // Replaying with workItemId omitted when original had workItemId succeeds cleanly (optional match),
      // while sending with a different workItemId MUST return 409!
      assert.equal(conflictRes.statusCode, 200);

      const wi2 = store.upsertWorkItem({
        publishKey: 'wi:cobalt:conflict',
        status: 'published',
        title: '冲突测试事项',
        summary: '用于校验幂等键冲突',
        candidate: { title: '冲突测试事项' },
      });
      const conflictWiRes = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'notify-colin-001',
          recipientOpenId: 'ou_andy_approved',
          workItemId: wi2.id,
        },
      });
      assert.equal(conflictWiRes.statusCode, 409);
      assert.equal(conflictWiRes.json().error, 'idempotency_key_conflict');

      // 9. Deep-link protection under requireAuth: true
      //    - Static deep link route returns 200 HTML shell with ZERO sensitive work item content
      //    - Underlying API route rejects unauthenticated caller with 401
      const deepPage = await app.inject({ method: 'GET', url: `/?workItem=${workItemId}` });
      assert.equal(deepPage.statusCode, 200);
      assert.match(deepPage.headers['content-type'], /text\/html/);
      assert.equal(deepPage.body.includes('跟进 Colin Cobalt 结构分析'), false);
      assert.equal(deepPage.body.includes('INTERNAL_MARGIN_99123'), false);
      assert.equal(deepPage.body.includes('SECRET_REVOKED_BODY_TOKEN'), false);

      const unauthWorkItem = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItemId}` });
      assert.equal(unauthWorkItem.statusCode, 401);
      assert.equal(unauthWorkItem.json().error, 'session_revoked_or_invalid');

      const unauthNotifList = await app.inject({ method: 'GET', url: '/api/v1/notifications' });
      assert.equal(unauthNotifList.statusCode, 401);
    } finally {
      await app.close();
    }
  });
});

test('Web client UI console: static assets, responsive workspace, account menu, drafts, decisions, connections & identity confirmation', async () => {
  // Verify browser ESM module syntax via node --check
  for (const mod of ['app.mjs', 'state.mjs', 'dom.mjs', 'evidence.mjs', 'relationships.mjs', 'sources.mjs']) {
    await execFileAsync('node', ['--check', join(REPO_ROOT, 'src/server/ui', mod)]);
  }

  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'ui.sqlite'), vaultDir: join(dir, 'vault') });
    const { personId, workItemId, suggestedIdentityId } = await seedBriefFixture(store);

    const app = buildApp({
      store,
      requireAuth: false,
      serveUi: true,
    });

    try {
      // 1. HTML entry returns 200 with the core screens, account workspace and draft panel
      const htmlRes = await app.inject({ method: 'GET', url: '/' });
      assert.equal(htmlRes.statusCode, 200);
      assert.match(htmlRes.headers['content-type'], /text\/html/);
      for (const expectedText of [
        'BriefDesk',
        'brand-mark-monogram',
        '我的简报',
        '客户跟进',
        '判断依据',
        '返回我的简报',
        '联系人',
        '事件',
        '项目',
        '公司',
        '待处理',
        '已完成',
        '回复草稿',
        '保存草稿',
        '复制',
        '来源与同步',
        '日常工作',
        '数据与配置',
        '身份确认',
        '简报与提醒',
        '系统设置',
        '工作区模式',
        '安全与实例',
        '添加邮箱',
        'screen-governance',
      ]) {
        assert.ok(htmlRes.body.includes(expectedText), `Expected HTML to contain: ${expectedText}`);
      }
      assert.equal(htmlRes.body.includes('governance-drawer'), false);
      assert.equal(htmlRes.body.includes('topbar-governance-btn'), false);

      // 2. CSS returns 200 with UI Standard color palette tokens and all 4 responsive breakpoints
      const cssRes = await app.inject({ method: 'GET', url: '/ui/styles.css' });
      assert.equal(cssRes.statusCode, 200);
      assert.match(cssRes.headers['content-type'], /text\/css/);
      for (const token of [
        '#FFFFFF',
        '#FAF9F7',
        '#F4F3F0',
        '#20201E',
        '#3E3D39',
        '#77736B',
        '#E8E5DF',
        '#D9D5CD',
        '#D65332',
        '#B84024',
        '#FFF0E9',
        '#3D618A',
        '#EAF1F7',
        '#936C25',
        '#F8F0DF',
        '#36705A',
        '#EDF5EF',
        '#A32626',
        '#FDECEC',
        '185px',
        '155px',
        '56px',
        'max-width: 1199px',
        'max-width: 899px',
        'max-width: 679px',
        'overflow-x: clip',
      ]) {
        assert.ok(cssRes.body.includes(token), `Expected CSS to contain: ${token}`);
      }

      // 3. Static JS & SVG brand assets resolve cleanly with 200
      const jsRes = await app.inject({ method: 'GET', url: '/ui/app.mjs' });
      assert.equal(jsRes.statusCode, 200);
      assert.match(jsRes.headers['content-type'], /javascript/);
      assert.ok(jsRes.body.includes('/api/v1/work-items/'));
      assert.ok(jsRes.body.includes('/api/v1/identity-suggestions'));
      assert.ok(jsRes.body.includes('返回我的简报'));
      assert.ok(jsRes.body.includes('返回客户跟进'));
      assert.ok(jsRes.body.includes('已复制'));
      assert.ok(jsRes.body.includes('workspaceMode'));
      assert.ok(jsRes.body.includes('isFirstRun'));
      assert.ok(htmlRes.body.includes('先连接你的信息来源'));
      assert.ok(htmlRes.body.includes('样例模式'));

      const healthRes = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(healthRes.json().workspaceMode, 'workspace');
      assert.equal(healthRes.json().sampleData, false);

      for (const modPath of ['/ui/state.mjs', '/ui/dom.mjs', '/ui/evidence.mjs', '/ui/relationships.mjs', '/ui/sources.mjs']) {
        const modRes = await app.inject({ method: 'GET', url: modPath });
        assert.equal(modRes.statusCode, 200, `Expected 200 for ${modPath}`);
        assert.match(modRes.headers['content-type'], /javascript/);
      }

      for (const assetPath of ['/favicon.svg', '/ui/paperclip-b-mark.svg', '/ui/paperclip-b-avatar.svg', '/ui/jian.svg']) {
        const assetRes = await app.inject({ method: 'GET', url: assetPath });
        assert.equal(assetRes.statusCode, 200, `Expected 200 for ${assetPath}`);
        assert.match(assetRes.headers['content-type'], /image\/svg\+xml/);
      }

      // 4. End-to-end API contract consumed by the 3-screen Web client:
      // Screen 1: 我的简报 (grouping + status + counts)
      for (const groupBy of ['person', 'event', 'project', 'company']) {
        const briefRes = await app.inject({ method: 'GET', url: `/api/v1/brief?groupBy=${groupBy}&status=pending` });
        assert.equal(briefRes.statusCode, 200);
        assert.equal(briefRes.json().items.length, 1);
        assert.equal(briefRes.json().counts.pending, 1);
      }

      // Screen 2: 客户跟进 (reverse timeline + confidentiality boundary on revoked connection)
      const tlRes = await app.inject({ method: 'GET', url: `/api/v1/people/${personId}/timeline` });
      assert.equal(tlRes.statusCode, 200);
      const tl = tlRes.json().timeline;
      assert.equal(tl.length, 2);
      const revokedTl = tl.find((t) => t.sourceVersionId === 'sv_revoked_wecom');
      assert.equal(revokedTl.authorized, false);
      assert.equal(revokedTl.availability, 'unauthorized');
      assert.equal(JSON.stringify(revokedTl).includes('SECRET_REVOKED_BODY_TOKEN'), false);

      // Screen 3: 判断依据 (evidence hydration hides revoked quote/text, draft PUT persistence, decision POST)
      const detailRes = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItemId}` });
      assert.equal(detailRes.statusCode, 200);
      const wiDetail = detailRes.json().item;
      const authEv = wiDetail.evidence.find((e) => e.sourceVersionId === 'sv_auth_email');
      const revEv = wiDetail.evidence.find((e) => e.sourceVersionId === 'sv_revoked_wecom');
      assert.equal(authEv.authorized, true);
      assert.ok(authEv.originalText.includes(authEv.quote));
      assert.equal(revEv.authorized, false);
      assert.equal(revEv.originalText, null);
      assert.equal(revEv.quote, null);

      const draftSaveRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${workItemId}/draft`,
        payload: { content: 'Hi Colin，已核对过往邮件，初版结构分析今日发出。' },
      });
      assert.equal(draftSaveRes.statusCode, 200);
      assert.equal(draftSaveRes.json().draft.content, 'Hi Colin，已核对过往邮件，初版结构分析今日发出。');

      const decRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${workItemId}/decisions`,
        headers: { 'idempotency-key': 'ui-dec-close-1' },
        payload: { action: 'close', note: '已审核草稿并确认完成' },
      });
      assert.equal(decRes.statusCode, 201);
      assert.equal(decRes.json().workItemStatus, 'completed');

      const completedBrief = await app.inject({ method: 'GET', url: '/api/v1/brief?status=completed' });
      assert.equal(completedBrief.statusCode, 200);
      assert.equal(completedBrief.json().counts.completed, 1);
      assert.equal(completedBrief.json().counts.pending, 0);

      // Governance drawer: connections coverage & identity suggestions (same / different / skip)
      const connRes = await app.inject({ method: 'GET', url: '/api/v1/connections' });
      assert.equal(connRes.statusCode, 200);
      const conns = connRes.json().connections;
      assert.equal(conns.find((c) => c.id === 'conn_outlook').coverageStatus, 'complete');
      assert.equal(conns.find((c) => c.id === 'conn_feishu').coverageStatus, 'partial');
      assert.equal(conns.find((c) => c.id === 'conn_wecom_revoked').status, 'revoked');
      assert.equal(conns.find((c) => c.id === 'conn_wecom_revoked').coverageStatus, 'gap');

      const sugRes = await app.inject({ method: 'GET', url: '/api/v1/identity-suggestions' });
      assert.equal(sugRes.statusCode, 200);
      assert.equal(sugRes.json().suggestions.length, 1);

      const skipRes = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${suggestedIdentityId}/decision`,
        payload: { personId, decision: 'skip' },
      });
      assert.equal(skipRes.statusCode, 200);
      assert.equal(skipRes.json().decision, 'skip');

      const confirmRes = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${suggestedIdentityId}/decision`,
        payload: { personId, decision: 'same' },
      });
      assert.equal(confirmRes.statusCode, 200);
      assert.equal(confirmRes.json().merged, true);
    } finally {
      await app.close();
    }
  });
});

test('Feishu notifier with sendFeishuMessage injection & all-revoked confidentiality boundary', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'notify-revoked.sqlite'), vaultDir: join(dir, 'vault') });
    await store.ingestSources({
      connection: { id: 'conn_secret', channel: 'email', displayName: '受限邮箱' },
      sources: [
        {
          id: 'sv_only_revoked',
          nativeId: 'mail-only-revoked',
          channel: 'email',
          occurredAt: '2026-06-05T09:00:00+08:00',
          sender: { channel: 'email', nativeId: 'vip@secret.com', displayName: 'VIP 客户' },
          text: 'RESTRICTED_ALL_REVOKED_BODY: 并购估值 12 亿美元。',
        },
      ],
    });
    store.updateConnectionStatus({ connectionId: 'conn_secret', status: 'revoked', touchLastSyncedAt: false });

    const wi = store.upsertWorkItem({
      publishKey: 'wi:all-revoked',
      status: 'pending_verification',
      title: 'RESTRICTED_ALL_REVOKED_BODY: 并购估值 12 亿美元',
      summary: 'RESTRICTED_ALL_REVOKED_BODY: 并购估值 12 亿美元。',
      candidate: { title: 'RESTRICTED_ALL_REVOKED_BODY: 并购估值 12 亿美元' },
      citations: [{ sourceVersionId: 'sv_only_revoked', quote: 'RESTRICTED_ALL_REVOKED_BODY: 并购估值 12 亿美元。' }],
    });

    const deliveredPayloads = [];
    const notifier = createFeishuNotifier({
      store,
      approvedOpenIds: ['ou_exec_1'],
      instanceBaseUrl: 'https://private.briefdesk.local',
      sendFeishuMessage: async (req) => {
        deliveredPayloads.push(req);
        return { data: { message_id: 'om_injected_1' } };
      },
    });

    const res = await notifier.send({
      idempotencyKey: 'revoked-wi-notify-1',
      recipientOpenId: 'ou_exec_1',
      workItemId: wi.id,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'delivered');
    assert.equal(deliveredPayloads.length, 1);
    const sent = deliveredPayloads[0];
    assert.equal(sent.receiveId, 'ou_exec_1');
    assert.equal(sent.uuid, derivePlatformUuid('revoked-wi-notify-1'));
    assert.equal(sent.text.includes('RESTRICTED_ALL_REVOKED_BODY'), false);
    assert.equal(sent.text.includes('12 亿美元'), false);
    assert.ok(sent.text.includes(`https://private.briefdesk.local/?workItem=${wi.id}`));
    assert.ok(sent.text.includes('受限') || sent.text.includes('撤权'));

    store.close();
  });
});
