import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEncryptedBackup } from './backup.mjs';
import {
  CONTACT_MGMT_COLUMNS,
  CONTACT_MGMT_TABLES,
  ensureContactManagementSchema,
  ensureCoreSchema,
  ensureProjectCurationSchema,
  initSchema,
  PROJECT_CURATION_COLUMNS,
  PROJECT_CURATION_TABLES,
  SCHEMA_VERSION,
} from './schema.mjs';
import { ensureBriefIndexes } from './brief-query.mjs';
import {
  CORE_QUERY_INDEX_NAMES,
  ensureExtendedQueryIndexes,
  ensureQueryIndexes,
  EXTENDED_QUERY_INDEX_NAMES,
} from './query-indexes.mjs';

function quoteShellArg(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatRollbackCommand({ backupPath, dbPath, vaultDir, keyFilePath, recoveryKeyFile } = {}) {
  const args = [
    'node', 'src/cli.mjs', 'restore',
    '--in', backupPath || '<backupPath>',
    '--target-db', dbPath || '<dbPath>',
    '--target-vault', vaultDir || '<vaultDir>',
  ];
  if (keyFilePath) {
    args.push('--target-key-file', keyFilePath);
  }
  args.push('--recovery-key-file', recoveryKeyFile || '<recoveryKeyFile>');
  const argv = args.map(String);
  return { args: argv, command: argv.map(quoteShellArg).join(' ') };
}

const RESTORE_ROLLBACK = `停止 API 和 Worker，填入实际路径并执行 ${formatRollbackCommand().command}，再启动旧版程序。`;

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function readSchemaVersion(db) {
  const schemaRow = hasTable(db, 'schema_meta')
    ? db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()
    : null;
  const schemaVersion = schemaRow ? Number(schemaRow.value) : null;
  if (schemaRow && (!/^\d+$/.test(schemaRow.value) || !Number.isSafeInteger(schemaVersion) || schemaVersion > SCHEMA_VERSION)) {
    throw new Error(`当前发布版本无法识别 SQLite schema_version=${schemaRow.value}`);
  }
  return schemaVersion;
}

export function assertSupportedSchemaVersion(db) {
  readSchemaVersion(db);
}

function createDraftMetadata(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_item_draft_meta (
      work_item_id TEXT PRIMARY KEY REFERENCES work_item(id) ON DELETE CASCADE,
      used_source_ids_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL DEFAULT 'user',
      updated_at TEXT NOT NULL
    );
  `);
}

function createModuleSchemas(db) {
  ensureCoreSchema(db);
}

function hasIndex(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name));
}

function createBriefIndexes(db) {
  ensureBriefIndexes(db);
  db.prepare("UPDATE schema_meta SET value = '4' WHERE key = 'schema_version'").run();
}

function createQueryIndexes(db) {
  ensureQueryIndexes(db);
  db.prepare("UPDATE schema_meta SET value = '5' WHERE key = 'schema_version'").run();
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function createExtendedQueryIndexes(db) {
  ensureExtendedQueryIndexes(db);
  db.prepare("UPDATE schema_meta SET value = '6' WHERE key = 'schema_version'").run();
}

function createContactManagementSchema(db) {
  ensureContactManagementSchema(db);
  db.prepare("UPDATE schema_meta SET value = '7' WHERE key = 'schema_version'").run();
}

function createProjectCurationSchema(db) {
  ensureProjectCurationSchema(db);
  db.prepare("UPDATE schema_meta SET value = '8' WHERE key = 'schema_version'").run();
}

// Keep historical migration names stable: existing installations use them to
// verify that a backup was created by a compatible release.
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'baseline-schema-v3',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: initSchema,
  }),
  Object.freeze({
    version: 2,
    name: 'draft-metadata',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: createDraftMetadata,
    present: (db) => hasTable(db, 'work_item_draft_meta'),
  }),
  Object.freeze({
    version: 3,
    name: 'monitoring-and-scheduler',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: createModuleSchemas,
    present: (db) => [
      'notification_rule',
      'notification_pending_digest',
      'daily_brief_run',
    ].every((table) => hasTable(db, table)),
  }),
  Object.freeze({
    version: 4,
    name: 'brief-query-indexes',
    irreversible: false,
    rollback: '可删除本迁移新增的四个索引；升级前加密备份仍可用于完整恢复。',
    up: createBriefIndexes,
    present: (db) => [
      'idx_work_item_brief_order',
      'idx_work_item_brief_status',
      'idx_evidence_work_item_source',
      'idx_event_source_version_occurred',
    ].every((index) => hasIndex(db, index)),
  }),
  Object.freeze({
    version: 5,
    name: 'core-query-indexes',
    irreversible: false,
    rollback: '可删除本迁移新增的五个索引；升级前加密备份仍可用于完整恢复。',
    up: createQueryIndexes,
    present: (db) => CORE_QUERY_INDEX_NAMES.every((index) => hasIndex(db, index)),
  }),
  Object.freeze({
    version: 6,
    name: 'extended-query-indexes',
    irreversible: false,
    rollback: '可删除本迁移新增的扩展查询索引；升级前加密备份仍可用于完整恢复。',
    up: createExtendedQueryIndexes,
    present: (db) => EXTENDED_QUERY_INDEX_NAMES.every((index) => hasIndex(db, index)),
  }),
  Object.freeze({
    version: 7,
    name: 'contact-tiers-relations-curation',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: createContactManagementSchema,
    present: (db) => (
      CONTACT_MGMT_TABLES.every((table) => hasTable(db, table)) &&
      CONTACT_MGMT_COLUMNS.every(([table, column]) => hasColumn(db, table, column))
    ),
  }),
  Object.freeze({
    version: 8,
    name: 'project-curation-and-locks',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: createProjectCurationSchema,
    present: (db) => (
      PROJECT_CURATION_TABLES.every((table) => hasTable(db, table)) &&
      PROJECT_CURATION_COLUMNS.every(([table, column]) => hasColumn(db, table, column))
    ),
  }),
]);

export function getMigrationStatus(db) {
  const schemaVersion = readSchemaVersion(db);

  const applied = hasTable(db, 'migration_history')
    ? db.prepare(`
      SELECT version, name, irreversible, applied_at AS appliedAt, backup_path AS backupPath
      FROM migration_history ORDER BY version
    `).all().map(row => ({ ...row, irreversible: Boolean(row.irreversible) }))
    : [];
  for (const [index, record] of applied.entries()) {
    const migration = MIGRATIONS[index];
    if (migration?.version !== record.version || migration.name !== record.name) {
      throw new Error(`当前发布版本无法识别迁移记录 v${record.version} ${record.name}`);
    }
  }

  return {
    schemaVersion,
    currentVersion: applied.at(-1)?.version ?? 0,
    targetVersion: MIGRATIONS.at(-1).version,
    applied,
    pending: MIGRATIONS.slice(applied.length)
      .filter((migration) => !migration.present?.(db))
      .map(({ up, present, ...migration }) => migration),
    adoptions: MIGRATIONS.slice(applied.length)
      .filter((migration) => migration.present?.(db))
      .map(({ up, present, ...migration }) => migration),
  };
}

async function previewMigrationStatus(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN DEFERRED');
    try {
      return getMigrationStatus(db);
    } finally {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback cleanup
      }
    }
  } finally {
    db.close();
  }
}

/** Run with the API, worker, and any other writers stopped so the Vault is quiescent. */
export async function runMigrations({
  dbPath,
  vaultDir,
  keyFilePath,
  backupDir,
  recoveryKey,
  recoveryKeyFile,
  dryRun = false,
  backupWhenCurrent = false,
}) {
  if (!dbPath || dbPath === ':memory:' || !statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`需要已存在的 SQLite 数据库文件: ${dbPath || '(未指定)'}`);
  }
  const outputDir = resolve(backupDir || join(dirname(dbPath), 'backups'));
  if (vaultDir) {
    const fromVault = relative(resolve(vaultDir), outputDir);
    if (!isAbsolute(fromVault) && fromVault !== '..' && !fromVault.startsWith(`..${sep}`)) {
      throw new Error('升级备份目录必须在 Vault 之外');
    }
  }

  const result = {
    ok: true,
    dryRun,
    backupDir: outputDir,
    backupPath: null,
    rollbackCommand: null,
    rollbackArgs: null,
    appliedMigrations: [],
  };
  if (dryRun) return { ...result, status: await previewMigrationStatus(dbPath) };

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    // Reserve the writer lock before inspecting status and keep it through the
    // snapshot and commit. VACUUM INTO uses a separate reader connection.
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = getMigrationStatus(db);
      if (before.pending.length || backupWhenCurrent) {
        if (!recoveryKey?.length || (typeof recoveryKey === 'string' && !recoveryKey.trim())) {
          throw new Error('缺少用于升级前备份的恢复密钥');
        }
        await mkdir(outputDir, { recursive: true, mode: 0o700 });
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const outputPath = join(outputDir, `briefdesk-pre-upgrade-${timestamp}-${randomUUID()}.bdbak`);
        const backup = await createEncryptedBackup({ dbPath, vaultDir, keyFilePath, recoveryKey, outputPath });
        result.backupPath = backup.outputPath;
        const rollback = formatRollbackCommand({
          backupPath: backup.outputPath,
          dbPath,
          vaultDir,
          keyFilePath,
          recoveryKeyFile,
        });
        result.rollbackCommand = rollback.command;
        result.rollbackArgs = rollback.args;
      }

      if (before.pending.length || before.adoptions.length) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS migration_history (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            irreversible INTEGER NOT NULL CHECK (irreversible IN (0, 1)),
            applied_at TEXT NOT NULL,
            backup_path TEXT NOT NULL
          );
        `);
        const record = db.prepare(`
          INSERT INTO migration_history (version, name, irreversible, applied_at, backup_path)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const migration of MIGRATIONS.slice(before.applied.length)) {
          if (!migration.present?.(db)) migration.up(db);
          record.run(migration.version, migration.name, Number(migration.irreversible),
            new Date().toISOString(),
            before.adoptions.some(({ version }) => version === migration.version)
              ? 'pre-existing-schema'
              : result.backupPath);
        }
        if (hasTable(db, 'schema_meta')) {
          const targetVersion = String(MIGRATIONS.at(-1).version);
          db.prepare(
            `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          ).run(targetVersion);
        }
      }

      const status = getMigrationStatus(db);
      db.exec('COMMIT');
      return { ...result, status, appliedMigrations: status.applied.slice(before.applied.length) };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite may have rolled back automatically.
      }
      if (result.backupPath) {
        throw new Error(
          `迁移失败: ${error.message}\n升级前快照: ${result.backupPath}\n回滚命令: ${result.rollbackCommand}\n${RESTORE_ROLLBACK}`,
          { cause: error },
        );
      }
      throw error;
    }
  } finally {
    db.close();
  }
}
