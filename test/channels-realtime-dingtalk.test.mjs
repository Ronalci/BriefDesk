import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import '../src/collectors/builtin-channels.mjs';
import {
  createChannelRegistry,
  defaultChannelRegistry,
  formatMissingConfigLog,
} from '../src/collectors/channel-registry.mjs';
import { createDingTalkCollector } from '../src/collectors/dingtalk-collector.mjs';
import { createCollectorRunner, resolveCollectorType } from '../src/collectors/runner.mjs';
import { createStore } from '../src/db/store.mjs';
import { createDingTalkStreamConnection, dingtalkClient } from '../src/dingtalk.mjs';
import { createDingTalkNotifier } from '../src/notify/dingtalk-notifier.mjs';
import { createConfiguredNotifiers } from '../src/notify/notifier-router.mjs';
import { buildApp } from '../src/server/app.mjs';
import { testDraftConnection } from '../src/server/preflight.mjs';
import { resolveSchedulerActivation } from '../src/server/worker-start.mjs';

async function waitFor(predicate, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createTempDir(prefix = 'briefdesk-channels-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

class MockWebSocket extends EventEmitter {
  static instances = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0; // CONNECTING
    this.sent = [];
    this.closed = false;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1; // OPEN
      this.emit('open');
    });
  }

  send(data) {
    this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
  }

  receiveFrame(frame) {
    this.emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.emit('close', { code, reason });
  }
}

test('Channel self-registry registers built-ins, supports custom plugin channels, and diagnoses missing env cleanly', async () => {
  const dir = createTempDir();
  const store = createStore({ dbPath: ':memory:', vaultDir: join(dir, 'vault') });
  try {
    const builtIns = defaultChannelRegistry.describeChannels().map((c) => c.id);
    for (const id of ['feishu', 'dingtalk', 'email', 'msgraph', 'gmail', 'wecom', 'webhook']) {
      assert.ok(builtIns.includes(id), `expected built-in channel ${id}`);
    }

    assert.equal(defaultChannelRegistry.get('feishu').supportsRealtime, true);
    assert.equal(defaultChannelRegistry.get('dingtalk').supportsRealtime, true);
    assert.equal(defaultChannelRegistry.get('dingtalk').supportsNotify, true);
    assert.equal(defaultChannelRegistry.get('webhook').supportsPolling, false);

    // Custom plugin channel added without modifying runner.mjs
    const customRegistry = createChannelRegistry();
    let customSynced = 0;
    customRegistry.register({
      id: 'slack_socket',
      label: 'Slack Socket',
      providerTokens: ['slack_socket', 'slack_app'],
      supportsPolling: true,
      supportsRealtime: true,
      missingConfig: (_spec, cred) => (cred?.botToken ? [] : ['botToken']),
      buildCollector: () => ({
        async syncAll() {
          customSynced += 1;
          return { ok: true, fetchedCount: 1, createdCount: 1, deduplicatedCount: 0, retractedCount: 0 };
        },
      }),
    });

    assert.equal(
      resolveCollectorType({ channel: 'slack_socket', scope: { provider: 'slack_app' } }, null, null, customRegistry),
      'slack_socket',
    );

    const runner = createCollectorRunner({
      store,
      channelRegistry: customRegistry,
      connections: [{ id: 'conn_slack_1', channel: 'slack_socket', displayName: 'Slack' }],
    });
    const res = await runner.syncConnection('conn_slack_1');
    assert.equal(res.ok, true);
    assert.equal(customSynced, 1);

    // Env diagnostics report missing keys without leaking anything
    const diags = defaultChannelRegistry.diagnoseNotifyEnv({
      BRIEFDESK_NOTIFY_FEISHU_APP_ID: 'cli_only_id',
    });
    const feishuDiag = diags.find((d) => d.channel === 'feishu');
    const dingDiag = diags.find((d) => d.channel === 'dingtalk');
    assert.equal(feishuDiag.enabled, false);
    assert.deepEqual(feishuDiag.missing, ['BRIEFDESK_NOTIFY_FEISHU_APP_SECRET']);
    assert.equal(dingDiag.enabled, false);
    assert.deepEqual(dingDiag.missing, [
      'BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID',
      'BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET',
    ]);
    assert.match(
      formatMissingConfigLog({ scope: 'notify', channel: 'dingtalk', missing: dingDiag.missing }),
      /channel=dingtalk missing=\[BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID, BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET\]/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Runner reconciles Feishu WSClient long connection lifecycle: start, live ingest, pause stop, missing-config diagnostic, and clean shutdown', async () => {
  const dir = createTempDir();
  const store = createStore({ dbPath: ':memory:', vaultDir: join(dir, 'vault') });
  const logs = [];
  let wsStartCount = 0;
  let wsCloseCount = 0;
  let capturedDispatcher = null;

  try {
    store.upsertConnectionConfig({
      id: 'conn_feishu_live',
      channel: 'feishu',
      displayName: '飞书项目群',
      scope: { provider: 'feishu', chatIds: ['oc_live_1'], realtime: true },
      credential: { kind: 'feishu_app', appId: 'cli_test', appSecret: 'sec_test_123' },
    });

    // Second Feishu connection missing appSecret -> should diagnose cleanly without throwing
    store.upsertConnectionConfig({
      id: 'conn_feishu_incomplete',
      channel: 'feishu',
      displayName: '飞书缺凭证',
      scope: { provider: 'feishu', chatIds: ['oc_missing'], realtime: true },
      credential: { kind: 'feishu_app', appId: 'cli_only' },
    });

    const runner = createCollectorRunner({
      store,
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      connections: [
        {
          id: 'conn_feishu_live',
          channel: 'feishu',
          wsClientFactory: ({ eventDispatcher }) => {
            capturedDispatcher = eventDispatcher;
            return {
              async start() {
                wsStartCount += 1;
              },
              async close() {
                wsCloseCount += 1;
              },
            };
          },
          client: {
            async getChatInfo() {
              return { name: '核心客户群', chat_mode: 'group' };
            },
            async readHistory() {
              return { messages: [], partial: false, pagesFetched: 1 };
            },
          },
        },
      ],
    });

    const r1 = await runner.reconcileRealtimeStreams({ backfillOnStart: false });
    assert.deepEqual(r1.started, ['conn_feishu_live']);
    assert.equal(wsStartCount, 1);
    assert.equal(r1.disabled.length, 1);
    assert.equal(r1.disabled[0].connectionId, 'conn_feishu_incomplete');
    assert.deepEqual(r1.disabled[0].missing, ['appSecret']);
    assert.ok(logs.some((line) => line.includes('channel=feishu') && line.includes('missing=[appSecret]')));

    const st = runner.getRealtimeStatus('conn_feishu_live');
    assert.equal(st.active, true);
    assert.equal(st.state, 'connected');

    // Second reconcile keeps existing stream without restarting
    const r2 = await runner.reconcileRealtimeStreams({ backfillOnStart: false });
    assert.deepEqual(r2.kept, ['conn_feishu_live']);
    assert.equal(wsStartCount, 1);

    // Deliver a live message through the registered EventDispatcher
    assert.ok(capturedDispatcher, 'eventDispatcher must be registered');
    await capturedDispatcher.invoke({
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_colin' }, sender_name: 'Colin' },
        message: {
          message_id: 'om_ws_001',
          chat_id: 'oc_live_1',
          msg_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '飞书长连接测试：请今天确认下合同版本。' }),
        },
      },
    });

    const sourceCount = store.db
      .prepare('SELECT COUNT(*) AS cnt FROM source_version WHERE connection_id = ?')
      .get('conn_feishu_live').cnt;
    assert.equal(sourceCount, 1);

    // Pausing connection in DB stops the active WSClient on next reconcile
    store.updateConnectionSchedule({ connectionId: 'conn_feishu_live', status: 'paused' });
    const r3 = await runner.reconcileRealtimeStreams({ backfillOnStart: false });
    assert.deepEqual(r3.stopped, ['conn_feishu_live']);
    assert.equal(wsCloseCount, 1);
    assert.equal(runner.getRealtimeStatus('conn_feishu_live').active, false);
    assert.equal(runner.getRealtimeStatus('conn_feishu_live').state, 'paused');

    // Reactivating restarts stream, and runner.stop() tears it down
    store.updateConnectionSchedule({ connectionId: 'conn_feishu_live', status: 'active' });
    await runner.reconcileRealtimeStreams({ backfillOnStart: false });
    assert.equal(wsStartCount, 2);
    runner.stop();
    await runner.whenIdle();
    assert.equal(wsCloseCount, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DingTalk Stream protocol: handshake, SYSTEM/ping pong, CALLBACK ingest + ACK, dedupe, attachment gaps & disconnect reconnect', async () => {
  const dir = createTempDir();
  const store = createStore({ dbPath: ':memory:', vaultDir: join(dir, 'vault') });
  MockWebSocket.instances = [];
  let openCalls = 0;

  const mockFetch = async (url) => {
    const href = String(url);
    if (href.includes('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'dt_tok_1', expireIn: 7200 }), { status: 200 });
    }
    if (href.includes('/v1.0/gateway/connections/open')) {
      openCalls += 1;
      return new Response(
        JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: `ticket_${openCalls}` }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ code: 'NotFound' }), { status: 404 });
  };

  try {
    const collector = createDingTalkCollector({
      store,
      connectionConfig: {
        id: 'conn_dt_1',
        displayName: '钉钉项目群',
        scope: { conversationIds: ['cid_approved_1'] },
        auth: { clientId: 'ding_app_1', clientSecret: 'ding_sec_1' },
      },
      fetchRequest: mockFetch,
      WebSocketImpl: MockWebSocket,
      sleep: () => Promise.resolve(),
    });

    await collector.startRealtime();
    assert.equal(openCalls, 1);
    assert.equal(MockWebSocket.instances.length, 1);
    const ws1 = MockWebSocket.instances[0];
    assert.equal(ws1.url, 'wss://wss-open-connection.dingtalk.com/connect?ticket=ticket_1');
    assert.equal(collector.getRealtimeStatus().state, 'connected');

    // 1. SYSTEM/ping -> replies with exact headers & data
    ws1.receiveFrame({
      specVersion: '1.0',
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'ping_001' },
      data: '{"opaque":"abc"}',
    });
    await waitFor(() => ws1.sent.length >= 1);
    assert.equal(ws1.sent.length, 1);
    assert.equal(ws1.sent[0].code, 200);
    assert.equal(ws1.sent[0].headers.messageId, 'ping_001');
    assert.equal(ws1.sent[0].data, '{"opaque":"abc"}');

    // 2. CALLBACK message in approved conversation -> ingested & ACKed
    const msgPayload = {
      msgId: 'dt_msg_100',
      conversationId: 'cid_approved_1',
      conversationType: '2',
      conversationTitle: 'Atlas 交付群',
      senderStaffId: 'staff_alice',
      senderNick: 'Alice',
      senderCorpId: 'ding_corp_1',
      createAt: Date.now(),
      msgtype: 'text',
      text: { content: '本周五前请同步报价单更新。' },
    };
    ws1.receiveFrame({
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb_100' },
      data: JSON.stringify(msgPayload),
    });
    await waitFor(() => ws1.sent.length >= 2);

    assert.equal(ws1.sent.length, 2);
    assert.equal(ws1.sent[1].code, 200);
    assert.equal(ws1.sent[1].headers.messageId, 'cb_100');

    // 3. Duplicate msgId -> deduplicated
    const dupRes = await collector.handleStreamMessage(msgPayload);
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.deduplicated, true);

    // 4. Unapproved conversation -> ignored
    const unapprovedRes = await collector.handleStreamMessage({
      ...msgPayload,
      msgId: 'dt_msg_101',
      conversationId: 'cid_other_999',
    });
    assert.equal(unapprovedRes.ignored, true);
    assert.equal(unapprovedRes.reason, 'unapproved_conversation');

    // 5. File attachment -> honest coverage gap recorded
    const fileRes = await collector.handleStreamMessage({
      ...msgPayload,
      msgId: 'dt_msg_102',
      msgtype: 'file',
      content: { fileName: 'Q4报价.pdf', downloadCode: 'dl_123' },
    });
    assert.equal(fileRes.ok, true);
    assert.equal(fileRes.created, true);
    assert.ok(fileRes.coverageGaps.some((g) => g.includes('Q4报价.pdf')));

    const rows = store.db
      .prepare('SELECT id, native_id, channel FROM source_version WHERE connection_id = ? ORDER BY native_id')
      .all('conn_dt_1');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].native_id, 'dt_msg_100');
    assert.equal(rows[0].channel, 'dingtalk');
    assert.equal(rows[1].native_id, 'dt_msg_102');
    const loadedSources = await store.loadSourceVersionsForPersonOrIds({
      sourceVersionIds: [rows[1].id],
    });
    assert.equal(loadedSources.length, 1);
    assert.equal(loadedSources[0].metadata?.unparsedAttachments?.length, 1);
    assert.equal(loadedSources[0].metadata?.unparsedAttachments?.[0]?.filename, 'Q4报价.pdf');

    // 6. SYSTEM/disconnect triggers automatic reconnect
    const streamClient = dingtalkClient({
      clientId: 'ding_app_1',
      clientSecret: 'ding_sec_1',
      fetchRequest: mockFetch,
      sleep: () => Promise.resolve(),
    });
    const reconnectStream = createDingTalkStreamConnection({
      client: streamClient,
      WebSocketImpl: MockWebSocket,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      sleep: () => Promise.resolve(),
    });
    await reconnectStream.start();
    const initialCount = MockWebSocket.instances.length;
    MockWebSocket.instances[initialCount - 1].receiveFrame({
      type: 'SYSTEM',
      headers: { topic: 'disconnect', messageId: 'disc_1' },
      data: '{}',
    });
    await waitFor(() => MockWebSocket.instances.length > initialCount);
    assert.ok(MockWebSocket.instances.length > initialCount, 'expected reconnect to open a new WebSocket');

    await reconnectStream.stop();
    await collector.stopRealtime();
    assert.equal(collector.getRealtimeStatus().state, 'stopped');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DingTalk notifier + multi-channel notifier router enforce allowlist, idempotency, and env-based activation', async () => {
  const dir = createTempDir();
  const store = createStore({ dbPath: ':memory:', vaultDir: join(dir, 'vault') });
  const sentBodies = [];

  const mockFetch = async (url, init) => {
    const href = String(url);
    if (href.includes('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'dt_notify_tok', expireIn: 7200 }), { status: 200 });
    }
    if (href.includes('/v1.0/robot/oToMessages/batchSend')) {
      sentBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ processQueryKey: 'pqk_001' }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 'NotFound' }), { status: 404 });
  };

  try {
    const notifier = createDingTalkNotifier({
      store,
      clientId: 'ding_notify_id',
      clientSecret: 'ding_notify_sec',
      approvedUserIds: ['staff_boss'],
      instanceBaseUrl: 'https://brief.local',
      fetchRequest: mockFetch,
    });

    // Disallowed recipient rejected
    await assert.rejects(
      () =>
        notifier.send({
          idempotencyKey: 'brief:2026-12-21:blocked',
          recipientUserId: 'staff_stranger',
          title: '每日简报',
          bodyPreview: '测试内容',
        }),
      (err) => err.code === 'recipient_not_approved',
    );

    // Approved recipient delivered once and replayed idempotently
    const first = await notifier.send({
      idempotencyKey: 'brief:2026-12-21:boss',
      recipientUserId: 'staff_boss',
      title: '每日决策简报',
      bodyPreview: '2 项待处理事项，请核对原文。',
    });
    assert.equal(first.ok, true);
    assert.equal(first.delivered, true);
    assert.equal(first.idempotentReplay, false);
    assert.equal(sentBodies.length, 1);
    assert.deepEqual(sentBodies[0].userIds, ['staff_boss']);
    assert.equal(sentBodies[0].msgKey, 'sampleMarkdown');

    const replay = await notifier.send({
      idempotencyKey: 'brief:2026-12-21:boss',
      recipientUserId: 'staff_boss',
      title: '每日决策简报',
      bodyPreview: '2 项待处理事项，请核对原文。',
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(sentBodies.length, 1);

    // Multi-channel router & resolveSchedulerActivation
    const envWithDingtalk = {
      BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID: 'ding_notify_id',
      BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET: 'ding_notify_sec',
    };
    const activation = resolveSchedulerActivation(envWithDingtalk);
    assert.equal(activation.hasNotifierCreds, true);
    assert.equal(activation.schedulerActive, true);
    assert.deepEqual(activation.activeNotifyChannels, ['dingtalk']);

    const disabledActivation = resolveSchedulerActivation({
      ...envWithDingtalk,
      BRIEFDESK_SCHEDULER_ENABLED: 'false',
    });
    assert.equal(disabledActivation.schedulerActive, false);

    const logs = [];
    const routed = createConfiguredNotifiers({
      store,
      env: envWithDingtalk,
      fetchRequest: mockFetch,
      logger: { info: (m) => logs.push(m) },
    });
    assert.deepEqual(routed.activeChannels, ['dingtalk']);
    assert.equal(routed.defaultChannel, 'dingtalk');
    assert.ok(logs.some((l) => l.includes('channel=feishu') && l.includes('BRIEFDESK_NOTIFY_FEISHU_APP_ID')));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP API, preflight draft test, /api/v1/channels diagnostics, and Web UI serve DingTalk Stream end-to-end', async () => {
  const dir = createTempDir();
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.includes('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'dt_probe_tok', expireIn: 7200 }), { status: 200 });
    }
    if (href.includes('/v1.0/gateway/connections/open')) {
      return new Response(
        JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: 'probe_ticket' }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ code: 'invalidClientId', message: 'invalid client' }), { status: 400 });
  };

  // Preflight testDraftConnection for DingTalk
  const draftOk = await testDraftConnection({
    kind: 'dingtalk',
    body: { clientId: 'ding_test_id', clientSecret: 'ding_test_sec' },
    fetchImpl: mockFetch,
  });
  assert.equal(draftOk.ok, true);
  assert.equal(draftOk.details.mode, 'dingtalk_stream_probe');

  const draftMissing = await testDraftConnection({
    kind: 'dingtalk',
    body: { clientId: 'ding_test_id' },
    fetchImpl: mockFetch,
  });
  assert.equal(draftMissing.ok, false);
  assert.equal(draftMissing.error, 'invalid_dingtalk_credentials');

  const app = buildApp({
    dbPath: ':memory:',
    vaultDir: join(dir, 'vault'),
    collectorRunnerOptions: { fetchRequest: mockFetch },
  });

  try {
    // Register DingTalk Stream connection via /api/v1/source-connections
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/source-connections',
      payload: {
        kind: 'dingtalk',
        displayName: '钉钉研发群',
        organizationName: '示例科技',
        conversationIds: 'cid_1, cid_2',
        credential: {
          clientId: 'ding_secret_id',
          clientSecret: 'SUPER_SECRET_DINGTALK_VALUE',
        },
      },
    });
    assert.equal(createRes.statusCode, 201);
    const createdBody = createRes.json();
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.connection.channel, 'dingtalk');
    assert.equal(createdBody.connection.realtime.supported, true);
    assert.equal(createdBody.connection.realtime.enabled, true);
    assert.ok(!JSON.stringify(createdBody).includes('SUPER_SECRET_DINGTALK_VALUE'), 'must never leak clientSecret');

    const connId = createdBody.connection.id;

    // PATCH updates conversationIds & rotates secret
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/connections/${encodeURIComponent(connId)}`,
      payload: {
        conversationIds: ['cid_3'],
        clientSecret: 'ROTATED_SECRET_VALUE',
      },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.deepEqual(patchRes.json().connection.scope.conversationIds, ['cid_3']);
    assert.ok(!JSON.stringify(patchRes.json()).includes('ROTATED_SECRET_VALUE'));

    // GET /api/v1/channels exposes registry & diagnostics with zero secret leakage
    const channelsRes = await app.inject({ method: 'GET', url: '/api/v1/channels' });
    assert.equal(channelsRes.statusCode, 200);
    const channelsBody = channelsRes.json();
    assert.equal(channelsBody.ok, true);
    assert.ok(channelsBody.channels.some((c) => c.id === 'dingtalk' && c.supportsRealtime));
    assert.ok(channelsBody.channels.some((c) => c.id === 'feishu' && c.supportsRealtime));
    const dtConnDiag = channelsBody.connections.find((c) => c.connectionId === connId);
    assert.equal(dtConnDiag.ready, true);
    assert.equal(dtConnDiag.realtimeReady, true);
    assert.ok(!JSON.stringify(channelsBody).includes('ROTATED_SECRET_VALUE'));

    // Web UI includes DingTalk Stream tab & form
    const htmlRes = await app.inject({ method: 'GET', url: '/' });
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(htmlRes.body.includes('data-source-form-tab="dingtalk"'));
    assert.ok(htmlRes.body.includes('id="dingtalk-connection-form"'));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
