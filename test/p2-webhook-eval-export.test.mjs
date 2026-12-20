import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildApp } from '../src/server/app.mjs';

const execFileAsync = promisify(execFile);
const RUN_EVAL_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../eval/run.mjs');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-p2-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('P2-1: Webhook/Agent source enforces per-connection secret under requireAuth, ingests structured payloads, judges into brief, and blocks when revoked', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'webhook.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');
    const adminKey = 'admin-p2-webhook-key';

    const app = buildApp({
      dbPath,
      vaultDir,
      keyFilePath,
      requireAuth: true,
      adminKey,
      serveUi: false,
    });

    try {
      const adminHeaders = { 'x-briefdesk-admin-key': adminKey };

      // 1. Register a generic Webhook / Agent report source
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/source-connections',
        headers: adminHeaders,
        payload: {
          kind: 'webhook',
          displayName: '晨间健康与调研汇报',
          defaultProjectName: '每日个人简报',
        },
      });
      assert.equal(createRes.statusCode, 201);
      const created = createRes.json();
      assert.equal(created.ok, true);
      assert.equal(created.connection.channel, 'webhook');
      assert.ok(created.webhook.secret.startsWith('bdwh_'));
      const ingestPath = created.webhook.ingestPath;
      const secret = created.webhook.secret;
      const connId = created.connection.id;

      // Secret MUST NOT appear in GET /api/v1/connections
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/connections',
        headers: adminHeaders,
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.body.includes(secret), false, 'Webhook secret must never leak via GET /connections');

      // 2. Reject push with missing or wrong secret (401)
      const noSecret = await app.inject({
        method: 'POST',
        url: ingestPath,
        payload: { title: 'Unauthorized Push', text: 'Should fail' },
      });
      assert.equal(noSecret.statusCode, 401);
      assert.equal(noSecret.json().error, 'invalid_webhook_secret');

      const badSecret = await app.inject({
        method: 'POST',
        url: ingestPath,
        headers: { 'x-briefdesk-webhook-secret': 'bdwh_wrong_secret_123456' },
        payload: { title: 'Bad Secret Push', text: 'Should fail' },
      });
      assert.equal(badSecret.statusCode, 401);

      // 3. Push structured payload (like Health Auto Export / external Agent) WITHOUT device Bearer token
      const pushRes = await app.inject({
        method: 'POST',
        url: ingestPath,
        headers: { 'x-briefdesk-webhook-secret': secret },
        payload: {
          id: 'health_2026_12_20',
          title: '晨间睡眠与 HRV 数据汇报',
          sender: 'Health Auto Export Agent',
          summary: '昨晚深度睡眠 1.8 小时，静息心率 56 bpm，恢复状态良好。',
          metrics: { sleepHours: 7.4, restingHr: 56, hrvMs: 68 },
        },
      });
      assert.equal(pushRes.statusCode, 200);
      const pushJson = pushRes.json();
      assert.equal(pushJson.ok, true);
      assert.equal(pushJson.receivedCount, 1);
      assert.equal(pushJson.insertedCount, 1);
      assert.ok(pushJson.jobId);

      // 4. Process queued judgment job -> appears in Brief with verbatim evidence
      const procRes = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs/process-next',
        headers: adminHeaders,
        payload: {},
      });
      assert.equal(procRes.statusCode, 200);
      assert.equal(procRes.json().processed, true);

      const briefRes = await app.inject({
        method: 'GET',
        url: '/api/v1/brief?status=all',
        headers: adminHeaders,
      });
      assert.equal(briefRes.statusCode, 200);
      assert.equal(briefRes.json().items.length, 1);

      // 5. Revoke connection -> subsequent webhook pushes are strictly blocked (403)
      app.store.updateConnectionStatus({ connectionId: connId, status: 'revoked' });
      const afterRevoke = await app.inject({
        method: 'POST',
        url: ingestPath,
        headers: { 'x-briefdesk-webhook-secret': secret },
        payload: { title: 'Post-revoke push', text: 'Must be blocked' },
      });
      assert.equal(afterRevoke.statusCode, 403);
      assert.equal(afterRevoke.json().error, 'webhook_connection_revoked');

      // Audit log captured auth failures, successful ingest, and revocation
      const auditRes = await app.inject({
        method: 'GET',
        url: '/api/v1/audit/events',
        headers: adminHeaders,
      });
      const actions = new Set(auditRes.json().events.map((e) => e.action));
      assert.ok(actions.has('webhook_source_created'));
      assert.ok(actions.has('webhook_auth_failed'));
      assert.ok(actions.has('webhook_ingested'));
      assert.ok(actions.has('connection_revoked'));
    } finally {
      await app.close();
    }
  });
});

test('P2-2: POST /api/v1/work-items/:id/export-eval redacts PII, excludes revoked sources, saves JSON, and runs cleanly in eval/run.mjs --extra-dir', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'eval-export.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');

    const app = buildApp({
      dbPath,
      vaultDir,
      keyFilePath,
      requireAuth: false,
      serveUi: false,
    });

    try {
      // Seed one authorized email with PII + one revoked WeCom message
      await app.store.ingestSources({
        connection: { id: 'conn_mail_auth', channel: 'email', displayName: '工作邮箱' },
        project: { id: 'proj_secret_apollo', name: 'Apollo 融资' },
        sources: [
          {
            id: 'sv_pii_mail',
            nativeId: 'm_pii_1',
            version: 1,
            channel: 'email',
            occurredAt: '2026-12-20T08:30:00Z',
            sender: {
              channel: 'email',
              nativeId: 'zhang.wei@acmecap.cn',
              displayName: '张伟',
              attrs: [
                { type: 'email', rawValue: 'zhang.wei@acmecap.cn', authority: 'verified' },
                { type: 'company', rawValue: '恒星资本', authority: 'verified' },
              ],
            },
            text: '你好，我是恒星资本张伟（zhang.wei@acmecap.cn，手机 13812345678）。请本周内发一份 Apollo 融资更新版条款清单。',
          },
        ],
      });

      await app.store.ingestSources({
        connection: { id: 'conn_revoked_chat', channel: 'wecom', displayName: '已撤权群' },
        sources: [
          {
            id: 'sv_revoked_secret',
            nativeId: 'wc_rev_1',
            version: 1,
            channel: 'wecom',
            occurredAt: '2026-12-20T08:40:00Z',
            sender: { channel: 'wecom', nativeId: 'w_rev', displayName: '内部合规' },
            text: 'SECRET_REVOKED_FLOOR_PRICE_9999',
          },
        ],
      });
      app.store.updateConnectionStatus({ connectionId: 'conn_revoked_chat', status: 'revoked' });

      const person = app.store.listPeople().find((p) => p.display_name === '张伟');
      const wi = app.store.upsertWorkItem({
        publishKey: 'wi:test:pii-export',
        personId: person.id,
        projectId: 'proj_secret_apollo',
        status: 'published',
        title: '跟进张伟（恒星资本）Apollo 融资条款清单',
        summary: '恒星资本张伟请求本周内更新 Apollo 融资条款清单，邮箱 zhang.wei@acmecap.cn。',
        candidate: {
          title: '跟进张伟（恒星资本）Apollo 融资条款清单',
          summary: '恒星资本张伟请求本周内更新 Apollo 融资条款清单。',
          person: '张伟',
          project: 'Apollo 融资',
          recommendation: '本周内整理并回复张伟更新版条款清单。',
          strategy: '确认核心条款后通过邮件发送。',
          nextStep: '核对最新版本并回复。',
          citations: [
            { sourceId: 'sv_pii_mail', version: 1, quote: '请本周内发一份 Apollo 融资更新版条款清单。' },
            { sourceId: 'sv_revoked_secret', version: 1, quote: 'SECRET_REVOKED_FLOOR_PRICE_9999' },
          ],
        },
        citations: [
          { sourceVersionId: 'sv_pii_mail', quote: '请本周内发一份 Apollo 融资更新版条款清单。' },
          { sourceVersionId: 'sv_revoked_secret', quote: 'SECRET_REVOKED_FLOOR_PRICE_9999' },
        ],
      });

      const exportRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${encodeURIComponent(wi.id)}/export-eval`,
        payload: {
          saveToCustomDir: true,
          note: '张伟的条款清单回归验证',
        },
      });
      assert.equal(exportRes.statusCode, 200);
      const body = exportRes.json();
      assert.equal(body.ok, true);
      assert.ok(body.savedPath);
      await access(body.savedPath);

      const serialized = JSON.stringify(body.evalCase);
      // PII & revoked content MUST NOT appear anywhere in the exported Eval case
      assert.equal(serialized.includes('张伟'), false, 'Person name must be redacted');
      assert.equal(serialized.includes('恒星资本'), false, 'Company name must be redacted');
      assert.equal(serialized.includes('zhang.wei@acmecap.cn'), false, 'Email must be redacted');
      assert.equal(serialized.includes('13812345678'), false, 'Phone number must be redacted');
      assert.equal(serialized.includes('SECRET_REVOKED_FLOOR_PRICE_9999'), false, 'Revoked text must be excluded');
      assert.equal(body.evalCase.sources.length, 1);

      // Run eval/run.mjs with --extra-dir against the exported case and verify it passes 100%!
      const { stdout } = await execFileAsync(process.execPath, [
        RUN_EVAL_SCRIPT,
        '--provider', 'mock',
        '--extra-dir', join(dir, 'custom-evals'),
        '--cases', body.evalCase.id,
      ]);
      assert.match(stdout, /Cases:\s*1/);
      assert.match(stdout, /staged_tiered_review\s*\|\s*1\/1\s*\(100\.0%\)/);
    } finally {
      await app.close();
    }
  });
});
