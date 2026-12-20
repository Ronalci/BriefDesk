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
