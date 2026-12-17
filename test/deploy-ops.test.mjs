import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { restoreEncryptedBackup } from '../src/db/backup.mjs';
import { getMigrationStatus, MIGRATIONS, runMigrations } from '../src/db/migrations.mjs';
import { createStore } from '../src/db/store.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-deploy-ops-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedInstance(dir) {
  const dataDir = join(dir, 'data');
  const dbPath = join(dataDir, 'briefdesk.sqlite');
  const vaultDir = join(dataDir, 'vault');
  const keyFilePath = join(dir, 'keys', 'master.key');
  const backupDir = join(dir, 'backups');

  const store = createStore({ dbPath, vaultDir, keyFilePath });
  try {
    store.upsertConnectionConfig({
      id: 'conn_upgrade_test',
      channel: 'email',
      displayName: '迁移测试邮箱',
      scope: { folders: ['INBOX'] },
      credential: {
        kind: 'imap',
        imap: { host: 'imap.example.com', port: 993, auth: { user: 'ops@example.com', pass: 'secret-pass' } },
      },
    });
    await store.ingestSources({
      connection: { id: 'conn_upgrade_test', channel: 'email', displayName: '迁移测试邮箱' },
      project: { id: 'proj_ops', name: 'Ops Rollout' },
      sources: [
        {
          id: 'sv_ops_1',
          nativeId: 'mail-ops-1',
          channel: 'email',
          occurredAt: '2026-12-10T09:00:00+08:00',
          sender: { channel: 'email', nativeId: 'ops@example.com', displayName: 'Ops Lead' },
          text: '请在升级前自动完成加密快照，并验证回滚路径。',
        },
      ],
    });
  } finally {
    store.close();
  }

  return { dataDir, dbPath, vaultDir, keyFilePath, backupDir };
}

test('macOS dual LaunchDaemon plists pass XML/plutil validation and match shared data & key paths', async () => {
  const daemonPlistPath = join(REPO_ROOT, 'deploy', 'macos', 'com.briefdesk.daemon.plist');
  const workerPlistPath = join(REPO_ROOT, 'deploy', 'macos', 'com.briefdesk.worker.plist');

  assert.equal(existsSync(daemonPlistPath), true);
  assert.equal(existsSync(workerPlistPath), true);

  const daemonXml = await readFile(daemonPlistPath, 'utf8');
  const workerXml = await readFile(workerPlistPath, 'utf8');
  assert.match(daemonXml, /<plist version="1\.0">/);
  assert.match(workerXml, /<plist version="1\.0">/);

  if (process.platform === 'darwin') {
    for (const plistPath of [daemonPlistPath, workerPlistPath]) {
      const lint = await execFileAsync('plutil', ['-lint', plistPath]);
      assert.match(lint.stdout, /OK/);
    }

    const daemonJson = JSON.parse(
      (await execFileAsync('plutil', ['-convert', 'json', '-o', '-', daemonPlistPath])).stdout,
    );
    const workerJson = JSON.parse(
      (await execFileAsync('plutil', ['-convert', 'json', '-o', '-', workerPlistPath])).stdout,
    );

    assert.equal(daemonJson.Label, 'com.briefdesk.daemon');
    assert.equal(workerJson.Label, 'com.briefdesk.worker');

    for (const plist of [daemonJson, workerJson]) {
      assert.equal(plist.UserName, '_briefdesk');
      assert.equal(plist.GroupName, '_briefdesk');
      assert.equal(plist.RunAtLoad, true);
      assert.equal(plist.KeepAlive.SuccessfulExit, false);
      assert.equal(plist.ThrottleInterval, 10);
      assert.equal(plist.WorkingDirectory, '/opt/briefdesk/app');
    }

    assert.deepEqual(daemonJson.ProgramArguments, [
      '/opt/briefdesk/node/bin/node',
      '/opt/briefdesk/app/src/server/start.mjs',
    ]);
    assert.deepEqual(workerJson.ProgramArguments, [
      '/opt/briefdesk/node/bin/node',
      '/opt/briefdesk/app/src/server/worker-start.mjs',
    ]);

    for (const sharedEnv of [
      'BRIEFDESK_DATA_DIR',
      'BRIEFDESK_DB_PATH',
      'BRIEFDESK_VAULT_DIR',
      'BRIEFDESK_KEY_FILE',
    ]) {
      assert.ok(daemonJson.EnvironmentVariables[sharedEnv]);
      assert.equal(
        workerJson.EnvironmentVariables[sharedEnv],
        daemonJson.EnvironmentVariables[sharedEnv],
        `worker plist env ${sharedEnv} must match daemon plist`,
      );
    }

    assert.equal(workerJson.StandardOutPath, '/var/log/briefdesk/worker.stdout.log');
    assert.equal(workerJson.StandardErrorPath, '/var/log/briefdesk/worker.stderr.log');
  } else {
    assert.match(workerXml, /<string>com\.briefdesk\.worker<\/string>/);
    assert.match(workerXml, /worker-start\.mjs/);
    assert.match(workerXml, /<string>_briefdesk<\/string>/);
    assert.match(workerXml, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(workerXml, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  }
});

test('Linux Docker Compose, TLS overlay, Caddyfile, Dockerfile and deploy README structure', async () => {
  const dockerfile = await readFile(join(REPO_ROOT, 'deploy', 'docker', 'Dockerfile'), 'utf8');
  const baseCompose = await readFile(join(REPO_ROOT, 'deploy', 'docker', 'docker-compose.yml'), 'utf8');
  const tlsCompose = await readFile(join(REPO_ROOT, 'deploy', 'docker', 'docker-compose.tls.yml'), 'utf8');
  const caddyfile = await readFile(join(REPO_ROOT, 'deploy', 'docker', 'Caddyfile'), 'utf8');
  const deployReadme = await readFile(join(REPO_ROOT, 'docs', 'guides', 'deployment.md'), 'utf8');

  // Dockerfile pins Node >=24.15.0 WAL fix & non-root briefdesk user
  assert.match(dockerfile, /24\.15\.0/);
  assert.match(dockerfile, /USER briefdesk/);
  assert.match(dockerfile, /HEALTHCHECK/);

  // Compose YAML sanity: no tab indentation & expected services/bindings/volumes
  for (const [name, content] of [
    ['docker-compose.yml', baseCompose],
    ['docker-compose.tls.yml', tlsCompose],
  ]) {
    assert.equal(content.includes('\t'), false, `${name} must not contain tabs`);
    assert.match(content, /^services:/m);
    assert.match(content, /^volumes:/m);
  }

  assert.match(baseCompose, /src\/server\/start\.mjs/);
  assert.match(baseCompose, /src\/server\/worker-start\.mjs/);
  assert.match(tlsCompose, /^\s{2}caddy:/m);
  assert.match(tlsCompose, /BRIEFDESK_TLS_BIND_ADDR:-127\.0\.0\.1/);
  assert.match(tlsCompose, /\.\/Caddyfile:\/etc\/caddy\/Caddyfile:ro/);
  assert.match(tlsCompose, /:\/etc\/caddy\/certs:ro/);
  assert.match(tlsCompose, /BRIEFDESK_INSTANCE_URL:\s*"https:\/\//);
  assert.match(tlsCompose, /^networks:/m);

  // Caddyfile balanced braces, TLS modes, security headers & reverse proxy target
  let depth = 0;
  for (const ch of caddyfile) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Caddyfile braces must never go negative');
  }
  assert.equal(depth, 0, 'Caddyfile braces must be balanced');
  assert.match(caddyfile, /admin off/);
  assert.match(caddyfile, /tls \{\$BRIEFDESK_TLS_MODE:internal\}/);
  assert.match(caddyfile, /\/etc\/caddy\/certs\/fullchain\.pem \/etc\/caddy\/certs\/privkey\.pem/);
  assert.match(caddyfile, /reverse_proxy api:3456/);
  assert.match(caddyfile, /health_uri \/api\/v1\/health/);
  assert.match(caddyfile, /Strict-Transport-Security/);
  assert.match(caddyfile, /X-Content-Type-Options "nosniff"/);
  assert.match(caddyfile, /X-Frame-Options "DENY"/);
  assert.match(caddyfile, /-Server/);

  // docs/guides/deployment.md covers Mac mini + Linux + runbook essentials
  assert.match(deployReadme, /FileVault/);
  assert.match(deployReadme, /SSH/);
  assert.match(deployReadme, /pmset/);
  assert.match(deployReadme, /24\.15\.0/);
  assert.match(deployReadme, /出站/);
  assert.match(deployReadme, /verify-backup/);
  assert.match(deployReadme, /restore/);
  assert.match(deployReadme, /uninstall/);
});

test('macOS deployment scripts are executable, pass bash -n, and succeed safely in --dry-run mode', async () => {
  const scripts = [
    join(REPO_ROOT, 'deploy', 'macos', 'install.sh'),
    join(REPO_ROOT, 'deploy', 'macos', 'upgrade.sh'),
    join(REPO_ROOT, 'deploy', 'macos', 'uninstall.sh'),
  ];

  for (const scriptPath of scripts) {
    const info = await stat(scriptPath);
    if (process.platform !== 'win32') {
      assert.notEqual(info.mode & 0o111, 0, `${scriptPath} must be executable`);
    }
    await execFileAsync('bash', ['-n', scriptPath]);
  }

  const installDry = await execFileAsync('bash', [scripts[0], '--dry-run']);
  assert.match(installDry.stdout, /_briefdesk/);
  assert.match(installDry.stdout, /0700/);
  assert.match(installDry.stdout, /0600/);
  assert.match(installDry.stdout, /com\.briefdesk\.daemon\.plist/);
  assert.match(installDry.stdout, /com\.briefdesk\.worker\.plist/);
  assert.match(installDry.stdout, /launchctl bootstrap system/);

  const upgradeDry = await execFileAsync('bash', [scripts[1], '--dry-run']);
  assert.match(upgradeDry.stdout, /launchctl bootout system\/com\.briefdesk\.worker/);
  assert.match(upgradeDry.stdout, /launchctl bootout system\/com\.briefdesk\.daemon/);
  assert.match(upgradeDry.stdout, /cli\.mjs upgrade/);
  assert.match(upgradeDry.stdout, /launchctl bootstrap system/);

  const uninstallSafeDry = await execFileAsync('bash', [scripts[2], '--dry-run']);
  assert.match(uninstallSafeDry.stdout, /com\.briefdesk\.worker/);
  assert.match(uninstallSafeDry.stdout, /com\.briefdesk\.daemon/);
  assert.match(uninstallSafeDry.stdout, /Preserved instance data/);

  const uninstallPurgeDry = await execFileAsync('bash', [scripts[2], '--dry-run', '--purge-data']);
  assert.match(uninstallPurgeDry.stdout, /--purge-data/);
  assert.match(uninstallPurgeDry.stdout, /encrypted backups preserved/);
});

test('migrations.mjs: dry-run, mandatory pre-upgrade encrypted backup, migration_history, idempotent rerun & rollback restore', async () => {
  await withTempDir(async (dir) => {
    const { dbPath, vaultDir, keyFilePath, backupDir } = await seedInstance(dir);
    const recoveryKey = 'Migration-Recovery-Key-2026!';

    assert.ok(Array.isArray(MIGRATIONS) && MIGRATIONS.length >= 1);
    assert.equal(MIGRATIONS[0].version, 1);
    assert.equal(MIGRATIONS[0].irreversible, true);
    assert.match(MIGRATIONS[0].rollback, /restore/);

    // 1. Dry-run inspects status without creating migration_history or backup files
    const preview = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      dryRun: true,
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.backupPath, null);
    assert.equal(preview.status.schemaVersion, 6);
    assert.equal(preview.status.currentVersion, 0);
    assert.equal(preview.status.targetVersion, MIGRATIONS.at(-1).version);
    assert.equal(preview.status.pending.length, 1);
    assert.equal(existsSync(backupDir), false);

    // 2. Rejects backupDir inside vaultDir
    await assert.rejects(
      () =>
        runMigrations({
          dbPath,
          vaultDir,
          keyFilePath,
          backupDir: join(vaultDir, 'nested-backups'),
          recoveryKey,
        }),
      /Vault 之外/,
    );

    // 3. Rejects missing recoveryKey when migrations are pending & leaves DB untouched
    await assert.rejects(
      () =>
        runMigrations({
          dbPath,
          vaultDir,
          keyFilePath,
          backupDir,
        }),
      /恢复密钥/,
    );
    const checkBefore = new DatabaseSync(dbPath);
    try {
      assert.equal(getMigrationStatus(checkBefore).currentVersion, 0);
    } finally {
      checkBefore.close();
    }

    // 4. First real migration run creates encrypted backup BEFORE applying migrations
    const applied = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      recoveryKey,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.dryRun, false);
    assert.ok(applied.backupPath && existsSync(applied.backupPath));
    assert.match(applied.rollbackCommand, /src\/cli\.mjs restore/);
    assert.equal(applied.appliedMigrations.length, MIGRATIONS.length);
    assert.equal(applied.appliedMigrations[0].version, 1);
    assert.equal(applied.appliedMigrations[0].backupPath, applied.backupPath);
    assert.equal(applied.status.currentVersion, MIGRATIONS.at(-1).version);
    assert.equal(applied.status.pending.length, 0);

    // Verify pre-upgrade encrypted backup is intact & decryptable
    const verifiedBackup = await restoreEncryptedBackup({
      backupPath: applied.backupPath,
      recoveryKey,
      verifyOnly: true,
    });
    assert.equal(verifiedBackup.ok, true);
    assert.equal(verifiedBackup.integrityCheck, 'ok');
    assert.equal(verifiedBackup.vaultFilesVerified, 1);
    assert.equal(verifiedBackup.hasMasterKey, true);

    // 5. Idempotent rerun applies nothing and does not create extra backup
    const rerun = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      recoveryKey,
    });
    assert.equal(rerun.ok, true);
    assert.equal(rerun.backupPath, null);
    assert.equal(rerun.appliedMigrations.length, 0);
    assert.equal(rerun.status.currentVersion, MIGRATIONS.at(-1).version);
    const backupFiles = await readdir(backupDir);
    assert.equal(backupFiles.length, 1);

    // 6. Rollback from pre-upgrade backup restores exact pre-migration DB (currentVersion === 0)
    const rollbackDb = join(dir, 'rollback', 'briefdesk.sqlite');
    const rollbackVault = join(dir, 'rollback', 'vault');
    const rollbackKey = join(dir, 'rollback', 'master.key');
    const restored = await restoreEncryptedBackup({
      backupPath: applied.backupPath,
      targetDbPath: rollbackDb,
      targetVaultDir: rollbackVault,
      targetKeyFilePath: rollbackKey,
      recoveryKey,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, true);

    const rolledBackDb = new DatabaseSync(rollbackDb);
    try {
      const rolledStatus = getMigrationStatus(rolledBackDb);
      assert.equal(rolledStatus.currentVersion, 0);
      assert.equal(rolledStatus.schemaVersion, 6);
      assert.equal(
        rolledBackDb.prepare('SELECT COUNT(*) AS c FROM connection').get().c,
        1,
      );
    } finally {
      rolledBackDb.close();
    }
  });
});

test('startup recognizes existing module schemas and rejects databases from a newer release', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'existing.sqlite');
    const store = createStore({ dbPath, vaultDir: join(dir, 'vault') });
    const before = getMigrationStatus(store.db);
    assert.equal(before.pending.length, 1);
    assert.deepEqual(before.adoptions.map(({ version }) => version), [2, 3, 4, 5, 6]);
    store.close();

    const adopted = await runMigrations({
      dbPath,
      backupDir: join(dir, 'backups'),
      recoveryKey: 'Existing-Database-Recovery-Key-2026!',
    });
    assert.equal(adopted.appliedMigrations.length, MIGRATIONS.length);
    assert.equal(adopted.status.pending.length, 0);
    assert.equal(adopted.appliedMigrations.at(-1).backupPath, 'pre-existing-schema');

    const futureDb = new DatabaseSync(dbPath);
    try {
      futureDb.prepare("UPDATE schema_meta SET value = '999' WHERE key = 'schema_version'").run();
    } finally {
      futureDb.close();
    }
    assert.throws(
      () => createStore({ dbPath, vaultDir: join(dir, 'vault') }),
      /schema_version=999/,
    );
  });
});

test('existing v3 installations adopt brief and core query indexes through recorded migrations', async () => {
  await withTempDir(async (dir) => {
    const { dbPath, vaultDir, keyFilePath, backupDir } = await seedInstance(dir);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        DROP INDEX idx_work_item_brief_order;
        DROP INDEX idx_work_item_brief_status;
        DROP INDEX idx_evidence_work_item_source;
        DROP INDEX idx_event_source_version_occurred;
        DROP INDEX idx_identity_link_person_status;
        DROP INDEX idx_source_version_sender_active;
        DROP INDEX idx_source_version_project_active;
        DROP INDEX idx_work_item_person_updated;
        DROP INDEX idx_work_item_project;
        CREATE TABLE migration_history (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          irreversible INTEGER NOT NULL CHECK (irreversible IN (0, 1)),
          applied_at TEXT NOT NULL,
          backup_path TEXT NOT NULL
        );
        INSERT INTO migration_history (version, name, irreversible, applied_at, backup_path)
        VALUES
          (1, 'baseline-schema-v3', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (2, 'draft-metadata', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (3, 'monitoring-and-scheduler', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema');
        UPDATE schema_meta SET value = '3' WHERE key = 'schema_version';
      `);
      const before = getMigrationStatus(db);
      assert.equal(before.currentVersion, 3);
      assert.deepEqual(before.pending.map(({ version }) => version), [4, 5]);
      assert.deepEqual(before.adoptions.map(({ version }) => version), [6]);
    } finally {
      db.close();
    }

    const migrated = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      recoveryKey: 'Brief-Index-Migration-Recovery-Key-2026!',
    });
    assert.equal(migrated.status.currentVersion, 6);
    assert.equal(migrated.status.schemaVersion, 6);
    assert.deepEqual(migrated.appliedMigrations.map(({ version }) => version), [4, 5, 6]);
    assert.ok(migrated.backupPath && existsSync(migrated.backupPath));
    const store = createStore({ dbPath, vaultDir, keyFilePath });
    try {
      const indexes = store.db.prepare(
        `SELECT name FROM sqlite_schema
         WHERE type = 'index' AND name IN (
           'idx_work_item_brief_order', 'idx_work_item_brief_status',
           'idx_evidence_work_item_source', 'idx_event_source_version_occurred',
           'idx_identity_link_person_status', 'idx_source_version_sender_active',
           'idx_source_version_project_active', 'idx_work_item_person_updated',
           'idx_work_item_project'
         )`,
      ).all();
      assert.equal(indexes.length, 9);
    } finally {
      store.close();
    }
  });
});

test('existing v4 installations adopt core query indexes through the recorded v5 migration', async () => {
  await withTempDir(async (dir) => {
    const { dbPath, vaultDir, keyFilePath, backupDir } = await seedInstance(dir);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        DROP INDEX idx_identity_link_person_status;
        DROP INDEX idx_source_version_sender_active;
        DROP INDEX idx_source_version_project_active;
        DROP INDEX idx_work_item_person_updated;
        DROP INDEX idx_work_item_project;
        CREATE TABLE migration_history (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          irreversible INTEGER NOT NULL CHECK (irreversible IN (0, 1)),
          applied_at TEXT NOT NULL,
          backup_path TEXT NOT NULL
        );
        INSERT INTO migration_history (version, name, irreversible, applied_at, backup_path)
        VALUES
          (1, 'baseline-schema-v3', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (2, 'draft-metadata', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (3, 'monitoring-and-scheduler', 1, '2026-12-14T00:00:00.000Z', 'pre-existing-schema'),
          (4, 'brief-query-indexes', 0, '2026-12-14T00:00:00.000Z', 'pre-existing-schema');
        UPDATE schema_meta SET value = '4' WHERE key = 'schema_version';
      `);
      const before = getMigrationStatus(db);
      assert.equal(before.currentVersion, 4);
      assert.equal(before.schemaVersion, 4);
      assert.deepEqual(before.pending.map(({ version }) => version), [5]);
      assert.deepEqual(before.adoptions.map(({ version }) => version), [6]);
    } finally {
      db.close();
    }

    const migrated = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      recoveryKey: 'Core-Query-Index-Migration-Recovery-Key-2026!',
    });
    assert.equal(migrated.status.currentVersion, 6);
    assert.equal(migrated.status.schemaVersion, 6);
    assert.deepEqual(migrated.appliedMigrations.map(({ version }) => version), [5, 6]);
    assert.ok(migrated.backupPath && existsSync(migrated.backupPath));

    const store = createStore({ dbPath, vaultDir, keyFilePath });
    try {
      const indexes = store.db.prepare(
        `SELECT name FROM sqlite_schema
         WHERE type = 'index' AND name IN (
           'idx_identity_link_person_status', 'idx_source_version_sender_active',
           'idx_source_version_project_active', 'idx_work_item_person_updated',
           'idx_work_item_project'
         )`,
      ).all();
      assert.equal(indexes.length, 5);
    } finally {
      store.close();
    }
  });
});

test('cli.mjs upgrade & uninstall subcommands: dry-run, backup-then-migrate, safe default & --confirm --purge-data keeping backups', async () => {
  await withTempDir(async (dir) => {
    const { dataDir, dbPath, vaultDir, keyFilePath, backupDir } = await seedInstance(dir);
    const recoveryKeyFile = join(dir, 'recovery.key');
    await writeFile(recoveryKeyFile, 'CLI-Upgrade-Recovery-Key-2026!\n', { mode: 0o600 });

    const commonArgs = [
      '--data-dir',
      dataDir,
      '--db',
      dbPath,
      '--vault',
      vaultDir,
      '--key-file',
      keyFilePath,
      '--backup-dir',
      backupDir,
      '--json',
    ];

    // 1. CLI upgrade --dry-run
    const dryRes = await execFileAsync(process.execPath, [CLI_PATH, 'upgrade', '--dry-run', ...commonArgs]);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.status.currentVersion, 0);
    assert.equal(dryJson.status.pending.length, 1);
    assert.equal(existsSync(backupDir), false);

    // 2. CLI upgrade with --recovery-key-file runs pre-upgrade backup then migrates
    const upRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'upgrade',
      '--recovery-key-file',
      recoveryKeyFile,
      ...commonArgs,
    ]);
    const upJson = JSON.parse(upRes.stdout);
    assert.equal(upJson.ok, true);
    assert.equal(upJson.dryRun, false);
    assert.ok(upJson.backupPath && existsSync(upJson.backupPath));
    assert.match(upJson.rollbackCommand, /src\/cli\.mjs restore/);
    assert.equal(upJson.appliedMigrations.length, MIGRATIONS.length);
    assert.equal(upJson.status.currentVersion, MIGRATIONS.at(-1).version);

    // Verify backup via CLI verify-backup
    const verifyRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'verify-backup',
      '--in',
      upJson.backupPath,
      '--recovery-key-file',
      recoveryKeyFile,
      '--json',
    ]);
    const verifyJson = JSON.parse(verifyRes.stdout);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.integrityCheck, 'ok');

    // 3. CLI uninstall --dry-run lists services & preserves data/backups
    const unDryRes = await execFileAsync(process.execPath, [CLI_PATH, 'uninstall', '--dry-run', ...commonArgs]);
    const unDryJson = JSON.parse(unDryRes.stdout);
    assert.equal(unDryJson.ok, true);
    assert.equal(unDryJson.dryRun, true);
    assert.deepEqual(unDryJson.servicesToStop.macos, ['com.briefdesk.worker', 'com.briefdesk.daemon']);
    assert.deepEqual(unDryJson.servicesToStop.compose, ['caddy', 'worker', 'api']);
    assert.deepEqual(unDryJson.pathsToClean, []);
    assert.deepEqual(unDryJson.pathsDeleted, []);
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(vaultDir), true);
    assert.equal(existsSync(keyFilePath), true);

    // 4. CLI uninstall --purge-data WITHOUT --confirm deletes nothing
    const unNoConfirmRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'uninstall',
      '--purge-data',
      ...commonArgs,
    ]);
    const unNoConfirmJson = JSON.parse(unNoConfirmRes.stdout);
    assert.equal(unNoConfirmJson.ok, true);
    assert.equal(unNoConfirmJson.purgeData, true);
    assert.equal(unNoConfirmJson.confirmed, false);
    assert.ok(unNoConfirmJson.pathsToClean.includes(dbPath));
    assert.ok(unNoConfirmJson.pathsToKeep.includes(backupDir));
    assert.deepEqual(unNoConfirmJson.pathsDeleted, []);
    assert.equal(existsSync(dbPath), true);

    // 5. CLI uninstall --confirm --purge-data --dry-run deletes nothing
    const unDryPurgeRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'uninstall',
      '--confirm',
      '--purge-data',
      '--dry-run',
      ...commonArgs,
    ]);
    const unDryPurgeJson = JSON.parse(unDryPurgeRes.stdout);
    assert.deepEqual(unDryPurgeJson.pathsDeleted, []);
    assert.equal(existsSync(dbPath), true);

    // 6. CLI uninstall --confirm --purge-data deletes DB, Vault, master.key while keeping backups intact
    const unPurgeRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'uninstall',
      '--confirm',
      '--purge-data',
      ...commonArgs,
    ]);
    const unPurgeJson = JSON.parse(unPurgeRes.stdout);
    assert.equal(unPurgeJson.ok, true);
    assert.equal(unPurgeJson.confirmed, true);
    assert.equal(unPurgeJson.purgeData, true);
    assert.ok(unPurgeJson.pathsDeleted.includes(dbPath));
    assert.ok(unPurgeJson.pathsDeleted.includes(vaultDir));
    assert.ok(unPurgeJson.pathsDeleted.includes(keyFilePath));
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(vaultDir), false);
    assert.equal(existsSync(keyFilePath), false);
    assert.equal(existsSync(backupDir), true);
    assert.equal(existsSync(upJson.backupPath), true);
  });
});
