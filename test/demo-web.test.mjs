import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import { seedDemoWorkspace, startDemoWebServer } from '../src/server/demo-web.mjs';

test('demo-web: boots on loopback with pre-seeded scenarios, verbatim evidence, AI draft, identity suggestion & notification rule', async (t) => {
  const demo = await startDemoWebServer({ host: '127.0.0.1', port: 0, logger: false });
  const ephemeralDir = demo.dataDir;
  t.after(async () => {
    await demo.close();
  });

  assert.equal(demo.ok, true);
  assert.equal(demo.ephemeral, true);
  assert.ok(demo.port > 0);
  const baseUrl = demo.url.replace(/\/$/, '');

  // 1. GET / returns HTML 200 (Web UI loads cleanly)
  const uiRes = await fetch(`${baseUrl}/`);
  assert.equal(uiRes.status, 200);
  const contentType = uiRes.headers.get('content-type') || '';
  assert.match(contentType, /text\/html/i);
  const html = await uiRes.text();
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /BriefDesk/i);

  // 2. GET /api/v1/health returns ok: true, journalMode: 'wal'
  const healthRes = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.journalMode, 'wal');
  assert.equal(health.requireAuth, false);
  assert.equal(health.workspaceMode, 'demo');
  assert.equal(health.sampleData, true);
  assert.equal(health.counts.workItems, 4);
  assert.equal(health.counts.judgmentRuns, 4);
  assert.equal(health.counts.jobsPending, 0);

  const briefRunsResponse = await fetch(baseUrl + '/api/v1/brief-runs');
  assert.equal(briefRunsResponse.status, 200);
  const { runs } = await briefRunsResponse.json();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].generationStatus, 'generated');
  assert.equal(runs[0].delivery.status, 'delivered');
  assert.ok(runs[0].coverage.gaps.some((gap) => gap.channel === 'wecom'));

  // 3. GET /api/v1/connections returns the demo connections and sample mailbox gaps
  const connRes = await fetch(`${baseUrl}/api/v1/connections`);
  assert.equal(connRes.status, 200);
  const connPayload = await connRes.json();
  assert.equal(connPayload.ok, true);
  const connIds = connPayload.connections.map((c) => c.id);
  for (const expectedId of ['conn_demo_outlook', 'conn_demo_feishu', 'conn_demo_wecom', 'conn_demo_public', 'conn_demo_gmail', 'conn_demo_imap']) {
    assert.ok(connIds.includes(expectedId), `expected connection ${expectedId}`);
  }
  const wecomConn = connPayload.connections.find((c) => c.id === 'conn_demo_wecom');
  assert.equal(wecomConn.coverageStatus, 'partial');
  const gmail = connPayload.connections.find((c) => c.id === 'conn_demo_gmail').mail;
  assert.equal(gmail.scopes[0].status, 'partial');
  assert.ok(gmail.scopes[0].issues.includes('history_gap'));

  // 4. GET /api/v1/brief returns >= 4 seeded work items covering Cobalt, Atlas, Beacon, NEVERDIA with valid counts
  const briefRes = await fetch(`${baseUrl}/api/v1/brief`);
  assert.equal(briefRes.status, 200);
  const brief = await briefRes.json();
  assert.equal(brief.ok, true);
  assert.ok(brief.items.length >= 4);
  assert.equal(brief.counts.total, 4);
  assert.equal(brief.counts.published, 3);
  assert.equal(brief.counts.pending_verification, 1);
  assert.equal(brief.counts.pending, 4);

  const cobaltItem = brief.items.find((it) => /Cobalt/i.test(`${it.project_name} ${it.title}`));
  const atlasItem = brief.items.find((it) => /Atlas/i.test(`${it.project_name} ${it.title}`));
  const beaconItem = brief.items.find((it) => /Beacon/i.test(`${it.project_name} ${it.title}`));
  const neverdiaItem = brief.items.find((it) => /NEVERDIA/i.test(`${it.project_name} ${it.title}`));

  assert.ok(cobaltItem, 'expected Project Cobalt work item');
  assert.equal(brief.calendar.meetings[0].followUps[0].id, cobaltItem.id);
  assert.equal(brief.calendar.meetings[0].followUps[0].reason, 'subject_and_sender');
  assert.ok(atlasItem, 'expected Project Atlas work item');
  assert.ok(beaconItem, 'expected Project Beacon work item');
  assert.ok(neverdiaItem, 'expected NEVERDIA work item');

  assert.equal(cobaltItem.status, 'published');
  assert.equal(atlasItem.status, 'published');
  assert.equal(atlasItem.candidate.customerDeadline, '本周 (this week)');
  assert.equal(atlasItem.candidate.suggestedFollowupTime, '今天 10:30');
  assert.equal(beaconItem.status, 'pending_verification');
  assert.equal(neverdiaItem.status, 'published');

  // 5. GET /api/v1/work-items/:id returns verbatim evidence & non-empty citations for Colin · Cobalt
  const detailRes = await fetch(`${baseUrl}/api/v1/work-items/${encodeURIComponent(cobaltItem.id)}`);
  assert.equal(detailRes.status, 200);
  const detailPayload = await detailRes.json();
  assert.equal(detailPayload.ok, true);
  const detail = detailPayload.item;
  assert.ok(Array.isArray(detail.evidence) && detail.evidence.length >= 2);
  assert.ok(Array.isArray(detail.candidate.citations) && detail.candidate.citations.length >= 2);
  const evidenceChannels = new Set(detail.evidence.map((e) => e.channel));
  assert.ok(evidenceChannels.has('email'), 'Cobalt evidence should include Outlook email');
  assert.ok(evidenceChannels.has('feishu'), 'Cobalt evidence should include Feishu group');
  for (const ev of detail.evidence) {
    assert.equal(ev.authorized, true);
    assert.equal(ev.availability, 'available');
    assert.ok(ev.originalText && ev.originalText.includes(ev.quote), 'citation quote must be verbatim substring of originalText');
  }

  // Also verify matching P0-7 judgment_run record exists for Cobalt
  const runsRes = await fetch(`${baseUrl}/api/v1/work-items/${encodeURIComponent(cobaltItem.id)}/runs`);
  assert.equal(runsRes.status, 200);
  const runsPayload = await runsRes.json();
  assert.equal(runsPayload.ok, true);
  assert.ok(runsPayload.runs.length >= 1);
  assert.equal(runsPayload.runs[0].finalStatus, 'published');

  // Verify NEVERDIA deduped 3 media reprints down to 1 official filing citation
  const nevDetailRes = await fetch(`${baseUrl}/api/v1/work-items/${encodeURIComponent(neverdiaItem.id)}`);
  assert.equal(nevDetailRes.status, 200);
  const nevDetail = (await nevDetailRes.json()).item;
  assert.equal(nevDetail.evidence.length, 1);
  assert.equal(nevDetail.evidence[0].sourceVersionId, 'sv_demo_neverdia_filing');

  // 6. POST /api/v1/work-items/:id/draft/generate returns a grounded AI reply draft proposal
  const draftRes = await fetch(`${baseUrl}/api/v1/work-items/${encodeURIComponent(cobaltItem.id)}/draft/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tone: 'professional' }),
  });
  assert.equal(draftRes.status, 200);
  const draftPayload = await draftRes.json();
  assert.equal(draftPayload.ok, true);
  assert.ok(draftPayload.generatedDraft);
  assert.ok(typeof draftPayload.generatedDraft.body === 'string' && draftPayload.generatedDraft.body.length > 10);
  assert.ok(Array.isArray(draftPayload.generatedDraft.citations) && draftPayload.generatedDraft.citations.length >= 1);

  // 7. GET /api/v1/people & GET /api/v1/identity-suggestions return seeded contacts and >= 1 pending suggestion
  const peopleRes = await fetch(`${baseUrl}/api/v1/people`);
  assert.equal(peopleRes.status, 200);
  const peoplePayload = await peopleRes.json();
  assert.equal(peoplePayload.ok, true);
  const peopleNames = peoplePayload.people.map((p) => p.display_name);
  for (const name of ['Colin Ryan', 'Colette Lin', 'Jean Park', 'Maya Chen']) {
    assert.ok(peopleNames.includes(name), `expected seeded contact ${name}`);
  }

  const sugRes = await fetch(`${baseUrl}/api/v1/identity-suggestions`);
  assert.equal(sugRes.status, 200);
  const sugPayload = await sugRes.json();
  assert.equal(sugPayload.ok, true);
  assert.ok(sugPayload.suggestions.length >= 1);
  const wecomSug = sugPayload.suggestions[0];
  assert.equal(wecomSug.channel, 'wecom');
  assert.equal(wecomSug.person_name, 'Colin Ryan');
  assert.ok(Array.isArray(wecomSug.breakdown) && wecomSug.breakdown.length >= 2);
  assert.ok(Array.isArray(wecomSug.recallReasons) && wecomSug.recallReasons.length >= 1);

  // 8. GET /api/v1/notification-rules returns the seeded schedule rule
  const rulesRes = await fetch(`${baseUrl}/api/v1/notification-rules`);
  assert.equal(rulesRes.status, 200);
  const rulesPayload = await rulesRes.json();
  assert.equal(rulesPayload.ok, true);
  assert.equal(rulesPayload.rules.length, 1);
  const rule = rulesPayload.rules[0];
  assert.equal(rule.timezone, 'Asia/Shanghai');
  assert.equal(rule.dailyBriefTime, '09:00');
  assert.equal(rule.workdaysOnly, true);
  assert.equal(rule.quietHoursStart, '22:00');
  assert.equal(rule.quietHoursEnd, '08:00');

  // Verify closing cleans up ephemeral temp dir
  await demo.close();
  await assert.rejects(() => access(ephemeralDir));
});

test('demo-web: seedDemoWorkspace is idempotent and refuses non-loopback binding by default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-demo-idemp-'));
  try {
    const store = createStore({
      dbPath: join(dir, 'briefdesk.sqlite'),
      vaultDir: join(dir, 'vault'),
    });
    try {
      const first = await seedDemoWorkspace(store);
      const statsAfterFirst = store.getStats();

      const second = await seedDemoWorkspace(store);
      const statsAfterSecond = store.getStats();

      assert.equal(first.counts.workItems, 4);
      assert.equal(second.counts.workItems, 4);
      assert.equal(second.processedJobs, 0);
      assert.deepEqual(statsAfterSecond.counts, statsAfterFirst.counts);
    } finally {
      store.close();
    }

    // seedOnly persists cleanly into explicit dataDir without deleting it
    const seededOnly = await startDemoWebServer({ dataDir: dir, seedOnly: true });
    assert.equal(seededOnly.ok, true);
    assert.equal(seededOnly.seedOnly, true);
    assert.equal(seededOnly.ephemeral, false);
    assert.equal(seededOnly.summary.counts.workItems, 4);
    await seededOnly.close();
    await access(join(dir, 'briefdesk.sqlite'));

    // Non-loopback host is refused unless allowNonLoopback is explicitly enabled
    await assert.rejects(
      () => startDemoWebServer({ host: '0.0.0.0', port: 0 }),
      /non-loopback/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('demo-web: seeds completed scenarios before the 10:30 Shanghai snapshot time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-demo-early-'));
  try {
    const store = createStore({
      dbPath: join(dir, 'briefdesk.sqlite'),
      vaultDir: join(dir, 'vault'),
    });
    try {
      const summary = await seedDemoWorkspace(store, {
        now: new Date('2026-12-15T01:00:00.000Z'),
      });

      assert.equal(summary.processedJobs, 4);
      assert.equal(summary.counts.workItems, 4);
      assert.equal(summary.counts.judgmentRuns, 4);
      const pendingJobs = store.db
        .prepare(`SELECT COUNT(*) AS count FROM job_queue WHERE status = 'pending'`)
        .get();
      assert.equal(pendingJobs.count, 0);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
