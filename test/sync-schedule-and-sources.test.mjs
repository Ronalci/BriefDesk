import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollectorRunner } from '../src/collectors/runner.mjs';
import { createStore } from '../src/db/store.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-sync-sched-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Sync settings API & per-connection schedule persist across restarts and validate inputs', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'sched.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');

    const app = buildApp({ dbPath, vaultDir, keyFilePath, serveUi: false });
    try {
      // 1. Default global sync settings
      const get1 = await app.inject({ method: 'GET', url: '/api/v1/sync/settings' });
      assert.equal(get1.statusCode, 200);
      assert.equal(get1.json().ok, true);
      assert.equal(get1.json().settings.enabled, true);
      assert.ok(Array.isArray(get1.json().settings.presets));

      // 2. Reject invalid interval (< 10s or > 24h)
      const badLow = await app.inject({
        method: 'PUT',
        url: '/api/v1/sync/settings',
        payload: { enabled: true, defaultIntervalMs: 1_000 },
      });
      assert.equal(badLow.statusCode, 400);
      assert.equal(badLow.json().error, 'invalid_sync_interval');

      // 3. Update global sync settings to 15 minutes
      const put1 = await app.inject({
        method: 'PUT',
        url: '/api/v1/sync/settings',
        payload: { enabled: true, defaultIntervalMs: 900_000 },
      });
      assert.equal(put1.statusCode, 200);
      assert.equal(put1.json().settings.defaultIntervalMs, 900_000);
      assert.equal(put1.json().settings.enabled, true);

      // 4. Register Tencent Exmail IMAP connection with custom 5-min frequency
      const exmailRes = await app.inject({
        method: 'POST',
        url: '/api/v1/mail-connections',
        payload: {
          driver: 'imap',
          preset: 'exmail',
          displayName: '腾讯企业工作邮箱',
          scopes: ['INBOX', 'Sent Messages'],
          syncIntervalMs: 300_000,
          credential: {
            host: 'imap.exmail.qq.com',
            port: 993,
            user: 'andy@example.cn',
            pass: 'super-secret-exmail-auth-code',
          },
        },
      });
      assert.equal(exmailRes.statusCode, 201);
      const exmailBody = exmailRes.json();
      assert.equal(exmailBody.ok, true);
      assert.equal(exmailBody.connection.scope.mailPreset, 'exmail');
      assert.equal(exmailBody.connection.syncSchedule.mode, 'custom');
      assert.equal(exmailBody.connection.syncSchedule.effectiveIntervalMs, 300_000);
      assert.equal(JSON.stringify(exmailBody).includes('super-secret-exmail-auth-code'), false);

      const connId = exmailBody.connection.id;

      // 5. PATCH schedule -> manual only & paused
      const patchManual = await app.inject({
        method: 'PATCH',
        url: `/api/v1/connections/${connId}/schedule`,
        payload: { syncIntervalMs: 0, status: 'paused' },
      });
      assert.equal(patchManual.statusCode, 200);
      assert.equal(patchManual.json().connection.status, 'paused');
      assert.equal(patchManual.json().connection.syncSchedule.mode, 'manual');
      assert.equal(patchManual.json().connection.syncSchedule.autoSyncActive, false);

      // 6. PATCH schedule -> inherit global default & resume active
      const patchInherit = await app.inject({
        method: 'PATCH',
        url: `/api/v1/connections/${connId}/schedule`,
        payload: { syncIntervalMs: null, status: 'active' },
      });
      assert.equal(patchInherit.statusCode, 200);
      assert.equal(patchInherit.json().connection.status, 'active');
      assert.equal(patchInherit.json().connection.syncSchedule.mode, 'inherit');
      assert.equal(patchInherit.json().connection.syncSchedule.effectiveIntervalMs, 900_000);

      // 7. 404 on unknown connection
      const missing = await app.inject({
        method: 'PATCH',
        url: '/api/v1/connections/conn_nonexistent/schedule',
        payload: { syncIntervalMs: 60_000 },
      });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
    }

    // Verify persistence across full restart
    const store2 = createStore({ dbPath, vaultDir, keyFilePath });
    try {
      const persisted = store2.getSyncSettings();
      assert.equal(persisted.enabled, true);
      assert.equal(persisted.defaultIntervalMs, 900_000);
    } finally {
      store2.close();
    }
  });
});

test('Collector runner dynamically respects per-connection intervals, manual-only, pause and global disable without restart', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dbPath: join(dir, 'runner.sqlite'),
      vaultDir: join(dir, 'vault'),
      keyFilePath: join(dir, 'master.key'),
    });
    try {
      let nowMs = Date.parse('2026-06-10T09:00:00Z');
      store.saveSyncSettings({ enabled: true, defaultIntervalMs: 300_000, nowMs });

      store.upsertConnectionConfig({
        id: 'conn_fast',
        channel: 'feishu',
        displayName: 'Fast Feishu',
        scope: { provider: 'feishu', syncIntervalMs: 60_000 },
        nowMs,
      });
      store.upsertConnectionConfig({
        id: 'conn_inherit',
        channel: 'email',
        displayName: 'Inherit Mail',
        scope: { provider: 'imap' },
        nowMs,
      });
      store.upsertConnectionConfig({
        id: 'conn_manual',
        channel: 'wecom',
        displayName: 'Manual WeCom',
        scope: { provider: 'wecom', syncIntervalMs: 0 },
        nowMs,
      });

      const calls = { conn_fast: 0, conn_inherit: 0, conn_manual: 0 };
      const runner = createCollectorRunner({ store, now: () => nowMs });
      for (const id of Object.keys(calls)) {
        runner.registerCollector(id, {
          async sync({ nowMs: ts }) {
            calls[id] += 1;
            store.updateConnectionStatus({ connectionId: id, status: 'active', touchLastSyncedAt: true, nowMs: ts });
            return { ok: true, fetchedCount: 1, createdCount: 0, deduplicatedCount: 1, coverageStatus: 'complete' };
          },
        });
      }

      // Tick 1 (T=0): conn_fast & conn_inherit are due; conn_manual is skipped!
      const t1 = await runner.syncAll({ respectSchedule: true, nowMs });
      assert.equal(t1.succeeded, 2);
      assert.equal(t1.skipped, 1);
      assert.deepEqual(calls, { conn_fast: 1, conn_inherit: 1, conn_manual: 0 });

      // Tick 2 (T+60s): ONLY conn_fast (60s) is due; conn_inherit (300s) is not_due
      nowMs += 60_000;
      const t2 = await runner.syncAll({ respectSchedule: true, nowMs });
      assert.equal(t2.succeeded, 1);
      assert.deepEqual(calls, { conn_fast: 2, conn_inherit: 1, conn_manual: 0 });

      // Dynamically shorten global default to 60s WITHOUT restarting runner -> conn_inherit becomes due immediately!
      store.saveSyncSettings({ enabled: true, defaultIntervalMs: 60_000, nowMs });
      const t3 = await runner.syncAll({ respectSchedule: true, nowMs });
      assert.equal(t3.succeeded, 1);
      assert.deepEqual(calls, { conn_fast: 2, conn_inherit: 2, conn_manual: 0 });

      // Dynamically disable global auto-sync -> auto tick syncs 0 connections
      nowMs += 120_000;
      store.saveSyncSettings({ enabled: false, defaultIntervalMs: 60_000, nowMs });
      const t4 = await runner.syncAll({ respectSchedule: true, nowMs });
      assert.equal(t4.autoSyncDisabled, true);
      assert.equal(t4.succeeded, 0);
      assert.deepEqual(calls, { conn_fast: 2, conn_inherit: 2, conn_manual: 0 });

      // Explicit manual syncAll() (respectSchedule: false) STILL syncs all active connections including manual-only!
      const manualRes = await runner.syncAll({ respectSchedule: false, nowMs });
      assert.equal(manualRes.succeeded, 3);
      assert.deepEqual(calls, { conn_fast: 3, conn_inherit: 3, conn_manual: 1 });
    } finally {
      store.close();
    }
  });
});

test('POST /api/v1/source-connections registers Feishu & WeCom with encrypted secrets, validation and zero secret leakage', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'sources.sqlite'),
      vaultDir: join(dir, 'vault'),
      keyFilePath: join(dir, 'master.key'),
      serveUi: false,
    });
    try {
      // 1. Register Feishu source
      const feishuRes = await app.inject({
        method: 'POST',
        url: '/api/v1/source-connections',
        payload: {
          kind: 'feishu',
          displayName: '飞书核心项目群',
          organizationName: '示例科技',
          chatIds: 'oc_chat_1, oc_chat_2',
          lookbackDays: 14,
          syncIntervalMs: 60_000,
          credential: {
            appId: 'cli_a1b2c3d4e5',
            appSecret: 'sec_feishu_super_secret_999',
          },
        },
      });
      assert.equal(feishuRes.statusCode, 201);
      const feishuBody = feishuRes.json();
      assert.equal(feishuBody.ok, true);
      assert.equal(feishuBody.connection.channel, 'feishu');
      assert.deepEqual(feishuBody.connection.scope.chatIds, ['oc_chat_1', 'oc_chat_2']);
      assert.equal(feishuBody.connection.scope.lookbackDays, 14);
      assert.equal(feishuBody.connection.syncSchedule.effectiveIntervalMs, 60_000);
      assert.equal(JSON.stringify(feishuBody).includes('sec_feishu_super_secret_999'), false);

      // Probe registered Feishu connection (offline shape check)
      const feishuProbe = await app.inject({
        method: 'POST',
        url: `/api/v1/connections/${feishuBody.connection.id}/probe`,
        payload: {},
      });
      assert.equal(feishuProbe.statusCode, 200);
      assert.equal(feishuProbe.json().ok, true);

      // 2. Register WeCom sidecar source
      const wecomRes = await app.inject({
        method: 'POST',
        url: '/api/v1/source-connections',
        payload: {
          kind: 'wecom',
          displayName: '企微外部客户群',
          organizationName: '示例科技',
          approvedRooms: 'wr_room_1\nwr_room_2',
          syncIntervalMs: 300_000,
          credential: {
            corpId: 'ww1234567890abcdef',
            sidecarUrl: 'http://wecom-sidecar:3460',
            sidecarToken: 'tok_wecom_sidecar_secret_888',
            corpSecret: 'sec_wecom_contact_secret_777',
          },
        },
      });
      assert.equal(wecomRes.statusCode, 201);
      const wecomBody = wecomRes.json();
      assert.equal(wecomBody.ok, true);
      assert.equal(wecomBody.connection.channel, 'wecom');
      assert.deepEqual(wecomBody.connection.scope.approvedRooms, ['wr_room_1', 'wr_room_2']);
      assert.equal(wecomBody.connection.syncSchedule.effectiveIntervalMs, 300_000);
      assert.equal(JSON.stringify(wecomBody).includes('tok_wecom_sidecar_secret_888'), false);
      assert.equal(JSON.stringify(wecomBody).includes('sec_wecom_contact_secret_777'), false);

      // Probe registered WeCom connection (offline shape check)
      const wecomProbe = await app.inject({
        method: 'POST',
        url: `/api/v1/connections/${wecomBody.connection.id}/probe`,
        payload: {},
      });
      assert.equal(wecomProbe.statusCode, 200);
      assert.equal(wecomProbe.json().ok, true);

      // 3. Reject invalid sidecar URL (embedded credentials or non-http protocol)
      const badWecom = await app.inject({
        method: 'POST',
        url: '/api/v1/source-connections',
        payload: {
          kind: 'wecom',
          displayName: 'Bad WeCom',
          credential: {
            corpId: 'ww123',
            sidecarUrl: 'http://user:pass@wecom-sidecar:3460',
            sidecarToken: 'tok_123',
          },
        },
      });
      assert.equal(badWecom.statusCode, 400);
      assert.equal(badWecom.json().error, 'invalid_wecom_sidecar_url');

      // 4. Reject unknown source kind
      const badKind = await app.inject({
        method: 'POST',
        url: '/api/v1/source-connections',
        payload: { kind: 'slack', displayName: 'Slack' },
      });
      assert.equal(badKind.statusCode, 400);
      assert.equal(badKind.json().error, 'invalid_source_kind');
    } finally {
      await app.close();
    }
  });
});

test('Embedded /api/v1/demo/* sandbox provides 1-click sample preview with 100% DB isolation and respects requireAuth', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'real.sqlite'),
      vaultDir: join(dir, 'vault'),
      keyFilePath: join(dir, 'master.key'),
      requireAuth: false,
      serveUi: true,
    });
    try {
      // Real workspace starts completely empty and advertises demoPreviewAvailable
      const realHealth = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(realHealth.statusCode, 200);
      assert.equal(realHealth.json().workspaceMode, 'workspace');
      assert.equal(realHealth.json().sampleData, false);
      assert.equal(realHealth.json().demoPreviewAvailable, true);
      assert.equal(realHealth.json().counts.connections, 0);

      // Lazily query demo sandbox brief & connections
      const demoBrief = await app.inject({ method: 'GET', url: '/api/v1/demo/brief?status=pending' });
      assert.equal(demoBrief.statusCode, 200);
      assert.ok(demoBrief.json().items.length >= 4);

      const demoConns = await app.inject({ method: 'GET', url: '/api/v1/demo/connections' });
      assert.equal(demoConns.statusCode, 200);
      assert.equal(demoConns.json().connections.length, 6);

      // Mutating a draft inside demo sandbox MUST NOT touch real workspace DB
      const demoItemId = demoBrief.json().items[0].id;
      const demoDetail = await app.inject({
        method: 'GET',
        url: `/api/v1/demo/work-items/${encodeURIComponent(demoItemId)}`,
      });
      assert.equal(demoDetail.statusCode, 200);
      assert.equal(demoDetail.json().item.id, demoItemId);
      assert.ok(Array.isArray(demoDetail.json().item.evidence) && demoDetail.json().item.evidence.length >= 1);

      // Querying a demo workItemId against real workspace MUST cleanly 404 (isolation)
      const realMiss = await app.inject({
        method: 'GET',
        url: `/api/v1/work-items/${encodeURIComponent(demoItemId)}`,
      });
      assert.equal(realMiss.statusCode, 404);

      const demoDraft = await app.inject({
        method: 'PUT',
        url: `/api/v1/demo/work-items/${encodeURIComponent(demoItemId)}/draft`,
        payload: { content: 'Demo-only draft content' },
      });
      assert.equal(demoDraft.statusCode, 200);

      // Real workspace remains 100% untouched (0 connections, 0 workItems, 0 drafts)
      const afterHealth = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(afterHealth.json().counts.connections, 0);
      assert.equal(afterHealth.json().counts.workItems, 0);
      assert.equal(afterHealth.json().counts.drafts, 0);
    } finally {
      await app.close();
    }

    // Under requireAuth: true, /api/v1/demo/* is also protected by auth guard
    const authApp = buildApp({
      dbPath: join(dir, 'auth.sqlite'),
      vaultDir: join(dir, 'vault-auth'),
      keyFilePath: join(dir, 'master-auth.key'),
      requireAuth: true,
      adminKey: 'admin-demo-auth-test',
      serveUi: false,
    });
    try {
      const blocked = await authApp.inject({ method: 'GET', url: '/api/v1/demo/brief' });
      assert.equal(blocked.statusCode, 401);
    } finally {
      await authApp.close();
    }
  });
});
