import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEncryptedBackup } from './backup.mjs';
import { initSchema, SCHEMA_VERSION } from './schema.mjs';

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

// Keep migration numbering independent of schema_meta, which server startup maintains.
// Add new migrations in order and leave applied migration entries unchanged.
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'baseline-schema-v3',
    irreversible: true,
    rollback: RESTORE_ROLLBACK,
    up: initSchema,
  }),
]);

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

export function getMigrationStatus(db) {
  const schemaRow = hasTable(db, 'schema_meta')
    ? db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()
    : null;
  const schemaVersion = schemaRow ? Number(schemaRow.value) : null;
  if (schemaRow && (!/^\d+$/.test(schemaRow.value) || !Number.isSafeInteger(schemaVersion) || schemaVersion > SCHEMA_VERSION)) {
    throw new Error(`当前发布版本无法迁移 SQLite schema_version=${schemaRow.value}`);
  }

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
    pending: MIGRATIONS.slice(applied.length).map(({ up, ...migration }) => migration),
  };
}

async function previewMigrationStatus(dbPath) {
  const tempDir = await mkdtemp(join(tmpdir(), 'briefdesk-migration-preview-'));
  try {
    const snapshotPath = join(tempDir, 'snapshot.sqlite');
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      source.exec('PRAGMA busy_timeout = 5000');
      source.prepare('VACUUM INTO ?').run(snapshotPath);
    } finally {
      source.close();
    }
    const db = new DatabaseSync(snapshotPath, { readOnly: true });
    try {
      return getMigrationStatus(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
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

      if (before.pending.length) {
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
          migration.up(db);
          record.run(migration.version, migration.name, Number(migration.irreversible),
            new Date().toISOString(), result.backupPath);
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
