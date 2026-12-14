import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveActivePersonCompanies, resolvePersonCompany } from '../src/db/brief-query.mjs';
import { mapWithConcurrency } from '../src/db/store/shared.mjs';
import { createStore } from '../src/db/store.mjs';
import { buildApp } from '../src/server/app.mjs';

const COLIN_EMAIL = {
  id: 'sv_cobalt_email',
  nativeId: 'msg-email-0527',
  version: 1,
  channel: 'email',
  occurredAt: '2026-05-27T09:30:00+08:00',
  sender: {
    channel: 'email',
    nativeId: 'Colin@Cobalt.com',
    displayName: 'Colin Ryan',
  },
  text: 'Hi Andy，\n\n我们正在推进 Project Cobalt 的结构方案。希望比较溢价、票息和下行保护。如果本周能给初版，我会先约团队过一轮。\n\nColin',
};

const COLIN_CHAT = {
  id: 'sv_cobalt_chat',
  nativeId: 'om_cobalt_0604',
  version: 1,
  channel: 'feishu',
  occurredAt: '2026-06-04T15:10:00+08:00',
  sender: {
    channel: 'feishu',
    tenantKey: 'tenant_demo',
    nativeId: 'ou_colin_feishu',
    displayName: 'Colin',
  },
  text: '“Any update on the structure analysis?”',
};

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m1-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Milestone 1 E2E: Colin dual-source ingest, identity merge, 3-stage judge, provenance & idempotent decision', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'briefdesk.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // Health check confirms SQLite WAL mode
      const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().journalMode, 'wal');

      // 1. Ingest Outlook email
      const ingest1 = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook 企业邮箱' },
          project: { id: 'proj_cobalt', name: 'Project Cobalt', aliases: ['钴项目'] },
          sources: [COLIN_EMAIL],
          cursor: { scopeKey: 'INBOX', value: 'uid:101', coverageStatus: 'complete' },
        },
      });
      assert.equal(ingest1.statusCode, 200);
      const emailPersonId = ingest1.json().sources[0].personId;
      assert.ok(emailPersonId);

      // 2. Ingest Feishu chat message (unlinked external open_id initially creates a separate person)
      const ingest2 = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_feishu', channel: 'feishu', tenantKey: 'tenant_demo', displayName: 'Cobalt 项目群' },
          project: { id: 'proj_cobalt', name: 'Project Cobalt' },
          sources: [COLIN_CHAT],
          cursor: { scopeKey: 'oc_cobalt', value: 'ts:1780557000', coverageStatus: 'complete' },
        },
      });
      assert.equal(ingest2.statusCode, 200);
      const chatPersonId = ingest2.json().sources[0].personId;
      const chatIdentityId = ingest2.json().sources[0].senderIdentityId;
      assert.notEqual(chatPersonId, emailPersonId);

      // 3. User confirms cross-channel identity merge -> both accounts under emailPersonId
      const mergeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${emailPersonId}/merge`,
        headers: { 'idempotency-key': 'merge-colin-1' },
        payload: { sourcePersonId: chatPersonId, reason: '确认邮箱与飞书为同一人 Colin' },
      });
      assert.equal(mergeRes.statusCode, 200);
      assert.equal(mergeRes.json().merged, true);

      // Merged sourcePersonId redirects transparently to target person with both identities
      const personRes = await app.inject({ method: 'GET', url: `/api/v1/people/${chatPersonId}` });
      assert.equal(personRes.statusCode, 200);
      assert.equal(personRes.json().person.id, emailPersonId);
      assert.equal(personRes.json().person.redirectedFrom, chatPersonId);
      assert.equal(personRes.json().person.identities.length, 2);

      // 4. Process queued job via 3-stage judge pipeline -> merges both channels into 1 work item
      const proc = await app.inject({ method: 'POST', url: '/api/v1/jobs/process-next', payload: {} });
      assert.equal(proc.statusCode, 200);
      assert.equal(proc.json().processed, true);
      const workItemId = proc.json().workItem.id;

      // 5. Inspect brief and full provenance hydrated from vault
      const brief = await app.inject({ method: 'GET', url: '/api/v1/brief' });
      assert.equal(brief.statusCode, 200);
      assert.equal(brief.json().items.length, 1);

      const detail = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItemId}` });
      assert.equal(detail.statusCode, 200);
      const item = detail.json().item;
      assert.equal(item.evidence.length, 2);
      assert.ok(item.evidence.some((e) => e.channel === 'email' && e.originalText.includes('下行保护')));
      assert.ok(item.evidence.some((e) => e.channel === 'feishu' && e.originalText.includes('structure analysis')));

      // 6. Idempotent decision write: replaying same Idempotency-Key creates only 1 record
      const dec1 = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${workItemId}/decisions`,
        headers: { 'idempotency-key': 'dec-colin-001' },
        payload: { action: 'verify', note: '先查 Outlook 已发送邮件' },
      });
      assert.equal(dec1.statusCode, 201);
      assert.equal(dec1.json().created, true);

      const dec2 = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${workItemId}/decisions`,
        headers: { 'idempotency-key': 'dec-colin-001' },
        payload: { action: 'verify', note: '先查 Outlook 已发送邮件' },
      });
      assert.equal(dec2.statusCode, 200);
      assert.equal(dec2.json().created, false);
      assert.equal(dec2.json().decision.id, dec1.json().decision.id);

      assert.equal(app.store.getStats().counts.decisions, 1);

      // 7. Undo / split identity -> marks work_item stale & blocks future merge via 'cannot' constraint
      const splitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${emailPersonId}/split`,
        payload: { identityId: chatIdentityId, reason: '撤销误合并测试' },
      });
      assert.equal(splitRes.statusCode, 200);
      assert.equal(splitRes.json().invalidatedWorkItems, 1);
      const newPersonId = splitRes.json().newPersonId;

      const afterSplit = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItemId}` });
      assert.equal(afterSplit.json().item.status, 'stale');

      const remerge = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${emailPersonId}/merge`,
        payload: { sourcePersonId: newPersonId },
      });
      assert.equal(remerge.statusCode, 409);
      assert.equal(remerge.json().error, 'identity_conflict');
    } finally {
      await app.close();
    }
  });
});

test('Crash-before-commit recovery and duplicate ingest idempotency', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dbPath: join(dir, 'crash.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // Simulate crash AFTER atomic file vault write, BEFORE SQLite commit
      await assert.rejects(
        () =>
          store.ingestSources({
            connection: { id: 'conn_outlook', channel: 'email' },
            sources: [COLIN_EMAIL],
            cursor: { scopeKey: 'INBOX', value: 'uid:101' },
            onBeforeCommit() {
              throw new Error('simulated_power_loss');
            },
          }),
        /simulated_power_loss/,
      );

      // DB must remain completely clean after rollback
      assert.equal(store.getStats().counts.sourceVersions, 0);
      assert.equal(store.getStats().counts.jobsPending, 0);

      // Re-run ingest twice after restart -> exactly 1 source_version and 1 logical job
      const first = await store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email' },
        sources: [COLIN_EMAIL],
        cursor: { scopeKey: 'INBOX', value: 'uid:101' },
      });
      assert.equal(first.sources[0].created, true);
      assert.equal(first.job.created, true);

      const second = await store.ingestSources({
        connection: { id: 'conn_outlook', channel: 'email' },
        sources: [COLIN_EMAIL],
        cursor: { scopeKey: 'INBOX', value: 'uid:101' },
      });
      assert.equal(second.sources[0].created, false);
      assert.equal(second.job.created, false);
      assert.equal(second.job.id, first.job.id);
      assert.equal(store.getStats().counts.sourceVersions, 1);
      assert.equal(store.getStats().counts.jobsPending, 1);
    } finally {
      store.close();
    }
  });
});

test('Lease expiration takeover prevents stale worker from committing outdated results', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dbPath: join(dir, 'lease.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      store.enqueueJob({
        type: 'judge_case',
        dedupeKey: 'job-lease-test',
        payload: { test: true },
        nowMs: 1_000,
      });

      // Worker A claims job with 1s lease
      const jobA = store.claimNextJob({ workerId: 'worker-A', leaseMs: 1_000, nowMs: 1_000 });
      assert.ok(jobA);
      assert.equal(jobA.attempts, 1);

      // Lease renewal succeeds while still valid
      const renewed = store.renewJobLease({
        jobId: jobA.id,
        leaseToken: jobA.leaseToken,
        leaseMs: 1_000,
        nowMs: 1_500,
      });
      assert.equal(renewed.ok, true);
      assert.equal(renewed.leaseExpiresAt, 2_500);

      // Worker B cannot steal active lease at t=2000
      assert.equal(store.claimNextJob({ workerId: 'worker-B', leaseMs: 1_000, nowMs: 2_000 }), null);

      // After lease expires at t=3000, Worker B reclaims job
      const jobB = store.claimNextJob({ workerId: 'worker-B', leaseMs: 5_000, nowMs: 3_000 });
      assert.ok(jobB);
      assert.equal(jobB.id, jobA.id);
      assert.equal(jobB.attempts, 2);
      assert.notEqual(jobB.leaseToken, jobA.leaseToken);

      // Worker A wakes up late and tries to commit with stale token -> MUST BE REJECTED
      const staleCommit = store.completeJob({
        jobId: jobA.id,
        leaseToken: jobA.leaseToken,
        result: { from: 'stale-A' },
        nowMs: 3_100,
      });
      assert.equal(staleCommit.ok, false);
      assert.equal(staleCommit.reason, 'stale_or_invalid_lease');

      // Worker B commits cleanly
      const validCommit = store.completeJob({
        jobId: jobB.id,
        leaseToken: jobB.leaseToken,
        result: { from: 'fresh-B' },
        nowMs: 3_200,
      });
      assert.equal(validCommit.ok, true);
      assert.equal(store.getStats().counts.jobsCompleted, 1);
    } finally {
      store.close();
    }
  });
});

test('Identity P0 rules classify shared mailboxes (R5) and bots (R6) without creating people', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dbPath: join(dir, 'rules.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      const res = await store.ingestSources({
        connection: { id: 'conn_mail', channel: 'email' },
        sources: [
          {
            nativeId: 'msg-ir-1',
            channel: 'email',
            occurredAt: '2026-06-05T08:00:00+08:00',
            sender: { channel: 'email', nativeId: 'ir@neverdia.com', displayName: 'NEVERDIA IR' },
            text: 'NEVERDIA 上半年业绩预告已发布。',
          },
          {
            nativeId: 'msg-bot-1',
            channel: 'email',
            occurredAt: '2026-06-05T08:05:00+08:00',
            sender: { channel: 'email', nativeId: 'noreply@github.com', displayName: 'GitHub' },
            text: 'PR #42 merged.',
          },
        ],
      });

      assert.equal(res.identities[0].kind, 'shared');
      assert.equal(res.identities[0].personId, null);
      assert.equal(res.identities[1].kind, 'bot');
      assert.equal(res.identities[1].personId, null);
      assert.equal(store.getStats().counts.people, 0);
    } finally {
      store.close();
    }
  });
});

test('mapWithConcurrency preserves order, bounds active work, and propagates errors', async () => {
  const delays = [18, 4, 12, 2, 9, 1, 6];
  let active = 0;
  let maxActive = 0;
  const result = await mapWithConcurrency(delays, 3, async (delay, index) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, delay));
    active -= 1;
    return index * 2;
  });

  assert.equal(maxActive, 3);
  assert.deepEqual(result, delays.map((_, index) => index * 2));
  assert.deepEqual(await mapWithConcurrency([], 3, async () => 'unused'), []);
  await assert.rejects(
    mapWithConcurrency([1, 2], 2, async () => {
      throw new Error('read failed');
    }),
    /read failed/,
  );
});

test('resolveActivePersonCompanies matches per-person company resolution for every active contact', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({
      dbPath: join(dir, 'companies.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      const ingested = await store.ingestSources({
        connection: { id: 'conn_mail', channel: 'email' },
        sources: [
          {
            nativeId: 'msg-alice',
            channel: 'email',
            occurredAt: '2026-06-01T08:00:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'alice@cobalt.example',
              displayName: 'Alice',
              attrs: [{ type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'signature' }],
            },
            text: 'Alice',
          },
          {
            nativeId: 'msg-bernard',
            channel: 'email',
            occurredAt: '2026-06-01T08:01:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'bernard@cobalt.example',
              displayName: 'Bernard',
              attrs: [{ type: 'company', rawValue: 'cobalt capital', authority: 'observed', source: 'signature' }],
            },
            text: 'Bernard',
          },
          {
            nativeId: 'msg-carol',
            channel: 'email',
            occurredAt: '2026-06-01T08:02:00+08:00',
            sender: { channel: 'email', nativeId: 'carol@beacon.example', displayName: 'Carol' },
            text: 'Carol',
          },
          {
            nativeId: 'msg-dave',
            channel: 'email',
            occurredAt: '2026-06-01T08:03:00+08:00',
            sender: { channel: 'email', nativeId: 'dave@gmail.com', displayName: 'Dave' },
            text: 'Dave',
          },
          {
            nativeId: 'msg-erin',
            channel: 'email',
            occurredAt: '2026-06-01T08:04:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'erin@old.example',
              displayName: 'Erin',
              attrs: [{ type: 'company', rawValue: 'Ignored Signature', authority: 'observed', source: 'signature' }],
            },
            text: 'Erin',
          },
          {
            nativeId: 'msg-merged',
            channel: 'email',
            occurredAt: '2026-06-01T08:05:00+08:00',
            sender: {
              channel: 'email',
              nativeId: 'merged@other.example',
              displayName: 'Merged',
              attrs: [{ type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'signature' }],
            },
            text: 'Merged',
          },
        ],
      });

      const [alice, , carol, dave, erin, merged] = ingested.sources.map((source) => source.personId);
      store.db.prepare(
        `INSERT INTO organization (id, name, domains_json, aliases_json)
         VALUES ('org_acme', 'Acme Holdings', '[]', '[]')`,
      ).run();
      store.db.prepare(
        `INSERT INTO affiliation (id, person_id, organization_id, title, valid_from, valid_to)
         VALUES ('aff_erin', ?, 'org_acme', 'Partner', '2026-01-01T00:00:00.000Z', NULL)`,
      ).run(erin);
      assert.equal(store.mergePeople({ targetPersonId: alice, sourcePersonId: merged }).merged, true);

      const activeIds = store.db.prepare(
        'SELECT id FROM person WHERE merged_into IS NULL ORDER BY id',
      ).all().map((row) => row.id);
      const companies = resolveActivePersonCompanies(store.db);
      for (const id of activeIds) {
        assert.deepEqual(
          companies.get(id) || null,
          resolvePersonCompany(store.db, id, null),
        );
      }

      assert.deepEqual(companies.get(alice), { id: 'company:cobalt capital', name: 'Cobalt Capital' });
      assert.deepEqual(companies.get(carol), { id: 'domain:beacon.example', name: 'beacon.example' });
      assert.deepEqual(companies.get(erin), { id: 'org_acme', name: 'Acme Holdings' });
      assert.equal(companies.get(dave), undefined);
      assert.equal(companies.has(merged), false);
    } finally {
      store.close();
    }
  });
});
