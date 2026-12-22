import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getMigrationStatus, runMigrations } from '../src/db/migrations.mjs';
import { createStore } from '../src/db/store.mjs';
import { buildApp } from '../src/server/app.mjs';
import { startDemoWebServer } from '../src/server/demo-web.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-contacts-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('schema v6 -> v7 migration backfills S/A/B/C tiers from legacy priority and creates contact tables', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'v6.sqlite');
    const vaultDir = join(dir, 'vault');
    const backupDir = join(dir, 'backups');

    // Create a genuine legacy v6 DB shape (without v7 tables or columns)
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta VALUES ('schema_version', '6');
        CREATE TABLE migration_history (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          irreversible INTEGER NOT NULL CHECK (irreversible IN (0, 1)),
          applied_at TEXT NOT NULL,
          backup_path TEXT NOT NULL
        );
        INSERT INTO migration_history VALUES
          (1, 'baseline-schema-v3', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (2, 'draft-metadata', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (3, 'monitoring-and-scheduler', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (4, 'brief-query-indexes', 0, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (5, 'core-query-indexes', 0, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (6, 'extended-query-indexes', 0, '2026-12-14T00:00:00.000Z', 'pre-existing-schema');
        CREATE TABLE person (
          id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          is_self INTEGER NOT NULL DEFAULT 0,
          priority TEXT NOT NULL DEFAULT 'normal',
          merged_into TEXT REFERENCES person(id),
          created_at TEXT NOT NULL
        );
        INSERT INTO person VALUES
          ('p_hi', 'Alice', 0, 'high', NULL, '2026-01-01T00:00:00Z'),
          ('p_nm', 'Bob', 0, 'normal', NULL, '2026-01-01T00:00:00Z'),
          ('p_lo', 'Carol', 0, 'low', NULL, '2026-01-01T00:00:00Z');
        CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT NOT NULL, domains_json TEXT NOT NULL DEFAULT '[]', aliases_json TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE affiliation (id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES person(id), organization_id TEXT NOT NULL REFERENCES organization(id), title TEXT, valid_from TEXT, valid_to TEXT);
        CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]', organization_id TEXT, created_at TEXT NOT NULL);
        CREATE TABLE connection (id TEXT PRIMARY KEY, channel TEXT NOT NULL, tenant_key TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL, scope_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active', last_synced_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE identity (id TEXT PRIMARY KEY, channel TEXT NOT NULL, tenant_key TEXT NOT NULL DEFAULT '', native_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'unknown', display_name TEXT, first_seen_at TEXT, last_seen_at TEXT, message_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE source_version (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, channel TEXT NOT NULL, native_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, content_hash TEXT NOT NULL, file_path TEXT NOT NULL, sender_identity_id TEXT, project_id TEXT, occurred_at TEXT NOT NULL, allowed_scope TEXT NOT NULL DEFAULT 'default', retracted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE work_item (id TEXT PRIMARY KEY, publish_key TEXT NOT NULL UNIQUE, person_id TEXT, project_id TEXT, opportunity_id TEXT, status TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, candidate_json TEXT NOT NULL, review_json TEXT, identity_link_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      `);
      const statusBefore = getMigrationStatus(db);
      assert.equal(statusBefore.currentVersion, 6);
      assert.deepEqual(statusBefore.pending.map((m) => m.version), [7, 8]);
    } finally {
      db.close();
    }

    const res = await runMigrations({
      dbPath,
      vaultDir,
      backupDir,
      recoveryKey: 'Contact-V7-Migration-Recovery-Key-2026!',
    });
    assert.equal(res.status.currentVersion, 8);
    assert.equal(res.status.schemaVersion, 8);
    assert.deepEqual(res.appliedMigrations.map((m) => m.version), [7, 8]);

    const afterDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tiers = afterDb.prepare('SELECT id, tier FROM person ORDER BY id').all().map((r) => ({ id: r.id, tier: r.tier }));
      assert.deepEqual(tiers, [
        { id: 'p_hi', tier: 'A' },
        { id: 'p_lo', tier: 'C' },
        { id: 'p_nm', tier: 'B' },
      ]);
      const tables = afterDb.prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('person_profile', 'work_item_participant', 'work_item_source_pin', 'person_relation', 'person_project') ORDER BY name`,
      ).all().map((r) => r.name);
      assert.deepEqual(tables, ['person_profile', 'person_project', 'person_relation', 'work_item_participant', 'work_item_source_pin']);
      const wiCols = afterDb.prepare('PRAGMA table_info(work_item)').all().map((r) => r.name);
      assert.ok(wiCols.includes('project_locked'));
    } finally {
      afterDb.close();
    }
  });
});

test('tiers (S/A/B/C), composite brief priority sorting, cursor pagination & participant tier inheritance', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({ dbPath: join(dir, 'app.sqlite'), vaultDir: join(dir, 'vault'), serveUi: false });
    try {
      const now = Date.now();
      const isoHoursAgo = (h) => new Date(now - h * 3600_000).toISOString();
      const isoHoursAhead = (h) => new Date(now + h * 3600_000).toISOString();

      const ingS = await app.store.ingestSources({
        connection: { id: 'c_mail', channel: 'email', displayName: 'Mail' },
        project: { id: 'proj_a', name: 'Alpha' },
        sources: [
          {
            id: 'sv_s1', nativeId: 'm_s1', channel: 'email', occurredAt: isoHoursAgo(50),
            sender: { channel: 'email', nativeId: 'ceo@alpha.com', displayName: 'CEO Sam' },
            text: 'FYI, please review when free.',
          },
          {
            id: 'sv_b1', nativeId: 'm_b1', channel: 'email', occurredAt: isoHoursAgo(1),
            sender: { channel: 'email', nativeId: 'ops@beta.com', displayName: 'Ops Ben' },
            text: 'Urgent production issue needs reply today!',
          },
          {
            id: 'sv_c1', nativeId: 'm_c1', channel: 'email', occurredAt: isoHoursAgo(2),
            sender: { channel: 'email', nativeId: 'asst@alpha.com', displayName: 'Assistant Eve' },
            text: 'Sending on behalf of executive team.',
          },
          {
            id: 'sv_me', nativeId: 'm_me', channel: 'email', occurredAt: isoHoursAgo(1),
            sender: { channel: 'email', nativeId: 'me@company.com', displayName: 'Me' },
            text: 'Sent my reply.',
          },
        ],
        enqueueIfAllDuplicate: false,
        nowMs: now,
      });

      const samId = app.store.resolvePersonId(ingS.sources[0].personId);
      const benId = app.store.resolvePersonId(ingS.sources[1].personId);
      const eveId = app.store.resolvePersonId(ingS.sources[2].personId);
      const meId = app.store.resolvePersonId(ingS.sources[3].personId);
      app.store.setPersonSelf(meId, true);

      // Update tiers via HTTP API
      const tierRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/people/${samId}/tier`,
        payload: { tier: 'S' },
      });
      assert.equal(tierRes.statusCode, 200);
      assert.equal(tierRes.json().tier, 'S');
      assert.equal(tierRes.json().priority, 'high');

      await app.inject({ method: 'PATCH', url: `/api/v1/people/${eveId}/tier`, payload: { tier: 'C' } });

      // Invalid tier rejected
      const badTier = await app.inject({
        method: 'PATCH',
        url: `/api/v1/people/${benId}/tier`,
        payload: { tier: 'Z' },
      });
      assert.equal(badTier.statusCode, 400);

      // Tier filter in /api/v1/people
      const onlyS = (await app.inject({ method: 'GET', url: '/api/v1/people?tier=S' })).json().people;
      assert.deepEqual(onlyS.map((p) => p.id), [samId]);

      // Work item 1: S-tier non-urgent, already replied by me (score = 40 + 0 + 4 + 4 = 48)
      const wiS = app.store.upsertWorkItem({
        publishKey: 'wi:s', personId: samId, projectId: 'proj_a', status: 'published',
        title: 'Sam routine check', summary: 'Non-urgent',
        candidate: { replyStatus: '已回复' },
        citations: [{ sourceVersionId: 'sv_me', quote: 'Sent my reply.' }],
        nowMs: now - 48 * 3600_000,
      });

      // Work item 2: B-tier urgent + pending_verification + awaiting me (score = 10 + 30 + 15 + 20 + 8 = 83)
      const wiB = app.store.upsertWorkItem({
        publishKey: 'wi:b', personId: benId, projectId: 'proj_a', status: 'pending_verification',
        title: 'Ben urgent outage', summary: 'Critical',
        candidate: { customerDeadline: isoHoursAhead(4) },
        citations: [{ sourceVersionId: 'sv_b1', quote: 'Urgent production issue' }],
        nowMs: now,
      });

      // Work item 3: C-tier sender, no urgency, awaiting me (score = 0 + 0 + 20 + 8 = 28)
      const wiC = app.store.upsertWorkItem({
        publishKey: 'wi:c', personId: eveId, projectId: 'proj_a', status: 'published',
        title: 'Eve message for exec', summary: 'Forwarded',
        candidate: {},
        citations: [{ sourceVersionId: 'sv_c1', quote: 'Sending on behalf' }],
        nowMs: now - 3600_000,
      });

      const prioBrief1 = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=priority&status=pending' })).json();
      assert.deepEqual(prioBrief1.items.map((i) => i.id), [wiB.id, wiS.id, wiC.id]);
      assert.equal(prioBrief1.items[0].ballInCourt, 'awaiting_me');
      assert.equal(prioBrief1.items[1].ballInCourt, 'awaiting_them');

      // Attach S-tier Sam as decision_maker on Eve's C-tier work item -> Eve inherits S (+40 -> score 68)!
      const partRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/work-items/${wiC.id}/people`,
        payload: { participants: [{ personId: samId, role: 'decision_maker' }] },
      });
      assert.equal(partRes.statusCode, 200);

      const prioBrief2 = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=priority&status=pending' })).json();
      assert.deepEqual(prioBrief2.items.map((i) => i.id), [wiB.id, wiC.id, wiS.id]);
      assert.equal(prioBrief2.items[1].effectiveTier, 'S');
      assert.equal(prioBrief2.items[1].person_tier, 'C');

      // Manual boost on wiS (+30 -> 78), still below wiB (83); demote wiB (-25 -> 58)
      await app.inject({ method: 'PATCH', url: `/api/v1/work-items/${wiS.id}/people`, payload: { manualPriority: 'boost' } });
      await app.inject({ method: 'PATCH', url: `/api/v1/work-items/${wiB.id}/people`, payload: { manualPriority: 'demote' } });
      const prioBrief3 = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=priority&status=pending' })).json();
      assert.deepEqual(prioBrief3.items.map((i) => i.id), [wiS.id, wiC.id, wiB.id]);

      // Verify cursor pagination under sort=priority returns every item once in order
      const page1 = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=priority&status=pending&limit=2' })).json();
      assert.equal(page1.items.length, 2);
      assert.ok(page1.nextCursor);
      const page2 = (await app.inject({
        method: 'GET',
        url: `/api/v1/brief?sort=priority&status=pending&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
      })).json();
      assert.deepEqual(
        [...page1.items, ...page2.items].map((i) => i.id),
        prioBrief3.items.map((i) => i.id),
      );
      assert.equal(page2.nextCursor, undefined);

      // Tier filter on brief
      const sBrief = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=priority&tier=S' })).json();
      assert.deepEqual(sBrief.items.map((i) => i.id), [wiS.id, wiC.id]);

      // sort=recent ignores priority score and orders by updated_at DESC
      const recentBrief = (await app.inject({ method: 'GET', url: '/api/v1/brief?sort=recent&status=pending' })).json();
      assert.equal(recentBrief.sort, 'recent');
      assert.equal(recentBrief.items.length, 3);
    } finally {
      await app.close();
    }
  });
});

test('manual contact lock, single-source split/move/exclude/reassign_person survive recompute', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({ dbPath: join(dir, 'curation.sqlite'), vaultDir: join(dir, 'vault'), serveUi: false });
    try {
      const ing = await app.store.ingestSources({
        connection: { id: 'conn_1', channel: 'email', displayName: 'Work Mail' },
        project: { id: 'proj_c', name: 'Cobalt' },
        sources: [
          {
            id: 'sv_1', nativeId: 'm1', channel: 'email', occurredAt: '2026-06-01T10:00:00Z',
            sender: { channel: 'email', nativeId: 'alice@cobalt.com', displayName: 'Alice' },
            text: 'Topic 1: term sheet discussion.',
          },
          {
            id: 'sv_2', nativeId: 'm2', channel: 'email', occurredAt: '2026-06-02T10:00:00Z',
            sender: { channel: 'email', nativeId: 'alice@cobalt.com', displayName: 'Alice' },
            text: 'Topic 2: separate conference invitation.',
          },
          {
            id: 'sv_3', nativeId: 'm3', channel: 'email', occurredAt: '2026-06-03T10:00:00Z',
            sender: { channel: 'email', nativeId: 'bob@partner.com', displayName: 'Bob' },
            text: 'FYI Colin asked about downside protection.',
          },
        ],
        enqueueIfAllDuplicate: false,
      });

      const aliceId = app.store.resolvePersonId(ing.sources[0].personId);
      const bobId = app.store.resolvePersonId(ing.sources[2].personId);

      const wiMain = app.store.upsertWorkItem({
        publishKey: 'wi:main', personId: aliceId, projectId: 'proj_c', status: 'published',
        title: 'Cobalt Combined', summary: 'Two topics',
        candidate: { citations: [{ sourceId: 'sv_1', version: 1, quote: 'term sheet' }, { sourceId: 'sv_2', version: 1, quote: 'conference' }] },
        citations: [
          { sourceVersionId: 'sv_1', quote: 'term sheet' },
          { sourceVersionId: 'sv_2', quote: 'conference' },
        ],
      });

      // 1. Reassign primary contact to Bob & verify person_locked survives upsertWorkItemTx
      const lockRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/work-items/${wiMain.id}/people`,
        payload: { primaryPersonId: bobId },
      });
      assert.equal(lockRes.statusCode, 200);
      assert.equal(lockRes.json().personLocked, true);
      assert.equal(lockRes.json().personId, bobId);

      // Recompute tries to set personId back to Alice -> locked Bob MUST survive!
      app.store.upsertWorkItem({
        publishKey: 'wi:main', personId: aliceId, projectId: 'proj_c', status: 'published',
        title: 'Cobalt Recomputed', summary: 'Still locked',
        candidate: { citations: [{ sourceId: 'sv_1', version: 1, quote: 'term sheet' }, { sourceId: 'sv_2', version: 1, quote: 'conference' }] },
        citations: [
          { sourceVersionId: 'sv_1', quote: 'term sheet' },
          { sourceVersionId: 'sv_2', quote: 'conference' },
        ],
      });
      const afterRecompute = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiMain.id}` })).json().item;
      assert.equal(afterRecompute.person_id, bobId);
      assert.equal(afterRecompute.personLocked, true);

      // 2. Split sv_2 into a brand new work item
      const splitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiMain.id}/sources/sv_2/split`,
        payload: { title: 'Conference Invite', personId: aliceId },
      });
      assert.equal(splitRes.statusCode, 201);
      const newWiId = splitRes.json().newWorkItem.id;
      assert.equal(splitRes.json().originalWorkItem.remainingEvidenceCount, 1);

      // Recompute wi:main including sv_2 -> pin MUST block sv_2 from returning to wi:main!
      app.store.upsertWorkItem({
        publishKey: 'wi:main', personId: bobId, projectId: 'proj_c', status: 'published',
        title: 'Cobalt Recomputed 2', summary: 'Without sv_2',
        candidate: {},
        citations: [
          { sourceVersionId: 'sv_1', quote: 'term sheet' },
          { sourceVersionId: 'sv_2', quote: 'conference' },
        ],
      });
      const wiMainAfterSplit = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiMain.id}` })).json().item;
      assert.deepEqual(wiMainAfterSplit.evidence.map((e) => e.sourceVersionId), ['sv_1']);

      // loadSourceVersionsForPersonOrIds for Alice with wi:main excludes sv_2 (pinned to newWiId)
      const loadedForMain = await app.store.loadSourceVersionsForPersonOrIds({ personId: aliceId, workItemId: wiMain.id });
      assert.ok(!loadedForMain.some((s) => s.id === 'sv_2'));

      // 3. Reassign sv_3 (sent by Bob) to Alice's timeline
      const wiOther = app.store.upsertWorkItem({
        publishKey: 'wi:bob', personId: bobId, projectId: 'proj_c', status: 'published',
        title: 'Bob note', summary: 'Internal note',
        candidate: {},
        citations: [{ sourceVersionId: 'sv_3', quote: 'downside protection' }],
      });
      const reassignRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiOther.id}/sources/sv_3/move`,
        payload: { mode: 'reassign_person', overridePersonId: aliceId },
      });
      assert.equal(reassignRes.statusCode, 200);
      const aliceTl = (await app.inject({ method: 'GET', url: `/api/v1/people/${aliceId}` })).json().timeline;
      const overriddenEntry = aliceTl.find((e) => e.sourceVersionId === 'sv_3');
      assert.ok(overriddenEntry, 'overridden source must appear on Alice timeline');
      assert.equal(overriddenEntry.isOverriddenToPerson, true);

      // 4. Move sv_3 from wiOther into newWiId (original wiOther becomes muted/archived since 0 evidence left)
      const moveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiOther.id}/sources/sv_3/move`,
        payload: { mode: 'move', targetWorkItemId: newWiId },
      });
      assert.equal(moveRes.statusCode, 200);
      assert.equal(moveRes.json().originalWorkItem.archived, true);
      const newWiDetail = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${newWiId}` })).json().item;
      assert.deepEqual(newWiDetail.evidence.map((e) => e.sourceVersionId).sort(), ['sv_2', 'sv_3']);

      // 5. Exclude sv_1 from wiMain -> never re-added on recompute
      const excludeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiMain.id}/sources/sv_1/move`,
        payload: { mode: 'exclude' },
      });
      assert.equal(excludeRes.statusCode, 200);
      assert.equal(excludeRes.json().originalWorkItem.archived, true);
      app.store.upsertWorkItem({
        publishKey: 'wi:main', personId: bobId, projectId: 'proj_c', status: 'published',
        title: 'Retry wiMain', summary: 'Should skip sv_1',
        candidate: {},
        citations: [{ sourceVersionId: 'sv_1', quote: 'term sheet' }],
      });
      const wiMainExcluded = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiMain.id}` })).json().item;
      assert.equal(wiMainExcluded.evidence.length, 0);
    } finally {
      await app.close();
    }
  });
});

test('profiles, affiliations CRUD, LinkedIn-style relation graph, alumni & R4 assistant suggestion + merge', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({ dbPath: join(dir, 'graph.sqlite'), vaultDir: join(dir, 'vault'), serveUi: false });
    try {
      const ing = await app.store.ingestSources({
        connection: { id: 'c_rel', channel: 'email', displayName: 'Mail' },
        sources: [
          {
            id: 'sv_r1', nativeId: 'r1', channel: 'email', occurredAt: '2026-06-01T10:00:00Z',
            sender: { channel: 'email', nativeId: 'boss@acme.com', displayName: 'Boss Wang' },
            delegate: { channel: 'email', nativeId: 'asst@acme.com', displayName: 'Assistant Lin' },
            text: 'Sent by Assistant Lin on behalf of Boss Wang.',
          },
          {
            id: 'sv_r2', nativeId: 'r2', channel: 'email', occurredAt: '2026-06-02T10:00:00Z',
            sender: { channel: 'email', nativeId: 'mgr@acme.com', displayName: 'Manager Zhang' },
            text: 'Quarterly update.',
          },
          {
            id: 'sv_r3', nativeId: 'r3', channel: 'email', occurredAt: '2026-06-03T10:00:00Z',
            sender: { channel: 'email', nativeId: 'founder@gamma.com', displayName: 'Founder Chen' },
            text: 'Intro call notes.',
          },
          {
            id: 'sv_r4', nativeId: 'r4', channel: 'email', occurredAt: '2026-06-04T10:00:00Z',
            sender: { channel: 'email', nativeId: 'boss-personal@gmail.com', displayName: 'Boss Wang Personal' },
            text: 'Personal email.',
          },
        ],
        enqueueIfAllDuplicate: false,
      });

      const bossId = app.store.resolvePersonId(ing.sources[0].personId);
      const asstId = app.store.resolvePersonId(ing.sources[0].delegatePersonId);
      const mgrId = app.store.resolvePersonId(ing.sources[1].personId);
      const founderId = app.store.resolvePersonId(ing.sources[2].personId);
      const bossPersonalId = app.store.resolvePersonId(ing.sources[3].personId);

      // Auto-suggested R4 assistant_of relation exists for Boss Wang
      const bossGraph0 = (await app.inject({ method: 'GET', url: `/api/v1/people/${bossId}/relations` })).json().relationGraph;
      assert.equal(bossGraph0.suggestedRelations.length, 1);
      assert.equal(bossGraph0.suggestedRelations[0].relationType, 'assistant_of');
      assert.equal(bossGraph0.suggestedRelations[0].personId, asstId);

      // Confirm suggested assistant_of relation
      const sugId = bossGraph0.suggestedRelations[0].relationId;
      const confirmRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/people/${bossId}/relations/${sugId}`,
        payload: { status: 'confirmed' },
      });
      assert.equal(confirmRes.statusCode, 200);

      // Edit profile
      const profRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/people/${bossId}/profile`,
        payload: { jobTitle: 'CEO', companyName: 'Acme Corp', department: 'Executive', city: 'Shanghai', notes: 'Prefers bullet summaries' },
      });
      assert.equal(profRes.statusCode, 200);
      assert.equal(profRes.json().profile.city, 'Shanghai');

      // Affiliations: Boss Wang current Acme + past Neverdia; Founder Chen current Neverdia -> automatic Alumni!
      await app.inject({
        method: 'POST', url: `/api/v1/people/${bossId}/affiliations`,
        payload: { companyName: 'Acme Corp', title: 'CEO', validFrom: '2024-01', isPrimary: true },
      });
      await app.inject({
        method: 'POST', url: `/api/v1/people/${bossId}/affiliations`,
        payload: { companyName: 'Neverdia', title: 'SVP', validFrom: '2020-01', validTo: '2023-12' },
      });
      await app.inject({
        method: 'POST', url: `/api/v1/people/${mgrId}/affiliations`,
        payload: { companyName: 'Acme Corp', title: 'VP Eng', validFrom: '2024-06', isPrimary: true },
      });
      await app.inject({
        method: 'POST', url: `/api/v1/people/${founderId}/affiliations`,
        payload: { companyName: 'Neverdia', title: 'Partner', validFrom: '2021-03', isPrimary: true },
      });

      // Reporting line: mgr reports_to boss; 2-hop intro chain: founder -> mgr -> boss
      await app.inject({
        method: 'POST', url: `/api/v1/people/${mgrId}/relations`,
        payload: { targetPersonId: bossId, relationType: 'reports_to', direction: 'outgoing' },
      });
      await app.inject({
        method: 'POST', url: `/api/v1/people/${bossId}/relations`,
        payload: { targetPersonId: mgrId, relationType: 'introduced_by', direction: 'outgoing', note: 'Board intro' },
      });
      await app.inject({
        method: 'POST', url: `/api/v1/people/${mgrId}/relations`,
        payload: { targetPersonId: founderId, relationType: 'introduced_by', direction: 'outgoing' },
      });

      // Verify structured graph on Boss Wang
      const bossDetail = (await app.inject({ method: 'GET', url: `/api/v1/people/${bossId}` })).json();
      assert.equal(bossDetail.person.profile.jobTitle, 'CEO');
      assert.deepEqual(bossDetail.relationGraph.directReports.map((r) => r.personId), [mgrId]);
      assert.deepEqual(bossDetail.relationGraph.assistants.map((r) => r.personId), [asstId]);
      assert.deepEqual(bossDetail.relationGraph.introducedBy.map((r) => r.personId), [mgrId]);
      assert.deepEqual(bossDetail.relationGraph.introducedBy[0].introPath.map((u) => u.personId), [founderId]);
      assert.deepEqual(bossDetail.relationGraph.currentColleagues.map((c) => c.personId), [mgrId]);
      assert.deepEqual(bossDetail.relationGraph.alumni.map((a) => a.personId), [founderId]);
      assert.equal(bossDetail.relationGraph.alumni[0].overlap, true);

      // Merging an S-tier person into a B-tier person preserves S tier & user tier_source!
      await app.inject({ method: 'PATCH', url: `/api/v1/people/${bossPersonalId}/tier`, payload: { tier: 'S' } });
      const mergeRes = app.store.mergePeople({ targetPersonId: bossId, sourcePersonId: bossPersonalId });
      assert.equal(mergeRes.merged, true);
      assert.equal(app.store.getPerson(bossId).tier, 'S');
      assert.equal(app.store.getPerson(bossId).tierSource, 'user');
    } finally {
      await app.close();
    }
  });
});

test('demo-web seeds S/A/B tiers, alumni overlap, reporting chain and two-hop intro chain', async (t) => {
  const demo = await startDemoWebServer({ host: '127.0.0.1', port: 0, logger: false });
  t.after(async () => {
    await demo.close();
  });
  const baseUrl = demo.url.replace(/\/$/, '');

  const people = (await (await fetch(`${baseUrl}/api/v1/people`)).json()).people;
  const colin = people.find((p) => /Colin/i.test(p.display_name));
  const colette = people.find((p) => /Colette/i.test(p.display_name));
  const maya = people.find((p) => /Maya/i.test(p.display_name));
  const jean = people.find((p) => /Jean/i.test(p.display_name));

  assert.equal(colin.tier, 'S');
  assert.equal(colette.tier, 'A');
  assert.equal(maya.tier, 'A');
  assert.equal(jean.tier, 'B');

  const colinDetail = await (await fetch(`${baseUrl}/api/v1/people/${colin.id}`)).json();
  assert.ok(colinDetail.relationGraph.introducedBy.some((r) => r.personId === maya.id));
  assert.ok(colinDetail.relationGraph.introducedPeople.some((r) => r.personId === jean.id));
  assert.ok(colinDetail.relationGraph.alumni.some((a) => a.personId === maya.id));

  const jeanDetail = await (await fetch(`${baseUrl}/api/v1/people/${jean.id}`)).json();
  assert.equal(jeanDetail.relationGraph.introducedBy[0].introPath[0].personId, maya.id);

  const brief = await (await fetch(`${baseUrl}/api/v1/brief?sort=priority`)).json();
  assert.equal(brief.sort, 'priority');
  assert.ok(Number.isFinite(brief.items[0].priorityScore));
});

test('person-project curation (manual link & derived exclusion), work-item/source project locks, and org/project catalogs', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({ dbPath: join(dir, 'proj-curation.sqlite'), vaultDir: join(dir, 'vault'), serveUi: false });
    try {
      const ing = await app.store.ingestSources({
        connection: { id: 'conn_mail', channel: 'email', displayName: 'Mail' },
        project: { id: 'proj_alpha', name: 'Project Alpha' },
        sources: [
          {
            id: 'sv_p1', nativeId: 'm_p1', channel: 'email', occurredAt: '2026-06-05T10:00:00Z',
            sender: { channel: 'email', nativeId: 'lin@acme.com', displayName: 'Lin' },
            text: 'Alpha diligence update.',
          },
          {
            id: 'sv_p2', nativeId: 'm_p2', channel: 'email', occurredAt: '2026-06-06T10:00:00Z',
            sender: { channel: 'email', nativeId: 'lin@acme.com', displayName: 'Lin' },
            text: 'Beta financing inquiry.',
          },
        ],
        enqueueIfAllDuplicate: false,
      });
      const linId = app.store.resolvePersonId(ing.sources[0].personId);

      // Add an org affiliation and check /api/v1/organizations
      await app.inject({
        method: 'POST',
        url: `/api/v1/people/${linId}/affiliations`,
        payload: { companyName: 'Acme Capital', title: 'Partner', isPrimary: true },
      });
      const orgsRes = (await app.inject({ method: 'GET', url: '/api/v1/organizations' })).json();
      assert.ok(orgsRes.organizations.some((o) => o.name === 'Acme Capital' && o.peopleCount >= 1));

      // Create a new project via /api/v1/projects (idempotent on same name)
      const create1 = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: { name: 'Project Beta', organizationName: 'Acme Capital' },
      });
      assert.equal(create1.statusCode, 201);
      const betaId = create1.json().project.id;
      const create2 = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: { name: '  project beta  ' },
      });
      assert.equal(create2.statusCode, 200);
      assert.equal(create2.json().project.id, betaId);
      assert.equal(create2.json().created, false);

      // Upsert work item under Project Alpha
      const wi = app.store.upsertWorkItem({
        publishKey: 'wi:lin:alpha', personId: linId, projectId: 'proj_alpha', status: 'published',
        title: 'Alpha & Beta mixed', summary: 'Needs project adjustment',
        candidate: { project: 'Project Alpha' },
        citations: [
          { sourceVersionId: 'sv_p1', quote: 'Alpha diligence update.' },
          { sourceVersionId: 'sv_p2', quote: 'Beta financing inquiry.' },
        ],
      });

      // 1. Manually link Lin to a brand-new Project Gamma without any messages yet
      const linkRes = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${linId}/projects`,
        payload: { projectName: 'Project Gamma' },
      });
      assert.equal(linkRes.statusCode, 200);
      const gammaId = linkRes.json().project.id;

      let linDetail = (await app.inject({ method: 'GET', url: `/api/v1/people/${linId}` })).json();
      assert.deepEqual(
        linDetail.projects.map((p) => p.name).sort(),
        ['Project Alpha', 'Project Gamma'],
      );
      let peopleList = (await app.inject({ method: 'GET', url: '/api/v1/people' })).json().people;
      assert.deepEqual(
        peopleList.find((p) => p.id === linId).projects.map((p) => p.name).sort(),
        ['Project Alpha', 'Project Gamma'],
      );

      // 2. Remove derived Project Alpha -> suppressed via 'excluded' in both detail & listPeople!
      const exclRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/people/${linId}/projects/proj_alpha`,
      });
      assert.equal(exclRes.statusCode, 200);
      assert.equal(exclRes.json().mode, 'excluded');

      linDetail = (await app.inject({ method: 'GET', url: `/api/v1/people/${linId}` })).json();
      assert.deepEqual(linDetail.projects.map((p) => p.id), [gammaId]);
      peopleList = (await app.inject({ method: 'GET', url: '/api/v1/people' })).json().people;
      assert.deepEqual(peopleList.find((p) => p.id === linId).projects.map((p) => p.id), [gammaId]);

      // Remove purely manual Project Gamma -> deleted cleanly
      const remRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/people/${linId}/projects/${gammaId}`,
      });
      assert.equal(remRes.statusCode, 200);
      assert.equal(remRes.json().mode, 'removed');

      // 3. Reassign work item to Project Beta & lock -> recompute trying Project Alpha MUST NOT overwrite!
      const rebindRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/work-items/${wi.id}/project`,
        payload: { projectId: betaId },
      });
      assert.equal(rebindRes.statusCode, 200);
      assert.equal(rebindRes.json().projectId, betaId);
      assert.equal(rebindRes.json().projectLocked, true);
      assert.equal(rebindRes.json().syncedSourceCount, 2);

      app.store.upsertWorkItem({
        publishKey: 'wi:lin:alpha', personId: linId, projectId: 'proj_alpha', status: 'published',
        title: 'Recomputed work item', summary: 'Still locked to Beta',
        candidate: { project: 'Project Alpha' },
        citations: [
          { sourceVersionId: 'sv_p1', quote: 'Alpha diligence update.' },
          { sourceVersionId: 'sv_p2', quote: 'Beta financing inquiry.' },
        ],
      });
      const wiDetail = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${wi.id}` })).json().item;
      assert.equal(wiDetail.project_id, betaId);
      assert.equal(wiDetail.projectLocked, true);
      assert.equal(wiDetail.evidence.find((e) => e.sourceVersionId === 'sv_p2').projectId, betaId);

      // 4. Reassign single source sv_p1 back to Project Alpha
      const svProjRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/work-items/${wi.id}/sources/sv_p1/project`,
        payload: { projectId: 'proj_alpha' },
      });
      assert.equal(svProjRes.statusCode, 200);
      assert.equal(svProjRes.json().projectId, 'proj_alpha');

      // 5. Split sv_p2 into a new work item directly under new project 'Project Delta'
      const splitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wi.id}/sources/sv_p2/split`,
        payload: { title: 'Delta inquiry', projectName: 'Project Delta' },
      });
      assert.equal(splitRes.statusCode, 201);
      const deltaWi = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${splitRes.json().newWorkItem.id}` })).json().item;
      assert.equal(deltaWi.project_name, 'Project Delta');
      assert.equal(deltaWi.projectLocked, true);

      // 6. Unlock project allows recompute to change project again
      const unlockRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/work-items/${wi.id}/project`,
        payload: { unlockProject: true },
      });
      assert.equal(unlockRes.statusCode, 200);
      assert.equal(unlockRes.json().projectLocked, false);
    } finally {
      await app.close();
    }
  });
});
