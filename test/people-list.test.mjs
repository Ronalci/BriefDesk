import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';

const BASE_TIME = '2026-01-01T00:00:00.000Z';

function insertPerson(db, { id, name = id, isSelf = 0, priority = 'normal', created = BASE_TIME }) {
  db.prepare(
    `INSERT INTO person (id, display_name, is_self, priority, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, name, isSelf, priority, created);
}

function insertIdentity(db, { id, channel = 'email', nativeId = id, count = 0, seen = BASE_TIME }) {
  db.prepare(
    `INSERT INTO identity
     (id, channel, tenant_key, native_id, kind, display_name, first_seen_at, last_seen_at, message_count)
     VALUES (?, ?, '', ?, 'person', ?, ?, ?, ?)`,
  ).run(id, channel, nativeId, id, seen, seen, count);
}

function insertLink(db, { identityId, personId, status = 'auto', method = 'init', decidedAt = BASE_TIME }) {
  db.prepare(
    `INSERT INTO identity_link
     (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
     VALUES (?, ?, ?, ?, 1.0, '{}', 'system', ?, 1)`,
  ).run(identityId, personId, status, method, decidedAt);
}

function insertSource(db, { id, identityId, projectId, occurredAt, retracted = 0 }) {
  db.prepare(
    `INSERT INTO source_version
     (id, connection_id, channel, native_id, version, content_hash, file_path,
      sender_identity_id, project_id, occurred_at, retracted, created_at)
     VALUES (?, 'conn_mail', 'email', ?, 1, 'hash', '/dev/null', ?, ?, ?, ?, ?)`,
  ).run(id, id, identityId, projectId, occurredAt, retracted, BASE_TIME);
}

function insertWorkItem(db, { id, personId, projectId, status = 'published', updatedAt }) {
  db.prepare(
    `INSERT INTO work_item
     (id, publish_key, person_id, project_id, status, title, summary, candidate_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '', '{}', ?, ?)`,
  ).run(id, `key_${id}`, personId, projectId, status, `Title ${id}`, BASE_TIME, updatedAt);
}

function seedLookups(db) {
  db.prepare(
    `INSERT INTO connection (id, channel, display_name, created_at)
     VALUES ('conn_mail', 'email', 'Mail', ?)`,
  ).run(BASE_TIME);
  const project = db.prepare(`INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)`);
  for (const id of ['p1', 'p2', 'p3', 'p4']) project.run(id, `Project ${id}`, BASE_TIME);
}

test('listPeople uses a constant number of queries for a large contact set', () => {
  const store = createStore({ dbPath: ':memory:' });
  try {
    seedLookups(store.db);
    const contactCount = 30;
    for (let index = 0; index < contactCount; index += 1) {
      const personId = `person_${index}`;
      const identityId = `identity_${index}`;
      insertPerson(store.db, {
        id: personId,
        created: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      });
      insertIdentity(store.db, {
        id: identityId,
        channel: index % 2 === 0 ? 'email' : 'feishu',
        nativeId: `native_${index}`,
      });
      insertLink(store.db, { identityId, personId });
      insertSource(store.db, {
        id: `source_${index}`,
        identityId,
        projectId: 'p1',
        occurredAt: BASE_TIME,
      });
      insertWorkItem(store.db, {
        id: `work_${index}`,
        personId,
        projectId: 'p2',
        updatedAt: BASE_TIME,
      });
    }
    for (let index = 0; index < 6; index += 1) {
      const identityId = `suggested_${index}`;
      insertIdentity(store.db, { id: identityId });
      insertLink(store.db, { identityId, personId: `person_${index}`, status: 'suggested' });
    }

    const originalPrepare = store.db.prepare.bind(store.db);
    let queryCount = 0;
    store.db.prepare = (...args) => {
      queryCount += 1;
      return originalPrepare(...args);
    };

    const counts = [];
    for (const limit of [1, 10, contactCount, 100]) {
      queryCount = 0;
      const people = store.listPeople({ limit });
      counts.push(queryCount);
      assert.equal(people.length, Math.min(limit, contactCount));
    }

    assert.ok(counts.every((count) => count <= 7), `expected at most 7 queries, got ${counts.join(', ')}`);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
  } finally {
    store.close();
  }
});

test('listPeople preserves ranking, pagination, enrichment and retraction semantics', () => {
  const store = createStore({ dbPath: ':memory:' });
  try {
    seedLookups(store.db);

    insertPerson(store.db, { id: 'self', isSelf: 1, priority: 'low', created: '2026-01-05T00:00:00Z' });
    insertPerson(store.db, { id: 'high', priority: 'high', created: '2026-01-06T00:00:00Z' });
    insertPerson(store.db, { id: 'beta', created: '2026-01-01T00:00:00Z' });
    insertPerson(store.db, { id: 'alpha', created: '2026-01-03T00:00:00Z' });
    insertPerson(store.db, { id: 'delta', created: '2026-01-04T00:00:00Z' });
    insertPerson(store.db, { id: 'unknown-priority', priority: 'unexpected', created: '2026-01-02T00:00:00Z' });
    insertPerson(store.db, { id: 'gamma', priority: 'low', created: '2026-01-07T00:00:00Z' });

    insertIdentity(store.db, {
      id: 'beta-mail',
      nativeId: 'beta@example.com',
      count: 9,
      seen: '2026-02-10T00:00:00Z',
    });
    insertLink(store.db, { identityId: 'beta-mail', personId: 'beta' });
    insertSource(store.db, {
      id: 'beta-source',
      identityId: 'beta-mail',
      projectId: 'p3',
      occurredAt: '2026-06-01T00:00:00Z',
    });

    insertIdentity(store.db, {
      id: 'alpha-mail',
      channel: 'email',
      nativeId: 'alpha@example.com',
      count: 3,
      seen: '2026-01-10T00:00:00Z',
    });
    insertIdentity(store.db, {
      id: 'alpha-feishu',
      channel: 'feishu',
      nativeId: 'ou_alpha',
      count: 4,
      seen: '2026-02-01T00:00:00Z',
    });
    insertIdentity(store.db, {
      id: 'alpha-wecom',
      channel: 'wecom',
      nativeId: 'wc_alpha',
      count: 2,
      seen: '2026-03-01T00:00:00Z',
    });
    insertLink(store.db, { identityId: 'alpha-mail', personId: 'alpha', status: 'confirmed', method: 'user' });
    insertLink(store.db, { identityId: 'alpha-feishu', personId: 'alpha' });
    insertLink(store.db, { identityId: 'alpha-wecom', personId: 'alpha' });
    insertSource(store.db, {
      id: 'alpha-source-1',
      identityId: 'alpha-mail',
      projectId: 'p1',
      occurredAt: '2026-03-01T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'alpha-source-2',
      identityId: 'alpha-mail',
      projectId: 'p1',
      occurredAt: '2026-03-02T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'alpha-source-3',
      identityId: 'alpha-feishu',
      projectId: 'p2',
      occurredAt: '2026-05-01T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'alpha-source-4',
      identityId: 'alpha-wecom',
      projectId: 'p1',
      occurredAt: '2026-04-01T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'alpha-retracted',
      identityId: 'alpha-mail',
      projectId: 'p3',
      occurredAt: '2026-12-01T00:00:00Z',
      retracted: 1,
    });
    insertIdentity(store.db, { id: 'alpha-suggested', nativeId: 'maybe@example.com' });
    insertLink(store.db, { identityId: 'alpha-suggested', personId: 'alpha', status: 'suggested' });
    insertIdentity(store.db, { id: 'alpha-rejected', nativeId: 'nope@example.com' });
    insertLink(store.db, { identityId: 'alpha-rejected', personId: 'alpha', status: 'rejected' });

    insertWorkItem(store.db, {
      id: 'wi-1', personId: 'alpha', projectId: 'p1', status: 'published', updatedAt: '2026-05-03T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'wi-2', personId: 'alpha', projectId: 'p1', status: 'completed', updatedAt: '2026-05-05T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'wi-3',
      personId: 'alpha',
      projectId: 'p2',
      status: 'pending_verification',
      updatedAt: '2026-05-04T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'wi-4', personId: 'alpha', projectId: 'p4', status: 'stale', updatedAt: '2026-05-02T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'wi-5', personId: 'alpha', projectId: 'p2', status: 'published', updatedAt: '2026-05-01T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'wi-6', personId: 'alpha', projectId: 'p1', status: 'muted', updatedAt: '2026-04-01T00:00:00Z',
    });

    insertIdentity(store.db, { id: 'delta-mail', count: 0, seen: '2026-11-01T00:00:00Z' });
    insertLink(store.db, { identityId: 'delta-mail', personId: 'delta' });
    insertSource(store.db, {
      id: 'delta-source-1',
      identityId: 'delta-mail',
      projectId: 'p3',
      occurredAt: '2026-03-10T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'delta-source-2',
      identityId: 'delta-mail',
      projectId: 'p3',
      occurredAt: '2026-03-20T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'delta-retracted',
      identityId: 'delta-mail',
      projectId: 'p4',
      occurredAt: '2026-12-30T00:00:00Z',
      retracted: 1,
    });

    insertIdentity(store.db, { id: 'gamma-mail', count: 100, seen: '2026-10-01T00:00:00Z' });
    insertLink(store.db, { identityId: 'gamma-mail', personId: 'gamma' });

    const people = store.listPeople({ limit: 100 });
    assert.deepEqual(
      people.map((person) => person.id),
      ['self', 'high', 'beta', 'alpha', 'delta', 'unknown-priority', 'gamma'],
    );

    const beta = people.find((person) => person.id === 'beta');
    assert.equal(beta.messageCount, 9);
    assert.equal(beta.identityCount, 1);
    assert.equal(beta.lastSeenAt, '2026-06-01T00:00:00Z');

    const alpha = people.find((person) => person.id === 'alpha');
    assert.equal(alpha.messageCount, 9);
    assert.equal(alpha.identityCount, 3);
    assert.deepEqual(alpha.channels, ['email', 'feishu', 'wecom']);
    assert.deepEqual(alpha.identities.map((identity) => identity.id), ['alpha-mail', 'alpha-feishu', 'alpha-wecom']);
    assert.equal(alpha.identities[0].link_status, 'confirmed');
    assert.equal(alpha.identities[0].link_method, 'user');
    assert.equal(alpha.lastSeenAt, '2026-05-01T00:00:00Z');
    assert.deepEqual(alpha.projects.map((project) => project.id), ['p1', 'p2', 'p4']);
    assert.equal(alpha.workItemCount, 6);
    assert.equal(alpha.openWorkItemCount, 3);
    assert.equal(alpha.latestWorkItem.id, 'wi-2');
    assert.deepEqual(alpha.recentWorkItems.map((item) => item.id), ['wi-2', 'wi-3', 'wi-1', 'wi-4', 'wi-5']);
    assert.equal(alpha.pendingSuggestionsCount, 1);

    const delta = people.find((person) => person.id === 'delta');
    assert.equal(delta.messageCount, 2);
    assert.equal(delta.lastSeenAt, '2026-03-20T00:00:00Z');
    assert.deepEqual(delta.projects.map((project) => project.id), ['p3']);

    const gamma = people.find((person) => person.id === 'gamma');
    assert.equal(gamma.messageCount, 100);
    assert.equal(gamma.lastSeenAt, '2026-10-01T00:00:00Z');

    assert.deepEqual(store.listPeople({ limit: 2 }).map((person) => person.id), ['self', 'high']);
    assert.deepEqual(store.listPeople({ limit: 3 }).map((person) => person.id), ['self', 'high', 'beta']);
  } finally {
    store.close();
  }
});

test('listPeople retains merged-person behavior when includeMerged is enabled', () => {
  const store = createStore({ dbPath: ':memory:' });
  try {
    seedLookups(store.db);
    insertPerson(store.db, { id: 'target', created: '2026-01-01T00:00:00Z' });
    insertPerson(store.db, { id: 'source', created: '2026-01-02T00:00:00Z' });

    insertIdentity(store.db, {
      id: 'target-mail',
      nativeId: 'target@example.com',
      count: 1,
      seen: '2026-03-01T00:00:00Z',
    });
    insertIdentity(store.db, {
      id: 'source-feishu',
      channel: 'feishu',
      nativeId: 'ou_source',
      count: 1,
      seen: '2026-04-01T00:00:00Z',
    });
    insertLink(store.db, { identityId: 'target-mail', personId: 'target' });
    insertLink(store.db, { identityId: 'source-feishu', personId: 'source' });
    insertSource(store.db, {
      id: 'target-source',
      identityId: 'target-mail',
      projectId: 'p1',
      occurredAt: '2026-03-01T00:00:00Z',
    });
    insertSource(store.db, {
      id: 'source-source',
      identityId: 'source-feishu',
      projectId: 'p2',
      occurredAt: '2026-04-01T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'target-work', personId: 'target', projectId: 'p1', updatedAt: '2026-05-01T00:00:00Z',
    });
    insertWorkItem(store.db, {
      id: 'source-work', personId: 'source', projectId: 'p3', updatedAt: '2026-05-02T00:00:00Z',
    });
    insertIdentity(store.db, { id: 'target-suggested' });
    insertLink(store.db, { identityId: 'target-suggested', personId: 'target', status: 'suggested' });
    insertIdentity(store.db, { id: 'source-suggested' });
    insertLink(store.db, { identityId: 'source-suggested', personId: 'source', status: 'suggested' });

    const merge = store.mergePeople({
      targetPersonId: 'target',
      sourcePersonId: 'source',
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
    });
    assert.equal(merge.merged, true);

    const activePeople = store.listPeople();
    assert.deepEqual(activePeople.map((person) => person.id), ['target']);
    const target = activePeople[0];
    assert.deepEqual(target.identities.map((identity) => identity.id), ['target-mail', 'source-feishu']);
    assert.deepEqual(target.channels, ['email', 'feishu']);
    assert.equal(target.messageCount, 2);
    assert.equal(target.lastSeenAt, '2026-04-01T00:00:00Z');
    assert.deepEqual(target.projects.map((project) => project.id), ['p1', 'p2', 'p3']);
    assert.equal(target.workItemCount, 2);
    assert.equal(target.openWorkItemCount, 1);
    assert.equal(target.latestWorkItem.id, 'source-work');
    assert.equal(target.latestWorkItem.status, 'stale');
    assert.equal(target.pendingSuggestionsCount, 1);

    const withMerged = store.listPeople({ includeMerged: true });
    assert.deepEqual(withMerged.map((person) => person.id), ['target', 'source']);
    const source = withMerged.find((person) => person.id === 'source');
    assert.equal(source.merged_into, 'target');
    assert.deepEqual(source.identities.map((identity) => identity.id), ['target-mail', 'source-feishu']);
    assert.equal(source.messageCount, 2);
    assert.equal(source.lastSeenAt, '2026-04-01T00:00:00Z');
    assert.deepEqual(source.projects.map((project) => project.id), ['p1', 'p2']);
    assert.equal(source.workItemCount, 0);
    assert.equal(source.pendingSuggestionsCount, 0);
  } finally {
    store.close();
  }
});
