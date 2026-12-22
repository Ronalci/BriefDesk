import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertSupportedSchemaVersion } from './migrations.mjs';
import { ensureSchedulerSchema } from '../notify/scheduler.mjs';
import { ensureBriefIndexes, registerSearchFunctions } from './brief-query.mjs';
import { ensureExtendedQueryIndexes, ensureQueryIndexes } from './query-indexes.mjs';
import { ensureSourceIdentityContextTable } from './source-identity-context.mjs';

export const CONTACT_MGMT_TABLES = Object.freeze([
  'person_profile',
  'work_item_participant',
  'work_item_source_pin',
  'person_relation',
]);

export const CONTACT_MGMT_COLUMNS = Object.freeze([
  ['person', 'tier'],
  ['person', 'tier_source'],
  ['work_item', 'person_locked'],
  ['work_item', 'manual_priority'],
  ['affiliation', 'department'],
  ['affiliation', 'is_primary'],
  ['affiliation', 'source'],
]);

export const PROJECT_CURATION_TABLES = Object.freeze([
  'person_project',
]);

export const PROJECT_CURATION_COLUMNS = Object.freeze([
  ['work_item', 'project_locked'],
]);

function tableColumnSet(db, tableName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return new Set(rows.map((r) => r.name));
}

export function ensureContactManagementSchema(db) {
  const personCols = tableColumnSet(db, 'person');
  let addedPersonTier = false;
  if (personCols.size > 0 && !personCols.has('tier')) {
    db.exec(`ALTER TABLE person ADD COLUMN tier TEXT NOT NULL DEFAULT 'B'`);
    addedPersonTier = true;
  }
  if (personCols.size > 0 && !personCols.has('tier_source')) {
    db.exec(`ALTER TABLE person ADD COLUMN tier_source TEXT NOT NULL DEFAULT 'system'`);
  }
  if (addedPersonTier) {
    db.exec(`
      UPDATE person
      SET tier = CASE lower(trim(priority))
        WHEN 'high' THEN 'A'
        WHEN 'low' THEN 'C'
        ELSE 'B'
      END
    `);
  }

  const workItemCols = tableColumnSet(db, 'work_item');
  if (workItemCols.size > 0 && !workItemCols.has('person_locked')) {
    db.exec(`ALTER TABLE work_item ADD COLUMN person_locked INTEGER NOT NULL DEFAULT 0`);
  }
  if (workItemCols.size > 0 && !workItemCols.has('manual_priority')) {
    db.exec(`ALTER TABLE work_item ADD COLUMN manual_priority TEXT`);
  }

  const affiliationCols = tableColumnSet(db, 'affiliation');
  if (affiliationCols.size > 0 && !affiliationCols.has('department')) {
    db.exec(`ALTER TABLE affiliation ADD COLUMN department TEXT`);
  }
  if (affiliationCols.size > 0 && !affiliationCols.has('is_primary')) {
    db.exec(`ALTER TABLE affiliation ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0`);
  }
  if (affiliationCols.size > 0 && !affiliationCols.has('source')) {
    db.exec(`ALTER TABLE affiliation ADD COLUMN source TEXT NOT NULL DEFAULT 'system'`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS person_profile (
      person_id TEXT PRIMARY KEY REFERENCES person(id) ON DELETE CASCADE,
      job_title TEXT,
      company_name TEXT,
      department TEXT,
      email TEXT,
      phone TEXT,
      city TEXT,
      birth_month TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_item_participant (
      work_item_id TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
      person_id TEXT NOT NULL REFERENCES person(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'collaborator', -- primary | decision_maker | verifier | assistant | collaborator
      origin TEXT NOT NULL DEFAULT 'user',       -- system | user
      is_removed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (work_item_id, person_id)
    );

    CREATE TABLE IF NOT EXISTS work_item_source_pin (
      source_version_id TEXT PRIMARY KEY REFERENCES source_version(id) ON DELETE CASCADE,
      work_item_id TEXT REFERENCES work_item(id) ON DELETE SET NULL,
      pin_mode TEXT NOT NULL CHECK (pin_mode IN ('pinned', 'excluded')),
      override_person_id TEXT REFERENCES person(id) ON DELETE SET NULL,
      decided_by TEXT NOT NULL DEFAULT 'user',
      reason TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS person_relation (
      id TEXT PRIMARY KEY,
      from_person_id TEXT NOT NULL REFERENCES person(id) ON DELETE CASCADE,
      to_person_id TEXT NOT NULL REFERENCES person(id) ON DELETE CASCADE,
      relation_type TEXT NOT NULL CHECK (relation_type IN ('reports_to', 'assistant_of', 'introduced_by', 'partner_with')),
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'suggested', 'rejected')),
      source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'rule')),
      evidence_source_version_id TEXT REFERENCES source_version(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (from_person_id, to_person_id, relation_type)
    );

    CREATE INDEX IF NOT EXISTS idx_wip_person
      ON work_item_participant(person_id, is_removed, work_item_id);

    CREATE INDEX IF NOT EXISTS idx_wisp_work_item
      ON work_item_source_pin(work_item_id, pin_mode);

    CREATE INDEX IF NOT EXISTS idx_wisp_override_person
      ON work_item_source_pin(override_person_id)
      WHERE override_person_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_person_rel_from
      ON person_relation(from_person_id, status);

    CREATE INDEX IF NOT EXISTS idx_person_rel_to
      ON person_relation(to_person_id, status);

    CREATE INDEX IF NOT EXISTS idx_affiliation_org
      ON affiliation(organization_id, person_id);
  `);
}

export function ensureProjectCurationSchema(db) {
  const workItemCols = tableColumnSet(db, 'work_item');
  if (workItemCols.size > 0 && !workItemCols.has('project_locked')) {
    db.exec(`ALTER TABLE work_item ADD COLUMN project_locked INTEGER NOT NULL DEFAULT 0`);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS person_project (
      person_id TEXT NOT NULL REFERENCES person(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'manual' CHECK (status IN ('manual', 'excluded')),
      role TEXT NOT NULL DEFAULT '',
      decided_by TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (person_id, project_id)
    );

    CREATE INDEX IF NOT EXISTS idx_person_project_project
      ON person_project(project_id, status, person_id);
  `);
}

export function ensureCoreSchema(db) {
  ensureSchedulerSchema(db);
  ensureBriefIndexes(db);
  ensureQueryIndexes(db);
  ensureExtendedQueryIndexes(db);
  ensureSourceIdentityContextTable(db);
  ensureContactManagementSchema(db);
  ensureProjectCurationSchema(db);
}

export const SCHEMA_VERSION = 8;

const txDepthByDb = new WeakMap();
const stmtCacheByDb = new WeakMap();

export function prepareCached(db, sql) {
  let cache = stmtCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    stmtCacheByDb.set(db, cache);
  }
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    if (cache.size >= 256) cache.clear();
    cache.set(sql, stmt);
  }
  return stmt;
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  try {
    assertSupportedSchemaVersion(db);
  } catch (error) {
    db.close();
    throw error;
  }
  // Strict WAL concurrency & read performance settings for multi-process access
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32000;
    ${dbPath !== ':memory:' ? 'PRAGMA mmap_size = 268435456;' : ''}
  `);
  registerSearchFunctions(db);
  initSchema(db);
  return db;
}

export function withImmediateTransaction(db, fn) {
  const depth = txDepthByDb.get(db) || 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore secondary rollback failure
      }
      throw error;
    } finally {
      txDepthByDb.delete(db);
    }
  }

  const sp = `bd_sp_${depth}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      // ignore secondary rollback failure
    }
    throw error;
  } finally {
    txDepthByDb.set(db, depth);
  }
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- 1. Connections & sync cursors
    CREATE TABLE IF NOT EXISTS connection (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,            -- feishu | email | wecom | public
      tenant_key TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL,
      scope_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active', -- active | paused | revoked | error
      last_synced_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_cursor (
      connection_id TEXT NOT NULL REFERENCES connection(id),
      scope_key TEXT NOT NULL,
      cursor_value TEXT NOT NULL,
      coverage_status TEXT NOT NULL DEFAULT 'complete', -- complete | partial | gap
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, scope_key)
    );

    CREATE TABLE IF NOT EXISTS mail_sync_activity (
      connection_id TEXT PRIMARY KEY REFERENCES connection(id) ON DELETE CASCADE,
      owner TEXT,
      lease_until INTEGER,
      attempted_at TEXT NOT NULL,
      succeeded_at TEXT
    );

    CREATE TABLE IF NOT EXISTS msgraph_calendar_window (
      connection_id TEXT PRIMARY KEY REFERENCES connection(id) ON DELETE CASCADE,
      access_key TEXT NOT NULL,
      date_key TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('complete', 'gap')),
      reason TEXT,
      meetings_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS credential (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES connection(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'default',
      ciphertext_b64 TEXT NOT NULL,
      iv_b64 TEXT NOT NULL,
      tag_b64 TEXT NOT NULL,
      key_version INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      status TEXT NOT NULL DEFAULT 'active', -- active | expired | revoked | invalid
      updated_at TEXT NOT NULL,
      UNIQUE (connection_id, kind)
    );

    CREATE INDEX IF NOT EXISTS idx_credential_connection
      ON credential(connection_id, status);

    -- 2. Cross-channel identity model (02-技术方案-BriefDesk跨渠道身份识别方案 §2)
    CREATE TABLE IF NOT EXISTS identity (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,            -- email | feishu | wecom | public
      tenant_key TEXT NOT NULL DEFAULT '',
      native_id TEXT NOT NULL,          -- normalized email / open_id / userid / external_userid
      kind TEXT NOT NULL DEFAULT 'unknown', -- person | shared | bot | unknown
      display_name TEXT,
      first_seen_at TEXT,
      last_seen_at TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE (channel, tenant_key, native_id)
    );

    CREATE TABLE IF NOT EXISTS identity_attr (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL REFERENCES identity(id),
      type TEXT NOT NULL,               -- email | phone | name | en_name | title | company | domain | union_id
      norm_value TEXT NOT NULL,
      raw_value TEXT NOT NULL,
      authority TEXT NOT NULL,          -- authoritative | observed | inferred
      source TEXT NOT NULL,
      evidence_version INTEGER NOT NULL DEFAULT 1,
      observed_at TEXT NOT NULL,
      UNIQUE (identity_id, type, norm_value, source)
    );

    CREATE TABLE IF NOT EXISTS person (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0,
      priority TEXT NOT NULL DEFAULT 'normal', -- high | normal | low (kept synced with tier)
      tier TEXT NOT NULL DEFAULT 'B',          -- S | A | B | C
      tier_source TEXT NOT NULL DEFAULT 'system', -- system | user
      merged_into TEXT REFERENCES person(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS identity_link (
      identity_id TEXT NOT NULL REFERENCES identity(id),
      person_id TEXT NOT NULL REFERENCES person(id),
      status TEXT NOT NULL,             -- auto | confirmed | suggested | rejected
      method TEXT NOT NULL,             -- R1..R8 | score | user | init
      score REAL,
      evidence TEXT NOT NULL DEFAULT '{}',
      decided_by TEXT,
      decided_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (identity_id, person_id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS one_active_link
      ON identity_link(identity_id)
      WHERE status IN ('auto', 'confirmed');

    CREATE TABLE IF NOT EXISTS link_constraint (
      identity_a TEXT NOT NULL REFERENCES identity(id),
      identity_b TEXT NOT NULL REFERENCES identity(id),
      type TEXT NOT NULL,               -- must | cannot
      source TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (identity_a, identity_b, type)
    );

    CREATE TABLE IF NOT EXISTS organization (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domains_json TEXT NOT NULL DEFAULT '[]',
      aliases_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS affiliation (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL REFERENCES person(id),
      organization_id TEXT NOT NULL REFERENCES organization(id),
      title TEXT,
      department TEXT,
      valid_from TEXT,
      valid_to TEXT,
      is_primary INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'system'
    );

    CREATE TABLE IF NOT EXISTS identity_event (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,         -- merge | split | confirm | reject | kind_change
      actor TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    -- 3. Sources, evidence & domain entities (person -> event -> opportunity -> work_item -> decision)
    CREATE TABLE IF NOT EXISTS project (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      organization_id TEXT REFERENCES organization(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_version (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES connection(id),
      channel TEXT NOT NULL,
      native_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      content_hash TEXT NOT NULL,
      file_path TEXT NOT NULL,
      sender_identity_id TEXT REFERENCES identity(id),
      project_id TEXT REFERENCES project(id),
      occurred_at TEXT NOT NULL,
      allowed_scope TEXT NOT NULL DEFAULT 'default',
      retracted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (connection_id, native_id, version)
    );

    CREATE TABLE IF NOT EXISTS source_mail_clue (
      source_version_id TEXT PRIMARY KEY REFERENCES source_version(id) ON DELETE CASCADE,
      connection_id TEXT NOT NULL REFERENCES connection(id),
      folder TEXT NOT NULL,
      uid_validity TEXT NOT NULL,
      uid INTEGER NOT NULL,
      message_id TEXT,
      in_reply_to TEXT,
      references_json TEXT NOT NULL DEFAULT '[]',
      from_address TEXT,
      sender_address TEXT,
      is_delegated INTEGER NOT NULL DEFAULT 0,
      has_unparsed_attachments INTEGER NOT NULL DEFAULT 0,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mail_clue_msgid
      ON source_mail_clue(connection_id, message_id);

    CREATE INDEX IF NOT EXISTS idx_mail_clue_uid
      ON source_mail_clue(connection_id, folder, uid_validity, uid);

    CREATE TABLE IF NOT EXISTS event (
      id TEXT PRIMARY KEY,
      person_id TEXT REFERENCES person(id),
      project_id TEXT REFERENCES project(id),
      title TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      source_version_id TEXT REFERENCES source_version(id)
    );

    CREATE TABLE IF NOT EXISTS opportunity (
      id TEXT PRIMARY KEY,
      person_id TEXT REFERENCES person(id),
      project_id TEXT REFERENCES project(id),
      summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', -- open | won | closed
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_item (
      id TEXT PRIMARY KEY,
      publish_key TEXT NOT NULL UNIQUE,
      person_id TEXT REFERENCES person(id),
      project_id TEXT REFERENCES project(id),
      opportunity_id TEXT REFERENCES opportunity(id),
      status TEXT NOT NULL,             -- published | pending_verification | stale | completed | muted
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      candidate_json TEXT NOT NULL,
      review_json TEXT,
      identity_link_version INTEGER NOT NULL DEFAULT 1,
      person_locked INTEGER NOT NULL DEFAULT 0,
      manual_priority TEXT,             -- boost | demote | NULL
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
      source_version_id TEXT NOT NULL REFERENCES source_version(id),
      quote TEXT NOT NULL,
      anchor_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS decision (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES work_item(id),
      action TEXT NOT NULL,             -- proceed | verify | defer | close | mute
      note TEXT NOT NULL DEFAULT '',
      decided_by TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    -- 4. Persistent lease-based job queue
    CREATE TABLE IF NOT EXISTS job_queue (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,               -- judge_case | resummarize_person | ingest_attachment
      dedupe_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending', -- pending | leased | completed | failed
      payload_json TEXT NOT NULL,
      result_json TEXT,
      last_error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      available_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_job_queue_claim
      ON job_queue(status, available_at, lease_expires_at);

    -- 5. Model preflight diagnostics log
    CREATE TABLE IF NOT EXISTS model_preflight_log (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      endpoint TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_model_preflight_created
      ON model_preflight_log(created_at DESC);

    -- 6. Persisted 3-stage judgment runs & deterministic replay provenance
    CREATE TABLE IF NOT EXISTS judgment_run (
      id TEXT PRIMARY KEY,
      work_item_id TEXT REFERENCES work_item(id) ON DELETE CASCADE,
      job_id TEXT REFERENCES job_queue(id),
      publish_key TEXT NOT NULL,
      pipeline TEXT NOT NULL,
      final_status TEXT NOT NULL,
      evidence_versions_json TEXT NOT NULL DEFAULT '[]',
      allowed_source_ids_json TEXT NOT NULL DEFAULT '[]',
      candidate_json TEXT,
      review_json TEXT,
      traces_json TEXT NOT NULL DEFAULT '[]',
      totals_json TEXT NOT NULL DEFAULT '{}',
      model_provider TEXT NOT NULL DEFAULT 'unknown',
      model_name TEXT NOT NULL DEFAULT 'unknown',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_judgment_run_work_item
      ON judgment_run(work_item_id, created_at DESC);

    -- 7. Instance pairing codes, revocable device sessions & UI draft persistence
    CREATE TABLE IF NOT EXISTS pairing_code (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'admin',
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pairing_code_expires
      ON pairing_code(expires_at);

    CREATE TABLE IF NOT EXISTS device_session (
      id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'macos',
      token_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active', -- active | revoked
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_device_session_status
      ON device_session(status);

    CREATE TABLE IF NOT EXISTS work_item_draft (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
      source_versions_key TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT 'user',
      updated_at TEXT NOT NULL,
      UNIQUE (work_item_id)
    );

    CREATE TABLE IF NOT EXISTS work_item_draft_meta (
      work_item_id TEXT PRIMARY KEY REFERENCES work_item(id) ON DELETE CASCADE,
      used_source_ids_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL DEFAULT 'user',
      updated_at TEXT NOT NULL
    );

    -- 8. Personal notification deliveries (idempotency & unknown result tracking)
    CREATE TABLE IF NOT EXISTS notification_delivery (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      platform_uuid TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'feishu',
      recipient_open_id TEXT NOT NULL,
      work_item_id TEXT REFERENCES work_item(id) ON DELETE SET NULL,
      rule_key TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'pending', -- pending | delivered | failed | unknown
      title TEXT NOT NULL,
      body_preview TEXT NOT NULL DEFAULT '',
      instance_url TEXT NOT NULL DEFAULT '',
      platform_message_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_delivery_status
      ON notification_delivery(status, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_notification_delivery_work_item
      ON notification_delivery(work_item_id, created_at DESC);
  `);

  ensureCoreSchema(db);

  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(SCHEMA_VERSION));
}
