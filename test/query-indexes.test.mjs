import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import { CORE_QUERY_INDEX_NAMES } from '../src/db/query-indexes.mjs';

const EXPECTED_COLUMNS = {
  idx_identity_link_person_status: ['person_id', 'status', 'identity_id'],
  idx_source_version_sender_active: ['sender_identity_id', 'retracted', 'occurred_at'],
  idx_source_version_project_active: ['project_id', 'retracted', 'sender_identity_id'],
  idx_work_item_person_updated: ['person_id', 'updated_at', 'id'],
  idx_work_item_project: ['project_id', 'person_id'],
};

function explain(db, sql, params = []) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail).join('\n');
}

test('fresh databases create the core query indexes with their intended columns', () => {
  const store = createStore({ dbPath: ':memory:' });
  try {
    const placeholders = CORE_QUERY_INDEX_NAMES.map(() => '?').join(',');
    const names = store.db.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'index' AND name IN (${placeholders})
       ORDER BY name`,
    ).all(...CORE_QUERY_INDEX_NAMES).map((row) => row.name);
    assert.deepEqual(names, [...CORE_QUERY_INDEX_NAMES].sort());

    for (const [name, expectedColumns] of Object.entries(EXPECTED_COLUMNS)) {
      const columns = store.db.prepare(`PRAGMA index_info('${name}')`).all()
        .sort((left, right) => left.seqno - right.seqno)
        .map((row) => row.name);
      assert.deepEqual(columns, expectedColumns);
    }
  } finally {
    store.close();
  }
});

test('core person, timeline, work-item and project queries use the added indexes', () => {
  const store = createStore({ dbPath: ':memory:' });
  try {
    const db = store.db;
    const createdAt = '2026-01-01T00:00:00.000Z';
    db.exec('BEGIN');
    db.prepare(
      `INSERT INTO connection (id, channel, display_name, created_at)
       VALUES ('conn_mail', 'email', 'Mail', ?)`,
    ).run(createdAt);
    const insertProject = db.prepare(`INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)`);
    const insertPerson = db.prepare(
      `INSERT INTO person (id, display_name, is_self, priority, created_at)
       VALUES (?, ?, 0, 'normal', ?)`,
    );
    const insertIdentity = db.prepare(
      `INSERT INTO identity
       (id, channel, tenant_key, native_id, kind, display_name, message_count)
       VALUES (?, ?, '', ?, 'person', ?, 1)`,
    );
    const insertLink = db.prepare(
      `INSERT INTO identity_link (identity_id, person_id, status, method, evidence)
       VALUES (?, ?, 'auto', 'init', '{}')`,
    );
    const insertSource = db.prepare(
      `INSERT INTO source_version
       (id, connection_id, channel, native_id, content_hash, file_path,
        sender_identity_id, project_id, occurred_at, retracted, created_at)
       VALUES (?, 'conn_mail', 'email', ?, 'hash', '/dev/null', ?, ?, ?, ?, ?)`,
    );
    const insertWorkItem = db.prepare(
      `INSERT INTO work_item
       (id, publish_key, person_id, project_id, status, title, summary,
        candidate_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'published', 'Title', 'Summary', '{}', ?, ?)`,
    );

    for (let index = 0; index < 20; index += 1) {
      insertProject.run(`project_${index}`, `Project ${index}`, createdAt);
    }
    for (let index = 0; index < 600; index += 1) {
      const personId = `person_${index}`;
      const identityId = `identity_${index}`;
      insertPerson.run(personId, `Person ${index}`, createdAt);
      insertIdentity.run(identityId, 'email', `person_${index}@example.com`, `Person ${index}`);
      insertLink.run(identityId, personId);
      insertSource.run(
        `source_${index}`,
        `message_${index}`,
        identityId,
        `project_${index % 20}`,
        `2026-02-${String((index % 27) + 1).padStart(2, '0')}T00:00:00.000Z`,
        index % 10 === 0 ? 1 : 0,
        createdAt,
      );
      insertWorkItem.run(
        `work_${index}`,
        `publish_${index}`,
        personId,
        `project_${(index + 1) % 20}`,
        createdAt,
        `2026-03-${String((index % 27) + 1).padStart(2, '0')}T00:00:00.000Z`,
      );
    }
    db.exec('COMMIT');
    db.exec('ANALYZE');

    const identityLookup = explain(
      db,
      `SELECT i.*, il.status AS link_status, il.method AS link_method, il.version AS link_version
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
       ORDER BY i.channel, i.native_id`,
      ['person_10'],
    );
    assert.match(identityLookup, /SEARCH il USING (?:COVERING )?INDEX idx_identity_link_person_status/);

    const peopleStats = explain(
      db,
      `SELECT il.person_id AS target_person_id, COUNT(sv.id) AS active_count,
              MAX(sv.occurred_at) AS last_at
       FROM identity_link il
       JOIN person p ON p.id = il.person_id
       JOIN source_version sv ON sv.sender_identity_id = il.identity_id
       WHERE p.merged_into IS NULL AND il.status IN ('auto', 'confirmed') AND sv.retracted = 0
       GROUP BY il.person_id`,
    );
    assert.match(peopleStats, /USING (?:COVERING )?INDEX idx_identity_link_person_status/);
    assert.match(peopleStats, /SEARCH sv USING (?:COVERING )?INDEX idx_source_version_sender_active/);

    const peopleProjects = explain(
      db,
      `SELECT DISTINCT il.person_id AS target_person_id, pr.id, pr.name
       FROM identity_link il
       JOIN source_version sv ON sv.sender_identity_id = il.identity_id
       JOIN project pr ON pr.id = sv.project_id
       WHERE il.person_id IN (?, ?) AND il.status IN ('auto', 'confirmed') AND sv.retracted = 0
       ORDER BY il.person_id, pr.id, pr.name`,
      ['person_10', 'person_20'],
    );
    assert.match(peopleProjects, /SEARCH il USING (?:COVERING )?INDEX idx_identity_link_person_status/);
    assert.match(peopleProjects, /SEARCH sv USING (?:COVERING )?INDEX idx_source_version_sender_active/);

    const selectedPeopleProjects = explain(
      db,
      `SELECT DISTINCT sv.sender_identity_id, pr.id, pr.name
       FROM source_version sv
       JOIN project pr ON pr.id = sv.project_id
       WHERE sv.sender_identity_id IN (?, ?) AND sv.retracted = 0
       ORDER BY pr.id, pr.name, sv.sender_identity_id`,
      ['identity_10', 'identity_11'],
    );
    assert.match(
      selectedPeopleProjects,
      /USING (?:COVERING )?INDEX idx_source_version_(?:sender_active|project_active)/,
    );

    const timelineSources = explain(
      db,
      `SELECT sv.*, c.display_name AS connection_name
       FROM source_version sv
       JOIN connection c ON c.id = sv.connection_id
       WHERE sv.sender_identity_id IN (?, ?) AND sv.retracted = 0`,
      ['identity_10', 'identity_11'],
    );
    assert.match(timelineSources, /SEARCH sv USING (?:COVERING )?INDEX idx_source_version_sender_active/);

    const timelineWorkItems = explain(
      db,
      `SELECT wi.*, pr.name AS project_name
       FROM work_item wi
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.person_id = ?
       ORDER BY wi.updated_at DESC, wi.id ASC`,
      ['person_10'],
    );
    assert.match(timelineWorkItems, /SEARCH wi USING (?:COVERING )?INDEX idx_work_item_person_updated/);
    assert.doesNotMatch(timelineWorkItems, /USE TEMP B-TREE FOR ORDER BY/);

    const projectSources = explain(
      db,
      `SELECT DISTINCT p.id, sv.project_id
       FROM source_version sv
       JOIN identity_link il ON il.identity_id = sv.sender_identity_id
         AND il.status IN ('auto', 'confirmed')
       JOIN person p ON p.id = il.person_id
       WHERE sv.project_id IN (?, ?) AND sv.retracted = 0
         AND p.merged_into IS NULL AND p.id != ?`,
      ['project_1', 'project_2', 'person_10'],
    );
    assert.match(projectSources, /SEARCH sv USING (?:COVERING )?INDEX idx_source_version_project_active/);

    const projectWorkItems = explain(
      db,
      `SELECT DISTINCT p.id, wi.project_id
       FROM work_item wi
       JOIN person p ON p.id = wi.person_id
       WHERE wi.project_id IN (?, ?) AND p.merged_into IS NULL AND p.id != ?`,
      ['project_1', 'project_2', 'person_10'],
    );
    assert.match(projectWorkItems, /SEARCH wi USING (?:COVERING )?INDEX idx_work_item_project/);
  } finally {
    store.close();
  }
});
