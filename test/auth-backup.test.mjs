import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BACKUP_MAGIC, createEncryptedBackup, restoreEncryptedBackup } from '../src/db/backup.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile, readRawBlob, sha256, writeRawBlob } from '../src/db/vault.mjs';
import {
  createPairingCode,
  exchangePairingCode,
  listDeviceSessions,
  revokeDeviceSession,
  verifySessionToken,
} from '../src/server/auth.mjs';
import { buildApp } from '../src/server/app.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m56-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Auth & pairing lifecycle: one-time pairing codes, hashed secrets at rest, requireAuth enforcement & instant session revocation', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'auth.sqlite');
    const vaultDir = join(dir, 'vault');
    const adminKey = 'bd_admin_secret_key_2026';

    const app = buildApp({
      dbPath,
      vaultDir,
      requireAuth: true,
      adminKey,
    });

    try {
      // 1. Health & non-API UI routes remain accessible without Bearer token
      const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().ok, true);
      assert.equal(health.json().requireAuth, true);

      // 2. Protected endpoints reject unauthenticated callers
      for (const req of [
        { method: 'GET', url: '/api/v1/brief' },
        { method: 'GET', url: '/api/v1/sessions' },
        { method: 'GET', url: '/api/v1/people' },
        { method: 'POST', url: '/api/v1/pairing/codes', payload: { deviceName: 'Unauthorized' } },
      ]) {
        const res = await app.inject(req);
        assert.equal(res.statusCode, 401);
        assert.equal(res.json().error, 'session_revoked_or_invalid');
      }

      // 3. Seed one work item via store so authenticated client can inspect/edit it
      const ingested = await app.store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_colin_auth',
            nativeId: 'mail-auth-1',
            channel: 'email',
            occurredAt: '2026-06-04T09:00:00+08:00',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
            text: '请确认 Cobalt 结构方案的首版时间。',
          },
        ],
      });
      const wi = app.store.upsertWorkItem({
        publishKey: 'wi:colin:cobalt-auth',
        personId: ingested.sources[0].personId,
        projectId: 'proj_cobalt',
        status: 'published',
        title: '跟进 Colin Cobalt 结构方案',
        summary: '确认首版交付时间',
        candidate: { title: '跟进 Colin Cobalt 结构方案', person: 'Colin Ryan', project: 'Project Cobalt' },
        citations: [{ sourceVersionId: 'sv_colin_auth', quote: '请确认 Cobalt 结构方案的首版时间。' }],
      });

      // 4. Create one-time pairing code using adminKey
      const codeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        payload: { adminKey, deviceName: 'Andy MacBook Pro', ttlSeconds: 300 },
      });
      assert.equal(codeRes.statusCode, 200);
      const { code: pairingCode, id: pairingCodeId } = codeRes.json();
      assert.ok(pairingCode && pairingCode.startsWith('BD-'));

      // Verify DB stores ONLY SHA-256 hash of pairing code (never plaintext)
      const rawPairingRow = app.store.db.prepare('SELECT * FROM pairing_code WHERE id = ?').get(pairingCodeId);
      assert.ok(rawPairingRow);
      assert.notEqual(rawPairingRow.code_hash, pairingCode);
      assert.equal(rawPairingRow.code_hash, sha256(pairingCode));
      assert.equal(JSON.stringify(rawPairingRow).includes(pairingCode), false);

      // 5. Exchange pairing code for long-lived Bearer device session token
      const exchange1 = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pairingCode, deviceName: 'Andy MacBook Pro', platform: 'macos' },
      });
      assert.equal(exchange1.statusCode, 200);
      const { session: macSession, token: macToken } = exchange1.json();
      assert.ok(macSession?.id);
      assert.equal(macSession.status, 'active');
      assert.equal(macSession.deviceName, 'Andy MacBook Pro');
      assert.equal(macSession.platform, 'macos');
      assert.ok(macToken && macToken.startsWith('bds_'));

      // Verify DB stores ONLY SHA-256 hash of session token (never plaintext)
      const rawSessionRow = app.store.db.prepare('SELECT * FROM device_session WHERE id = ?').get(macSession.id);
      assert.ok(rawSessionRow);
      assert.equal(rawSessionRow.token_hash, sha256(macToken));
      assert.equal(JSON.stringify(rawSessionRow).includes(macToken), false);

      // 6. Replaying consumed pairing code OR invalid code MUST be rejected
      const replayCode = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pairingCode, deviceName: 'Attacker Device', platform: 'linux' },
      });
      assert.equal(replayCode.statusCode, 409);
      assert.equal(replayCode.json().error, 'pairing_code_consumed');

      const badCode = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: 'BD-INVALID-CODE', deviceName: 'Unknown', platform: 'macos' },
      });
      assert.equal(badCode.statusCode, 401);
      assert.equal(badCode.json().error, 'invalid_pairing_code');

      // 7. Expired pairing code MUST be rejected (tested via auth.mjs exported helpers with deterministic clock)
      const t0 = Date.parse('2026-12-11T10:00:00.000Z');
      const expCode = createPairingCode(app.store, {
        deviceName: 'Expired Mac',
        ttlMs: 60_000,
        nowMs: t0,
      });
      const expExchange = exchangePairingCode(app.store, {
        code: expCode.code,
        deviceName: 'Expired Mac',
        platform: 'macos',
        nowMs: t0 + 61_000,
      });
      assert.equal(expExchange.ok, false);
      assert.equal(expExchange.error, 'pairing_code_expired');

      // 8. Paired MacBook client accesses Brief, Detail, Draft, Decision & mints code for iPhone
      const authHeaders = { authorization: `Bearer ${macToken}` };
      const briefOk = await app.inject({ method: 'GET', url: '/api/v1/brief', headers: authHeaders });
      assert.equal(briefOk.statusCode, 200);
      assert.equal(briefOk.json().items.length, 1);

      const detailOk = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wi.id}`, headers: authHeaders });
      assert.equal(detailOk.statusCode, 200);
      assert.equal(detailOk.json().item.id, wi.id);

      const draftOk = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wi.id}/draft`,
        headers: authHeaders,
        payload: { content: 'Hi Colin，初版结构分析将于周五上午发出。' },
      });
      assert.equal(draftOk.statusCode, 200);
      assert.equal(draftOk.json().draft.content, 'Hi Colin，初版结构分析将于周五上午发出。');

      const decOk = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/decisions`,
        headers: { ...authHeaders, 'idempotency-key': 'auth-dec-1' },
        payload: { action: 'proceed', note: '已审阅草稿准备回渠道发送' },
      });
      assert.equal(decOk.statusCode, 201);

      // Pair second device using admin key (device sessions cannot mint independent pairing codes)
      const pair2 = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        headers: { 'x-briefdesk-admin-key': adminKey },
        payload: { deviceName: 'Andy iPhone' },
      });
      assert.equal(pair2.statusCode, 200);
      const ex2 = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pair2.json().code, deviceName: 'Andy iPhone', platform: 'ios' },
      });
      assert.equal(ex2.statusCode, 200);
      const iphoneToken = ex2.json().token;

      // List sessions -> shows both active sessions without exposing token_hash
      const sessList = await app.inject({ method: 'GET', url: '/api/v1/sessions', headers: authHeaders });
      assert.equal(sessList.statusCode, 200);
      assert.equal(sessList.json().sessions.length, 2);
      assert.equal(sessList.body.includes('token_hash'), false);
      assert.equal(sessList.body.includes(macToken), false);

      // 9. Revoke MacBook session -> immediate 401 on MacBook, iPhone stays active
      const revokeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${macSession.id}/revoke`,
        headers: { 'x-briefdesk-admin-key': adminKey },
      });
      assert.equal(revokeRes.statusCode, 200);
      assert.equal(revokeRes.json().revoked, true);
      assert.equal(revokeRes.json().session.status, 'revoked');

      assert.equal(verifySessionToken(app.store, macToken).valid, false);
      assert.equal(listDeviceSessions(app.store, { status: 'revoked' }).length, 1);

      for (const url of ['/api/v1/brief', `/api/v1/work-items/${wi.id}`, `/api/v1/work-items/${wi.id}/draft`]) {
        const denied = await app.inject({ method: 'GET', url, headers: authHeaders });
        assert.equal(denied.statusCode, 401);
        assert.equal(denied.json().error, 'session_revoked_or_invalid');
      }

      const iphoneStillWorks = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${iphoneToken}` },
      });
      assert.equal(iphoneStillWorks.statusCode, 200);
      assert.equal(iphoneStillWorks.json().items.length, 1);

      // Revoking via exported auth helper also works
      const revokeIphone = revokeDeviceSession(app.store, ex2.json().session.id);
      assert.equal(revokeIphone.ok, true);
      const iphoneDenied = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${iphoneToken}` },
      });
      assert.equal(iphoneDenied.statusCode, 401);
    } finally {
      await app.close();
    }
  });
});

test('Client closure APIs: brief filter/group/search/counts, person reverse timeline & notices, draft snapshots & decision replay', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'client.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // Seed Cobalt organization & Beacon organization
      app.store.db.prepare(
        `INSERT INTO organization (id, name, domains_json, aliases_json) VALUES (?, ?, ?, ?)`,
      ).run('org_cobalt', 'Cobalt Capital', '["cobalt.com"]', '[]');
      app.store.db.prepare(
        `INSERT INTO organization (id, name, domains_json, aliases_json) VALUES (?, ?, ?, ?)`,
      ).run('org_beacon', 'Beacon Partners', '["beacon.vc"]', '[]');

      // Ingest Colin sources across Email + Feishu (including a revoked source, a missing-file source, and a retracted source)
      const ingestEmail = await app.store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_colin_1',
            nativeId: 'mail-1',
            channel: 'email',
            occurredAt: '2026-06-01T09:00:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'colin@cobalt.com',
              displayName: 'Colin Ryan',
              attrs: [{ type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'signature' }],
            },
            metadata: { subject: 'Cobalt 结构条款讨论' },
            text: '希望比较溢价与票息，期待本周初版方案。',
          },
          {
            id: 'sv_colin_retracted',
            nativeId: 'mail-retracted',
            channel: 'email',
            occurredAt: '2026-06-05T10:00:00+08:00',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
            text: '这条已撤回消息不应出现在时间线。',
            retracted: true,
          },
        ],
        cursor: { scopeKey: 'INBOX', value: 'uid:10', coverageStatus: 'partial' },
      });
      const colinPersonId = ingestEmail.sources[0].personId;

      // Ingest Colin Feishu message with Z timestamp that is chronologically LATER than mail-1 (16:00+08:00 = 08:00Z)
      const ingestFeishu = await app.store.ingestSources({
        connection: { id: 'conn_feishu', channel: 'feishu', tenantKey: 't1', displayName: 'Cobalt 内部群' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_colin_2',
            nativeId: 'om_colin_2',
            channel: 'feishu',
            occurredAt: '2026-06-04T08:00:00.000Z',
            sender: {
              channel: 'feishu',
              tenantKey: 't1',
              nativeId: 'ou_colin',
              displayName: 'Colin',
              attrs: [{ type: 'email', normValue: 'colin@cobalt.com', rawValue: 'colin@cobalt.com', authority: 'authoritative', source: 'feishu_dir' }],
            },
            text: 'Any update on the Cobalt structure analysis?',
          },
        ],
      });
      assert.equal(ingestFeishu.sources[0].personId, colinPersonId);

      // Ingest a source from a connection that gets revoked, plus one whose vault file goes missing
      await app.store.ingestSources({
        connection: { id: 'conn_revoked', channel: 'wecom', displayName: '已撤权企业微信' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_colin_revoked',
            nativeId: 'wc_rev_1',
            channel: 'wecom',
            occurredAt: '2026-06-02T11:00:00+08:00',
            sender: {
              channel: 'wecom',
              nativeId: 'wm_colin',
              displayName: 'Colin WeCom',
              attrs: [{ type: 'email', normValue: 'colin@cobalt.com', rawValue: 'colin@cobalt.com', authority: 'authoritative', source: 'wecom_dir' }],
            },
            text: '机密企微沟通：撤权后不能泄露此正文。',
          },
        ],
      });
      app.store.updateConnectionStatus({ connectionId: 'conn_revoked', status: 'revoked', touchLastSyncedAt: false });

      const missingRes = await app.store.ingestSources({
        connection: { id: 'conn_missing_file', channel: 'email', displayName: '归档缺失邮箱' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_colin_missing',
            nativeId: 'mail-missing-1',
            channel: 'email',
            occurredAt: '2026-06-03T12:00:00+08:00',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
            text: '即将被删除本地文件以模拟原文缺失。',
          },
        ],
      });
      await unlink(join(dir, 'vault', missingRes.sources[0].filePath));

      // Ingest a second person Bob in Project Cobalt (for relatedPeople) and Alice in Project Beacon
      const ingestBob = await app.store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_bob_1',
            nativeId: 'mail-bob-1',
            channel: 'email',
            occurredAt: '2026-06-03T14:00:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'bob@cobalt.com',
              displayName: 'Bob Lin',
              attrs: [{ type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'signature' }],
            },
            text: 'Cobalt 尽调法律意见初稿已发。',
          },
        ],
      });
      const bobPersonId = ingestBob.sources[0].personId;

      const ingestAlice = await app.store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮' },
        project: { id: 'proj_beacon', name: 'Project Beacon' },
        sources: [
          {
            id: 'sv_alice_1',
            nativeId: 'mail-alice-1',
            channel: 'email',
            occurredAt: '2026-06-04T10:00:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'alice@beacon.vc',
              displayName: 'Alice Wu',
              attrs: [{ type: 'company', rawValue: 'Beacon Partners', authority: 'observed', source: 'signature' }],
            },
            text: 'Beacon 投委会下周二开会。',
          },
        ],
      });
      const alicePersonId = ingestAlice.sources[0].personId;

      app.store.db.prepare(`UPDATE project SET organization_id = ? WHERE id = ?`).run('org_cobalt', 'proj_cobalt');
      app.store.db.prepare(`UPDATE project SET organization_id = ? WHERE id = ?`).run('org_beacon', 'proj_beacon');

      // Create 3 work items with different statuses
      const wiCobaltPending = app.store.upsertWorkItem({
        publishKey: 'wi:cobalt:1',
        personId: colinPersonId,
        projectId: 'proj_cobalt',
        status: 'published',
        title: 'Colin Cobalt 结构分析跟进',
        summary: '比较溢价、票息与下行保护',
        candidate: {
          title: 'Colin Cobalt 结构分析跟进',
          person: 'Colin Ryan',
          project: 'Project Cobalt',
          recommendation: 'Contact Élodie about the draft',
          nextStep: 'Confirm Friday delivery',
        },
        citations: [{ sourceVersionId: 'sv_colin_1', quote: '希望比较溢价与票息，期待本周初版方案。' }],
        nowMs: 1000,
      });

      const wiBeaconVerify = app.store.upsertWorkItem({
        publishKey: 'wi:beacon:1',
        personId: alicePersonId,
        projectId: 'proj_beacon',
        status: 'pending_verification',
        title: 'Beacon 投委会材料核实',
        summary: '核实投委会议程与材料准备情况',
        candidate: { title: 'Beacon 投委会材料核实', person: 'Alice Wu', project: 'Project Beacon' },
        citations: [{ sourceVersionId: 'sv_alice_1', quote: 'Beacon 投委会下周二开会。' }],
        nowMs: 2000,
      });

      app.store.upsertWorkItem({
        publishKey: 'wi:cobalt:done',
        personId: bobPersonId,
        projectId: 'proj_cobalt',
        status: 'completed',
        title: 'Bob Cobalt 法律意见归档',
        summary: '已确认法律条款',
        candidate: { title: 'Bob Cobalt 法律意见归档', person: 'Bob Lin', project: 'Project Cobalt' },
        citations: [{ sourceVersionId: 'sv_bob_1', quote: 'Cobalt 尽调法律意见初稿已发。' }],
        nowMs: 3000,
      });

      // 1. Test /api/v1/brief filters, search & grouping
      const briefPending = await app.inject({ method: 'GET', url: '/api/v1/brief?status=pending' });
      assert.equal(briefPending.statusCode, 200);
      assert.equal(briefPending.json().items.length, 2);
      assert.equal(briefPending.json().counts.total, 3);
      assert.equal(briefPending.json().counts.pending, 2);
      assert.equal(briefPending.json().counts.completed, 1);

      const briefSearch = await app.inject({ method: 'GET', url: '/api/v1/brief?status=pending&q=Cobalt' });
      assert.equal(briefSearch.statusCode, 200);
      assert.equal(briefSearch.json().items.length, 1);
      assert.equal(briefSearch.json().items[0].id, wiCobaltPending.id);
      assert.equal(briefSearch.json().counts.pending, 1);
      assert.equal(briefSearch.json().counts.completed, 1);

      const briefCompleted = await app.inject({ method: 'GET', url: '/api/v1/brief?status=completed' });
      assert.equal(briefCompleted.statusCode, 200);
      assert.equal(briefCompleted.json().items.length, 1);

      const companySearch = await app.inject({ method: 'GET', url: '/api/v1/brief?q=Cobalt%20Capital' });
      assert.equal(companySearch.statusCode, 200);
      assert.equal(companySearch.json().items.length, 2);
      assert.ok(companySearch.json().items.some(({ id }) => id === wiCobaltPending.id));
      assert.equal(companySearch.json().counts.total, 2);

      for (const keyword of ['ÉLODIE', 'friday delivery']) {
        const result = await app.inject({ method: 'GET', url: `/api/v1/brief?q=${encodeURIComponent(keyword)}` });
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.json().items.map(({ id }) => id), [wiCobaltPending.id]);
        assert.equal(result.json().counts.total, 1);
      }

      const briefPage = await app.inject({ method: 'GET', url: '/api/v1/brief?limit=2' });
      assert.equal(briefPage.statusCode, 200);
      assert.equal(briefPage.json().items.length, 2);
      assert.equal(briefPage.json().counts.total, 3);
      assert.ok(briefPage.json().nextCursor);
      const briefNextPage = await app.inject({
        method: 'GET',
        url: `/api/v1/brief?limit=2&cursor=${encodeURIComponent(briefPage.json().nextCursor)}`,
      });
      assert.equal(briefNextPage.statusCode, 200);
      assert.equal(briefNextPage.json().items.length, 1);
      assert.equal(briefNextPage.json().nextCursor, undefined);
      assert.equal('channels_json' in briefPage.json().items[0], false);
      assert.equal('latest_event_id' in briefPage.json().items[0], false);
      assert.deepEqual(briefPage.json().items[0].channels, ['email']);
      assert.deepEqual(
        [...briefPage.json().items, ...briefNextPage.json().items].map(({ id }) => id),
        app.store.queryBrief().items.map(({ id }) => id),
      );
      const sharedUpdatedAt = '2026-06-05T00:00:00.000Z';
      app.store.db.prepare('UPDATE work_item SET updated_at = ?').run(sharedUpdatedAt);
      const stableFirstPage = await app.inject({ method: 'GET', url: '/api/v1/brief?limit=1' });
      const stableSecondPage = await app.inject({
        method: 'GET',
        url: `/api/v1/brief?limit=2&cursor=${encodeURIComponent(stableFirstPage.json().nextCursor)}`,
      });
      assert.equal(stableFirstPage.json().items.length, 1);
      assert.equal(stableSecondPage.json().items.length, 2);
      assert.deepEqual(
        [...stableFirstPage.json().items, ...stableSecondPage.json().items].map(({ id }) => id),
        app.store.queryBrief().items.map(({ id }) => id),
      );
      const badCursor = await app.inject({ method: 'GET', url: '/api/v1/brief?cursor=invalid' });
      assert.equal(badCursor.statusCode, 400);
      assert.equal(badCursor.json().error, 'invalid_cursor');
      const badLimit = await app.inject({ method: 'GET', url: '/api/v1/brief?limit=1.5' });
      assert.equal(badLimit.statusCode, 400);
      assert.equal(badLimit.json().error, 'invalid_limit');

      for (const groupBy of ['person', 'project', 'company', 'event']) {
        const grouped = await app.inject({ method: 'GET', url: `/api/v1/brief?groupBy=${groupBy}` });
        assert.equal(grouped.statusCode, 200);
        assert.ok(Array.isArray(grouped.json().groups));
        assert.ok(grouped.json().groups.length >= 2);
      }

      const pagedCompanyGroups = await app.inject({ method: 'GET', url: '/api/v1/brief?groupBy=company&limit=1' });
      assert.equal(pagedCompanyGroups.statusCode, 200);
      assert.equal(pagedCompanyGroups.json().items.length, 1);
      assert.equal(pagedCompanyGroups.json().groups.length, 1);
      assert.equal(pagedCompanyGroups.json().groups[0].items.length, 1);
      assert.equal(pagedCompanyGroups.json().counts.total, 3);

      // 2. Test /api/v1/people/:id & /api/v1/people/:id/timeline
      const personDetail = await app.inject({ method: 'GET', url: `/api/v1/people/${colinPersonId}` });
      assert.equal(personDetail.statusCode, 200);
      const pBody = personDetail.json();
      assert.equal(pBody.person.company, 'Cobalt Capital');
      assert.equal(pBody.projects.length, 1);
      assert.equal(pBody.projects[0].id, 'proj_cobalt');
      assert.equal(pBody.workItems.length, 1);
      assert.ok(pBody.relatedPeople.some((rp) => rp.id === bobPersonId));
      assert.ok(!pBody.relatedPeople.some((rp) => rp.id === alicePersonId));

      const timelineRes = await app.inject({ method: 'GET', url: `/api/v1/people/${colinPersonId}/timeline` });
      assert.equal(timelineRes.statusCode, 200);
      const tl = timelineRes.json().timeline;
      // 4 non-retracted sources (retracted mail MUST NOT appear)
      assert.equal(tl.length, 4);
      assert.equal(tl.some((e) => e.sourceVersionId === 'sv_colin_retracted'), false);
      // Reverse chronological order: 2026-06-04T08:00Z (16:00+08) > 06-03 > 06-02 > 06-01
      assert.deepEqual(
        tl.map((e) => e.sourceVersionId),
        ['sv_colin_2', 'sv_colin_missing', 'sv_colin_revoked', 'sv_colin_1'],
      );
      // Revoked source keeps confidentiality boundary (authorized=false, summary=null)
      const revEntry = tl.find((e) => e.sourceVersionId === 'sv_colin_revoked');
      assert.equal(revEntry.authorized, false);
      assert.equal(revEntry.availability, 'unauthorized');
      assert.equal(revEntry.summary, null);
      assert.equal(JSON.stringify(revEntry).includes('撤权后不能泄露此正文'), false);
      assert.ok(revEntry.availabilityNotice.includes('撤权'));
      // Missing source file reports missing notice without crashing
      const missingEntry = tl.find((e) => e.sourceVersionId === 'sv_colin_missing');
      assert.equal(missingEntry.availability, 'missing');
      assert.ok(missingEntry.availabilityNotice.includes('缺失'));
      // Available source shows excerpt, sourceName & relatedWorkItems
      const availEntry = tl.find((e) => e.sourceVersionId === 'sv_colin_1');
      assert.equal(availEntry.availability, 'available');
      assert.equal(availEntry.sourceName, 'Outlook 企业邮');
      assert.ok(availEntry.summary.includes('溢价'));
      assert.equal(availEntry.relatedWorkItems[0].id, wiCobaltPending.id);
      // sourceNotices surface unauthorized, missing_source & coverage_gap
      assert.ok(timelineRes.json().sourceNotices.some((n) => n.type === 'unauthorized'));
      assert.ok(timelineRes.json().sourceNotices.some((n) => n.type === 'missing_source'));
      assert.ok(timelineRes.json().sourceNotices.some((n) => n.type === 'coverage_gap'));

      // 3. Test GET / PUT /api/v1/work-items/:id/draft
      const draftEmpty = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiCobaltPending.id}/draft` });
      assert.equal(draftEmpty.statusCode, 200);
      assert.equal(draftEmpty.json().exists, false);
      assert.equal(draftEmpty.json().draft, null);
      assert.equal(draftEmpty.json().currentSourceVersionsKey, 'sv_colin_1@v1');

      const draftSave1 = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wiCobaltPending.id}/draft`,
        payload: { content: '初稿：将在明天发送溢价与票息测算表。' },
      });
      assert.equal(draftSave1.statusCode, 200);
      assert.equal(draftSave1.json().draft.sourceVersionsKey, 'sv_colin_1@v1');
      assert.equal(draftSave1.json().draft.sourceVersionsChanged, false);

      const draftGet1 = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiCobaltPending.id}/draft` });
      assert.equal(draftGet1.statusCode, 200);
      assert.equal(draftGet1.json().exists, true);
      assert.equal(draftGet1.json().draft.content, '初稿：将在明天发送溢价与票息测算表。');

      // Updating draft persists updated text & work-item detail includes it
      await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${wiCobaltPending.id}/draft`,
        payload: { content: '终稿：请查收 Cobalt 结构方案初版。', updatedBy: 'andy' },
      });
      const detailWithDraft = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiCobaltPending.id}` });
      assert.equal(detailWithDraft.statusCode, 200);
      assert.equal(detailWithDraft.json().item.draft.content, '终稿：请查收 Cobalt 结构方案初版。');

      // 4. Test idempotency key conflict across distinct work items -> 409
      const d1 = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiCobaltPending.id}/decisions`,
        payload: { action: 'defer', note: '延后半天', idempotencyKey: 'shared-idem-key' },
      });
      assert.equal(d1.statusCode, 201);

      const dReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiCobaltPending.id}/decisions`,
        payload: { action: 'defer', note: '延后半天', idempotencyKey: 'shared-idem-key' },
      });
      assert.equal(dReplay.statusCode, 200);
      assert.equal(dReplay.json().idempotentReplay, true);

      const dConflict = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiBeaconVerify.id}/decisions`,
        payload: { action: 'verify', idempotencyKey: 'shared-idem-key' },
      });
      assert.equal(dConflict.statusCode, 409);
      assert.equal(dConflict.json().error, 'idempotency_key_conflict');
    } finally {
      await app.close();
    }
  });
});

test('Encrypted backup, verifyOnly, restore to new directory (cross-channel, .eml blob, cursors, queue, credentials, sessions) & tamper/wrong-key rejection', async () => {
  await withTempDir(async (dir) => {
    const srcDbPath = join(dir, 'src', 'briefdesk.sqlite');
    const srcVaultDir = join(dir, 'src', 'vault');
    const srcKeyFile = join(dir, 'src', 'master.key');
    const backupFile = join(dir, 'backups', 'snapshot.bdbak');
    const recoveryKey = 'BriefDesk-Recovery-Key-2026-Strong!';
    const wrongRecoveryKey = 'BriefDesk-Wrong-Key-2026!';

    const store = createStore({ dbPath: srcDbPath, vaultDir: srcVaultDir, keyFilePath: srcKeyFile });
    let expectedEmlHash;
    let expectedEmlRelPath;
    let expectedJsonRelPath;
    let expectedJsonHash;
    let wiId;
    let sessionToken;
    let secretImapPass = 'imap_super_secret_restore_test';
    let secretFeishu = 'feishu_super_secret_restore_test';

    try {
      // Save encrypted credentials
      store.upsertConnectionConfig({
        id: 'conn_imap_1',
        channel: 'email',
        displayName: '腾讯企业邮',
        scope: { folders: ['INBOX'] },
        credential: {
          kind: 'imap',
          imap: { host: 'imap.exmail.qq.com', port: 993, auth: { user: 'andy@company.com', pass: secretImapPass } },
        },
      });
      store.upsertConnectionConfig({
        id: 'conn_feishu_1',
        channel: 'feishu',
        tenantKey: 'tenant_1',
        displayName: 'Cobalt 内部群',
        scope: { chatIds: ['oc_cobalt'] },
        credential: {
          kind: 'feishu_app',
          appId: 'cli_cobalt_1',
          appSecret: secretFeishu,
        },
      });

      // Write raw .eml blob into vault
      const rawEml = Buffer.from(
        'From: Colin Ryan <colin@cobalt.com>\r\nTo: Andy <andy@company.com>\r\nSubject: Cobalt Snapshot Test\r\nMessage-ID: <snap-eml-1@cobalt.com>\r\n\r\nRaw EML payload for backup SHA-256 verification.\r\n',
        'utf8',
      );
      const emlBlob = await writeRawBlob(srcVaultDir, rawEml, 'eml');
      expectedEmlHash = emlBlob.contentHash;
      expectedEmlRelPath = emlBlob.relativePath;

      // Ingest email + Feishu sources with cursor & queued job
      const res1 = await store.ingestSources({
        connection: { id: 'conn_imap_1', channel: 'email', displayName: '腾讯企业邮' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_bak_email',
            nativeId: 'INBOX:501:42',
            channel: 'email',
            occurredAt: '2026-06-01T09:30:00+08:00',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
            metadata: { emlPath: expectedEmlRelPath, emlHash: expectedEmlHash },
            mailClue: {
              folder: 'INBOX',
              uidValidity: '501',
              uid: 42,
              messageId: '<snap-eml-1@cobalt.com>',
              fromAddress: 'colin@cobalt.com',
            },
            text: '需要本周确认 Cobalt 结构条款。',
          },
        ],
        cursor: { scopeKey: 'INBOX', value: JSON.stringify({ uidValidity: '501', lastUid: 42 }), coverageStatus: 'complete' },
      });
      expectedJsonRelPath = res1.sources[0].filePath;
      expectedJsonHash = res1.sources[0].contentHash;

      const res2 = await store.ingestSources({
        connection: { id: 'conn_feishu_1', channel: 'feishu', tenantKey: 'tenant_1', displayName: 'Cobalt 内部群' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_bak_feishu',
            nativeId: 'om_bak_1',
            channel: 'feishu',
            occurredAt: '2026-06-04T15:10:00+08:00',
            sender: {
              channel: 'feishu',
              tenantKey: 'tenant_1',
              nativeId: 'ou_colin',
              displayName: 'Colin',
              attrs: [{ type: 'email', normValue: 'colin@cobalt.com', rawValue: 'colin@cobalt.com', authority: 'authoritative', source: 'feishu_dir' }],
            },
            text: '群里同步一下进度。',
          },
        ],
        cursor: { scopeKey: 'oc_cobalt', value: 'ts:1780557000', coverageStatus: 'complete' },
      });
      // Authoritative R2 email auto-links both channels to the same person
      assert.equal(res1.sources[0].personId, res2.sources[0].personId);

      // Enqueue an extra pending job, publish a work item, save draft, record decision, pair device session
      store.enqueueJob({ type: 'resummarize_person', dedupeKey: 'bak-extra-job', payload: { personId: res1.sources[0].personId } });
      const wi = store.upsertWorkItem({
        publishKey: 'wi:bak:cobalt',
        personId: res1.sources[0].personId,
        projectId: 'proj_cobalt',
        status: 'published',
        title: 'Cobalt 备份恢复验证事项',
        summary: '验证跨渠道工作项与引文一致性',
        candidate: { title: 'Cobalt 备份恢复验证事项', person: 'Colin Ryan', project: 'Project Cobalt' },
        citations: [
          { sourceVersionId: 'sv_bak_email', quote: '需要本周确认 Cobalt 结构条款。' },
          { sourceVersionId: 'sv_bak_feishu', quote: '群里同步一下进度。' },
        ],
      });
      wiId = wi.id;
      store.saveWorkItemDraft({ workItemId: wiId, content: '已核对双源原文，准备发送确认邮件。' });
      store.recordDecision({ workItemId: wiId, action: 'proceed', note: '继续推进', idempotencyKey: 'bak-dec-1' });

      const pairCode = store.createPairingCode({ deviceName: 'Migrated Mac' });
      const sessRes = store.exchangePairingCode({ code: pairCode.code, deviceName: 'Migrated Mac', platform: 'macos' });
      sessionToken = sessRes.token;

      // IMPORTANT: Keep active WAL store OPEN while creating backup to prove VACUUM INTO snapshots live WAL cleanly!
      const bakRes = await createEncryptedBackup({
        dbPath: srcDbPath,
        vaultDir: srcVaultDir,
        outputPath: backupFile,
        recoveryKey,
        keyFilePath: srcKeyFile,
      });
      assert.equal(bakRes.ok, true);
      assert.equal(bakRes.vaultFileCount, 3); // 2 JSON source files + 1 .eml blob
      assert.equal(bakRes.hasMasterKey, true);

      // Backup file starts with magic header and leaks zero plaintext evidence/secrets
      const rawBackupBuf = await readFile(backupFile);
      assert.equal(rawBackupBuf.subarray(0, BACKUP_MAGIC.length).toString('ascii'), BACKUP_MAGIC);
      assert.equal(rawBackupBuf.includes(secretImapPass), false);
      assert.equal(rawBackupBuf.includes(secretFeishu), false);
      assert.equal(rawBackupBuf.includes('Raw EML payload'), false);
    } finally {
      store.close();
    }

    // 1. verifyOnly dry-run succeeds cleanly
    const verified = await restoreEncryptedBackup({
      backupPath: backupFile,
      recoveryKey,
      verifyOnly: true,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.verified, true);
    assert.equal(verified.verifyOnly, true);
    assert.equal(verified.integrityCheck, 'ok');
    assert.equal(verified.vaultFilesVerified, 3);

    // 2. Sentinel target directory MUST stay intact when wrong key or tampered backup is rejected
    const sentinelDbPath = join(dir, 'sentinel', 'briefdesk.sqlite');
    const sentinelVaultDir = join(dir, 'sentinel', 'vault');
    const sentinelStore = createStore({ dbPath: sentinelDbPath, vaultDir: sentinelVaultDir });
    sentinelStore.upsertConnectionConfig({ id: 'conn_keep_me', channel: 'feishu', displayName: '不能被破坏' });
    sentinelStore.close();

    await assert.rejects(
      () =>
        restoreEncryptedBackup({
          backupPath: backupFile,
          targetDbPath: sentinelDbPath,
          targetVaultDir: sentinelVaultDir,
          recoveryKey: wrongRecoveryKey,
        }),
      (err) => err.code === 'backup_decryption_failed',
    );

    // Tamper ciphertext byte in backup copy
    const tamperedFile = join(dir, 'backups', 'tampered.bdbak');
    const origBytes = await readFile(backupFile);
    const tamperedBytes = Buffer.from(origBytes);
    tamperedBytes[tamperedBytes.length - 10] ^= 0xff;
    await writeFile(tamperedFile, tamperedBytes);

    await assert.rejects(
      () =>
        restoreEncryptedBackup({
          backupPath: tamperedFile,
          targetDbPath: sentinelDbPath,
          targetVaultDir: sentinelVaultDir,
          recoveryKey,
        }),
      (err) => err.code === 'backup_decryption_failed',
    );

    // Verify sentinel DB was NOT touched
    const sentinelCheck = createStore({ dbPath: sentinelDbPath, vaultDir: sentinelVaultDir });
    assert.equal(sentinelCheck.listConnections()[0].id, 'conn_keep_me');
    sentinelCheck.close();

    // 3. Restore to a brand new directory & boot full API server with requireAuth: true
    const targetDbPath = join(dir, 'restored-host', 'briefdesk.sqlite');
    const targetVaultDir = join(dir, 'restored-host', 'vault');
    const restoreRes = await restoreEncryptedBackup({
      backupPath: backupFile,
      targetDbPath,
      targetVaultDir,
      recoveryKey,
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restored, true);
    assert.equal(restoreRes.integrityCheck, 'ok');
    assert.equal(restoreRes.vaultFilesRestored, 3);

    if (process.platform !== 'win32') {
      const keyStat = await stat(join(dir, 'restored-host', 'master.key'));
      assert.equal(keyStat.mode & 0o777, 0o600);
    }

    const restoredApp = buildApp({
      dbPath: targetDbPath,
      vaultDir: targetVaultDir,
      requireAuth: true,
    });
    try {
      // Previously paired device token STILL works on the restored host
      const authHeaders = { authorization: `Bearer ${sessionToken}` };
      const health = await restoredApp.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().journalMode, 'wal');

      // Work item, cross-channel evidence, draft & decisions all match
      const wiDetail = await restoredApp.inject({
        method: 'GET',
        url: `/api/v1/work-items/${wiId}`,
        headers: authHeaders,
      });
      assert.equal(wiDetail.statusCode, 200);
      const item = wiDetail.json().item;
      assert.equal(item.evidence.length, 2);
      assert.equal(item.draft.content, '已核对双源原文，准备发送确认邮件。');
      assert.equal(item.decisions.length, 1);

      // Sync cursors & queue preserved
      const imapCursor = restoredApp.store.getSyncCursor('conn_imap_1', 'INBOX');
      assert.equal(imapCursor.parsedValue.lastUid, 42);
      assert.ok(restoredApp.store.getStats().counts.jobsPending >= 1);

      // Encrypted credentials decrypt cleanly using restored master.key
      const decImap = restoredApp.store.loadConnectionCredential('conn_imap_1');
      assert.equal(decImap.data.imap.auth.pass, secretImapPass);
      const decFeishu = restoredApp.store.loadConnectionCredential('conn_feishu_1');
      assert.equal(decFeishu.data.appSecret, secretFeishu);

      // Vault JSON and raw .eml blob SHA-256 integrity verified byte-for-byte
      const jsonEv = await readEvidenceFile(targetVaultDir, expectedJsonRelPath, expectedJsonHash);
      assert.equal(jsonEv.text, '需要本周确认 Cobalt 结构条款。');
      const restoredEml = await readRawBlob(targetVaultDir, expectedEmlRelPath, expectedEmlHash);
      assert.equal(sha256(restoredEml), expectedEmlHash);
      assert.ok(restoredEml.toString('utf8').includes('Raw EML payload'));
    } finally {
      await restoredApp.close();
    }

    // 4. Also verify 32-byte Buffer / hex recoveryKey format roundtrip
    const hexKey = randomBytes(32).toString('hex');
    const hexBak = join(dir, 'backups', 'hex-key.bdbak');
    await createEncryptedBackup({
      dbPath: targetDbPath,
      vaultDir: targetVaultDir,
      outputPath: hexBak,
      recoveryKey: Buffer.from(hexKey, 'hex'),
    });
    const hexVerify = await restoreEncryptedBackup({
      backupPath: hexBak,
      recoveryKey: hexKey,
      verifyOnly: true,
    });
    assert.equal(hexVerify.ok, true);
    assert.equal(hexVerify.integrityCheck, 'ok');
  });
});

test('CLI (src/cli.mjs): preflight, pair, sync, backup, verify-backup & restore subcommands work end-to-end', async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, 'instance');
    const dbPath = join(dataDir, 'briefdesk.sqlite');
    const vaultDir = join(dataDir, 'vault');
    const backupPath = join(dir, 'cli-backup.bdbak');
    const restoreDbPath = join(dir, 'cli-restored', 'briefdesk.sqlite');
    const restoreVaultDir = join(dir, 'cli-restored', 'vault');
    const cliPath = join(REPO_ROOT, 'src', 'cli.mjs');
    const recKey = 'cli-test-recovery-key-999';

    // Seed one source into the instance so vaultDir & DB both have real records
    const seedStore = createStore({ dbPath, vaultDir });
    await seedStore.ingestSources({
      connection: { id: 'conn_cli_seed', channel: 'email', displayName: 'CLI 邮箱' },
      sources: [
        {
          id: 'sv_cli_1',
          nativeId: 'cli-mail-1',
          channel: 'email',
          occurredAt: '2026-06-04T12:00:00+08:00',
          sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin' },
          text: 'CLI 备份恢复验证原文。',
        },
      ],
    });
    seedStore.updateConnectionStatus({ connectionId: 'conn_cli_seed', status: 'paused', touchLastSyncedAt: false });
    seedStore.close();

    // 1. preflight
    const pf = await execFileAsync(process.execPath, [
      cliPath,
      'preflight',
      '--data-dir', dataDir,
      '--provider', 'mock',
      '--json',
    ], { cwd: REPO_ROOT });
    const pfJson = JSON.parse(pf.stdout);
    assert.equal(pfJson.ok, true);
    assert.equal(pfJson.schemaValid, true);

    // 2. pair
    const pair = await execFileAsync(process.execPath, [
      cliPath,
      'pair',
      '--data-dir', dataDir,
      '--device', 'CLI Test Mac',
      '--json',
    ], { cwd: REPO_ROOT });
    const pairJson = JSON.parse(pair.stdout);
    assert.equal(pairJson.ok, true);
    assert.ok(pairJson.code.startsWith('BD-'));

    // 3. sync (paused connection skips cleanly & exits 0)
    const syncRes = await execFileAsync(process.execPath, [
      cliPath,
      'sync',
      '--data-dir', dataDir,
      '--json',
    ], { cwd: REPO_ROOT });
    const syncJson = JSON.parse(syncRes.stdout);
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.sync.skipped, 1);

    // 4. backup
    const bak = await execFileAsync(process.execPath, [
      cliPath,
      'backup',
      '--data-dir', dataDir,
      '--out', backupPath,
      '--recovery-key', recKey,
      '--json',
    ], { cwd: REPO_ROOT });
    const bakJson = JSON.parse(bak.stdout);
    assert.equal(bakJson.ok, true);
    assert.equal(bakJson.vaultFileCount, 1);
    assert.equal(existsSync(backupPath), true);

    // 5. verify-backup
    const ver = await execFileAsync(process.execPath, [
      cliPath,
      'verify-backup',
      '--in', backupPath,
      '--recovery-key', recKey,
      '--json',
    ], { cwd: REPO_ROOT });
    const verJson = JSON.parse(ver.stdout);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.integrityCheck, 'ok');
    assert.equal(verJson.vaultFilesVerified, 1);

    // 6. restore
    const rst = await execFileAsync(process.execPath, [
      cliPath,
      'restore',
      '--in', backupPath,
      '--target-db', restoreDbPath,
      '--target-vault', restoreVaultDir,
      '--recovery-key', recKey,
      '--json',
    ], { cwd: REPO_ROOT });
    const rstJson = JSON.parse(rst.stdout);
    assert.equal(rstJson.ok, true);
    assert.equal(rstJson.restored, true);
    assert.equal(rstJson.vaultFilesRestored, 1);
    assert.equal(existsSync(restoreDbPath), true);
    assert.equal(existsSync(restoreVaultDir), true);
  });
});

test('Sliding-window rate limiter enforces 429 Retry-After and createPairingCode prunes >24h expired codes', async () => {
  await withTempDir(async (dir) => {
    let clockMs = Date.parse('2026-06-10T10:00:00Z');
    const app = buildApp({
      dbPath: join(dir, 'rate.sqlite'),
      vaultDir: join(dir, 'vault'),
      rateLimit: {
        now: () => clockMs,
        rules: [
          {
            name: 'pairing_exchange',
            method: 'POST',
            match: (path) => path === '/api/v1/pairing/exchange',
            windowMs: 60_000,
            max: 2,
          },
        ],
      },
    });
    try {
      // Create an old expired pairing code (>24h old), then create a fresh one -> old code should be pruned
      app.store.createPairingCode({
        deviceName: 'Old Device',
        nowMs: clockMs - 48 * 3600_000,
        ttlSeconds: 60,
      });
      assert.equal(app.store.db.prepare(`SELECT COUNT(*) AS c FROM pairing_code`).get().c, 1);

      app.store.createPairingCode({
        deviceName: 'Fresh Device',
        nowMs: clockMs,
        ttlSeconds: 600,
      });
      assert.equal(app.store.db.prepare(`SELECT COUNT(*) AS c FROM pairing_code`).get().c, 1);

      // First 2 requests pass through rate limiter (returning 401 invalid_pairing_code), 3rd gets 429
      const r1 = await app.inject({ method: 'POST', url: '/api/v1/pairing/exchange', payload: { code: 'BAD-1' } });
      const r2 = await app.inject({ method: 'POST', url: '/api/v1/pairing/exchange', payload: { code: 'BAD-2' } });
      const r3 = await app.inject({ method: 'POST', url: '/api/v1/pairing/exchange', payload: { code: 'BAD-3' } });
      assert.equal(r1.statusCode, 401);
      assert.equal(r2.statusCode, 401);
      assert.equal(r3.statusCode, 429);
      assert.equal(r3.json().error, 'rate_limit_exceeded');
      assert.ok(Number(r3.headers['retry-after']) >= 1);

      // Advancing past the sliding window restores access
      clockMs += 61_000;
      const r4 = await app.inject({ method: 'POST', url: '/api/v1/pairing/exchange', payload: { code: 'BAD-4' } });
      assert.equal(r4.statusCode, 401);
    } finally {
      await app.close();
    }
  });
});
