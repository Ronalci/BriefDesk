import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/server/app.mjs';

function makeTmpDir(prefix = 'briefdesk-novice-ux-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Stage 2: /api/v1/health reports live worker heartbeat and dynamic model.isMock status', async () => {
  const dir = makeTmpDir();
  const dbPath = join(dir, 'briefdesk.sqlite');
  const vaultDir = join(dir, 'vault');
  const keyFilePath = join(dir, 'master.key');
  const app = buildApp({
    dbPath,
    vaultDir,
    keyFilePath,
    requireAuth: false,
    serveUi: false,
    logger: false,
  });

  try {
    // 1. Fresh instance: mock model + no worker heartbeat
    const h0 = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(h0.statusCode, 200);
    const body0 = h0.json();
    assert.equal(body0.model.provider, 'mock');
    assert.equal(body0.model.isMock, true);
    assert.equal(body0.worker.running, false);
    assert.equal(body0.worker.lastHeartbeatAt, null);

    // 2. Worker records heartbeat -> health reports running: true
    app.store.recordWorkerHeartbeat({ workerId: 'worker-test', pollIntervalMs: 2_000, nowMs: Date.now() });
    const h1 = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(h1.json().worker.running, true);
    assert.ok(h1.json().worker.lastHeartbeatAt);

    // 3. Stale heartbeat -> running: false
    app.store.recordWorkerHeartbeat({
      workerId: 'worker-test',
      pollIntervalMs: 2_000,
      nowMs: Date.now() - 120_000,
    });
    const hStale = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(hStale.json().worker.running, false);

    // 4. Graceful worker stop clears heartbeat immediately
    app.store.recordWorkerHeartbeat({ workerId: 'worker-test', pollIntervalMs: 2_000, nowMs: Date.now() });
    assert.equal(app.store.getWorkerStatus().running, true);
    app.store.clearWorkerHeartbeat();
    assert.equal(app.store.getWorkerStatus().running, false);

    // 5. Configuring a real provider via Web UI flips health.model.isMock to false immediately
    const saveRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/model/settings',
      payload: {
        primary: {
          preset: 'deepseek',
          provider: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-test-health-flip-1234',
        },
        review: { enabled: false },
      },
    });
    assert.equal(saveRes.statusCode, 200);

    const hLive = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(hLive.statusCode, 200);
    const liveBody = hLive.json();
    assert.equal(liveBody.model.provider, 'openai');
    assert.equal(liveBody.model.model, 'deepseek-chat');
    assert.equal(liveBody.model.source, 'saved');
    assert.equal(liveBody.model.isMock, false);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 3: connection edit, revoke, hard/soft delete & webhook test push work end-to-end with audit logging', async () => {
  const dir = makeTmpDir('briefdesk-stage3-');
  const dbPath = join(dir, 'briefdesk.sqlite');
  const vaultDir = join(dir, 'vault');
  const keyFilePath = join(dir, 'master.key');
  const app = buildApp({
    dbPath,
    vaultDir,
    keyFilePath,
    requireAuth: false,
    serveUi: false,
    logger: false,
  });

  try {
    // 1. Create a Feishu connection (0 sources) -> edit -> hard delete
    const createFeishu = await app.inject({
      method: 'POST',
      url: '/api/v1/source-connections',
      payload: {
        kind: 'feishu',
        displayName: '初始飞书群',
        appId: 'cli_stage3_test_1',
        appSecret: 'sec_stage3_initial_secret',
        chatIds: ['oc_group_1'],
      },
    });
    assert.equal(createFeishu.statusCode, 201);
    const feishuId = createFeishu.json().connection.id;

    // Edit displayName & chatIds WITHOUT sending appSecret -> existing encrypted secret must remain intact
    const patchFeishu = await app.inject({
      method: 'PATCH',
      url: `/api/v1/connections/${feishuId}`,
      payload: {
        displayName: '改名后的飞书群',
        chatIds: ['oc_group_1', 'oc_group_2'],
      },
    });
    assert.equal(patchFeishu.statusCode, 200);
    assert.equal(patchFeishu.json().connection.displayName, '改名后的飞书群');
    assert.deepEqual(patchFeishu.json().connection.scope.chatIds, ['oc_group_1', 'oc_group_2']);
    const loadedCred = app.store.loadConnectionCredential(feishuId);
    assert.equal(loadedCred?.data?.appSecret, 'sec_stage3_initial_secret');

    // Hard delete (0 synced sources)
    const delFeishu = await app.inject({ method: 'DELETE', url: `/api/v1/connections/${feishuId}` });
    assert.equal(delFeishu.statusCode, 200);
    assert.equal(delFeishu.json().deleted, true);
    assert.equal(delFeishu.json().mode, 'hard');
    assert.equal(app.store.loadConnectionCredential(feishuId), null);

    // 2. Create a Webhook connection -> verify webhookPath -> send test push -> revoke -> reactivate -> soft delete
    const createWh = await app.inject({
      method: 'POST',
      url: '/api/v1/source-connections',
      payload: {
        kind: 'webhook',
        displayName: '外部 Agent 汇报',
        defaultProjectName: '健康监控',
      },
    });
    assert.equal(createWh.statusCode, 201);
    const whId = createWh.json().connection.id;
    assert.equal(createWh.json().connection.webhookPath, `/api/v1/webhooks/${whId}/ingest`);

    // Send 1-click test push from Web UI endpoint
    const testPush = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/${whId}/test`,
      payload: {},
    });
    assert.equal(testPush.statusCode, 200);
    assert.equal(testPush.json().insertedCount, 1);

    // Revoke connection -> blocks further test push (403)
    const revokeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/connections/${whId}/revoke`,
      payload: {},
    });
    assert.equal(revokeRes.statusCode, 200);
    assert.equal(revokeRes.json().revoked, true);
    assert.equal(revokeRes.json().connection.status, 'revoked');

    const blockedTest = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/${whId}/test`,
      payload: {},
    });
    assert.equal(blockedTest.statusCode, 403);

    // Rotate secret via PATCH reactivates the revoked webhook
    const rotateRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/connections/${whId}`,
      payload: {
        displayName: '外部 Agent 汇报（已轮换）',
        secret: 'whsec_rotated_secret_123456',
        reactivate: true,
      },
    });
    assert.equal(rotateRes.statusCode, 200);
    assert.equal(rotateRes.json().connection.status, 'active');

    // Soft-archive delete (since 1 source_version already exists) -> wipes credential, retracts source, hides from list & stats
    const delWh = await app.inject({ method: 'DELETE', url: `/api/v1/connections/${whId}` });
    assert.equal(delWh.statusCode, 200);
    assert.equal(delWh.json().mode, 'soft_archived');
    assert.equal(delWh.json().retractedSources, 1);
    assert.equal(app.store.loadConnectionCredential(whId), null);

    const listAfter = await app.inject({ method: 'GET', url: '/api/v1/connections' });
    assert.equal(listAfter.json().connections.length, 0);

    const healthAfter = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(healthAfter.json().counts.connections, 0);

    // Audit trail captured update, revoke, and delete
    const audit = await app.inject({ method: 'GET', url: '/api/v1/audit/events?limit=20' });
    const actions = audit.json().events.map((e) => e.action);
    assert.ok(actions.includes('connection_updated'));
    assert.ok(actions.includes('connection_revoked'));
    assert.ok(actions.includes('connection_deleted'));
    assert.ok(actions.includes('webhook_test_pushed'));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
