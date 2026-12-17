#!/usr/bin/env node
/**
 * BriefDesk operations & maintenance CLI:
 *   - preflight      Run model preflight (& optional connection probes)
 *   - sync           Sync configured channel connections (& optional job drain)
 *   - backup         Create AES-256-GCM encrypted consistent SQLite + vault snapshot
 *   - verify-backup  Verify backup key, GCM tag, SHA-256 checksums & SQLite integrity
 *   - restore        Verify & atomically restore encrypted backup to target paths
 *   - upgrade        Back up an offline instance and run pending migrations
 *   - uninstall      Show cleanup paths and optionally remove local instance data
 *   - pair           Generate one-time instance pairing code or list/revoke sessions
 */

import { realpathSync } from 'node:fs';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCollectorRunner } from './collectors/runner.mjs';
import { createEncryptedBackup, restoreEncryptedBackup } from './db/backup.mjs';
import { runMigrations } from './db/migrations.mjs';
import { createStore } from './db/store.mjs';
import { createProvider } from './model/provider.mjs';
import { runConnectionProbe, runModelPreflight } from './server/preflight.mjs';
import { processNextJob } from './server/worker.mjs';

const USAGE = `BriefDesk CLI

用法:
  briefdesk <command> [options]

子命令:
  preflight       运行模型结构化预检（可选 --connections 顺带探测所有连接凭证）
  sync            同步指定连接或全部已配置连接（可选 --process-jobs 消费队列任务）
  backup          生成加密一致性快照备份（SQLite WAL VACUUM INTO + Vault + 清单）
  verify-backup   干跑校验加密备份包完整性、SQLite integrity_check 与 Vault SHA-256
  restore         校验并原子恢复加密备份包到目标数据库与文件库目录
  upgrade         停写后创建升级前加密快照并运行待执行迁移
  uninstall       列出需停止的服务和数据清理路径，可选择清除实例数据
  pair            生成一次性实例配对码，或查看/撤销已配对设备会话

通用参数:
  --data-dir <dir>         实例数据目录（默认 BRIEFDESK_DATA_DIR 或 ./data）
  --db <path>              SQLite 路径（默认 <dataDir>/briefdesk.sqlite）
  --vault <dir>            Vault 文件库目录（默认 <dataDir>/vault）
  --key-file <path>        主密钥文件路径（默认 <dbDir>/master.key）
  --json                   以 JSON 格式输出
  --help, -h               显示帮助

备份/恢复参数:
  --out, --output <path>   备份输出文件（backup）
  --in, --backup <path>    备份输入文件（verify-backup / restore）
  --target-db <path>       恢复目标 SQLite 路径（默认 --db）
  --target-vault <dir>     恢复目标 Vault 目录（默认 --vault）
  --target-key-file <path> 恢复目标 master.key 路径
  --recovery-key <key>     恢复密钥（或环境变量 BRIEFDESK_RECOVERY_KEY）
  --recovery-key-file <p>  从文件读取恢复密钥
  --verify-only            仅校验不落盘（restore）

升级/卸载参数:
  --dry-run                查看计划（upgrade / uninstall）
  --backup-dir <dir>       升级前快照目录（默认 BRIEFDESK_BACKUP_DIR 或 <dataDir>/backups）
  --confirm                确认卸载计划（uninstall）
  --purge-data             与 --confirm 一起清除 SQLite、Vault 和主密钥（uninstall）

配对与会话参数:
  --device <name>          配对设备名称（pair）
  --ttl-seconds <n>        配对码有效期秒数（默认 600）
  --created-by <actor>     签发者标记（默认 cli-admin）
  --list-sessions          列出设备会话（pair）
  --revoke <sessionId>     撤销指定设备会话（pair）
`;

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'dry-run',
  'confirm',
  'purge-data',
  'process-jobs',
  'connections',
  'all-connections',
  'list-sessions',
  'no-master-key',
  'verify-only',
  'overwrite',
]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const k = token.slice(2, eqIdx);
      const v = token.slice(eqIdx + 1);
      flags[k] = v;
      continue;
    }

    const k = token.slice(2);
    if (BOOLEAN_FLAGS.has(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      flags[k] = next;
      i += 1;
    } else {
      flags[k] = true;
    }
  }

  return {
    command: positionals[0] || null,
    args: positionals.slice(1),
    flags,
  };
}

function resolvePaths(flags) {
  const dataDir = resolve(String(flags['data-dir'] || process.env.BRIEFDESK_DATA_DIR || './data'));
  const dbPath = resolve(String(flags.db || process.env.BRIEFDESK_DB_PATH || join(dataDir, 'briefdesk.sqlite')));
  const vaultDir = resolve(String(flags.vault || process.env.BRIEFDESK_VAULT_DIR || join(dataDir, 'vault')));
  const keyFilePath = flags['key-file']
    ? resolve(String(flags['key-file']))
    : process.env.BRIEFDESK_KEY_FILE
      ? resolve(process.env.BRIEFDESK_KEY_FILE)
      : join(dirname(dbPath), 'master.key');
  return { dataDir, dbPath, vaultDir, keyFilePath };
}

function readSwitch(flags, name) {
  const value = flags[name];
  if (value === undefined) return false;
  if (value === true || value === 'true') return true;
  throw new Error(`--${name} 为开关参数`);
}

function resolveBackupDir(flags, dataDir) {
  const directory = flags['backup-dir'];
  if (directory !== undefined && (typeof directory !== 'string' || !directory.trim())) {
    throw new Error('--backup-dir 需要指定目录');
  }
  return resolve(directory || process.env.BRIEFDESK_BACKUP_DIR || join(dataDir, 'backups'));
}

function containsPath(directory, candidate) {
  const rel = relative(directory, candidate);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function lstatIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function canonicalCleanupPath(path, backupAliases = null) {
  const root = parse(path).root;
  let canonical = await realpath(root);
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    const candidate = join(canonical, part);
    const info = await lstatIfPresent(candidate);
    if (info?.isSymbolicLink()) {
      const systemAlias = process.platform === 'darwin' && canonical === '/' && ['var', 'tmp', 'etc'].includes(part);
      if (backupAliases) {
        backupAliases.add(candidate);
      } else if (!systemAlias || await realpath(candidate) !== `/private/${part}`) {
        throw new Error(`清理路径经过符号链接: ${candidate}`);
      }
    }
    canonical = info ? await realpath(candidate) : candidate;
  }
  return canonical;
}

async function planInstanceCleanup(paths, files, backupDirs) {
  if (paths.vaultDir === paths.dataDir || !containsPath(paths.dataDir, paths.vaultDir)) {
    throw new Error('清除 Vault 时，它必须是 --data-dir 下的独立子目录');
  }
  const targets = files.map(path => ({ path, recursive: false }));
  targets.push({ path: paths.vaultDir, recursive: true });
  const dataRoot = await canonicalCleanupPath(paths.dataDir);
  const backupAliases = new Set();
  const preserved = await Promise.all(backupDirs.map(path => canonicalCleanupPath(path, backupAliases)));
  const existing = [];
  for (const target of targets) {
    const location = await canonicalCleanupPath(target.path);
    for (const backupDir of [...preserved, ...backupAliases]) {
      if (containsPath(backupDir, location) || containsPath(location, backupDir)) {
        throw new Error(`清理路径与备份目录重叠: ${target.path}`);
      }
    }

    if (target.recursive && (location === dataRoot || !containsPath(dataRoot, location))) {
      throw new Error(`Vault 的实际路径超出了数据目录: ${location}`);
    }
    const info = await lstatIfPresent(location);
    if (!info) continue;
    if (target.recursive ? !info.isDirectory() : !info.isFile()) {
      throw new Error(`清理路径的文件类型不符: ${target.path}`);
    }
    existing.push({ ...target, location });
  }
  return existing;
}

async function resolveRecoveryKey(flags) {
  if (typeof flags['recovery-key'] === 'string' && flags['recovery-key'].trim()) {
    return flags['recovery-key'].trim();
  }
  const keyFile = flags['recovery-key-file'] || process.env.BRIEFDESK_RECOVERY_KEY_FILE;
  if (typeof keyFile === 'string' && keyFile.trim()) {
    const text = await readFile(resolve(keyFile.trim()), 'utf8');
    return text.trim();
  }
  if (process.env.BRIEFDESK_RECOVERY_KEY && process.env.BRIEFDESK_RECOVERY_KEY.trim()) {
    return process.env.BRIEFDESK_RECOVERY_KEY.trim();
  }
  throw new Error('缺少恢复密钥：请传入 --recovery-key、--recovery-key-file 或设置 BRIEFDESK_RECOVERY_KEY');
}

function buildProviderFromFlags(flags) {
  const type = String(flags.provider || process.env.BRIEFDESK_PROVIDER || 'mock');
  const model = flags.model || process.env.BRIEFDESK_MODEL;
  const baseUrl = flags['base-url'] || process.env.BRIEFDESK_BASE_URL;
  return createProvider(type, {
    ...(model && { model: String(model) }),
    ...(baseUrl && { baseUrl: String(baseUrl) }),
  });
}

function buildReviewProviderFromFlags(flags, fallbackProvider) {
  const primaryType = String(flags.provider || process.env.BRIEFDESK_PROVIDER || 'mock');
  const reviewTypeRaw = flags['review-provider'] || process.env.BRIEFDESK_REVIEW_PROVIDER;
  const reviewModelRaw = flags['review-model'] || process.env.BRIEFDESK_REVIEW_MODEL;
  if (!reviewTypeRaw && !reviewModelRaw) {
    return fallbackProvider;
  }
  const reviewType = String(reviewTypeRaw || primaryType);
  const reviewModel =
    reviewModelRaw || (reviewType === primaryType ? (flags.model || process.env.BRIEFDESK_MODEL) : undefined);
  const baseUrl =
    flags['review-base-url'] || process.env.BRIEFDESK_REVIEW_BASE_URL || flags['base-url'] || process.env.BRIEFDESK_BASE_URL;
  return createProvider(reviewType, {
    ...(reviewModel && { model: String(reviewModel) }),
    ...(baseUrl && { baseUrl: String(baseUrl) }),
  });
}

function printOutput(payload, jsonMode, humanPrinter) {
  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    humanPrinter(payload);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const { command, args, flags } = parseCliArgs(argv);
  const jsonMode = Boolean(flags.json);

  if (!command || flags.help || command === 'help') {
    console.log(USAGE);
    return { ok: true, command: 'help' };
  }

  const paths = resolvePaths(flags);

  if (command === 'preflight') {
    const store = createStore({
      dbPath: paths.dbPath,
      vaultDir: paths.vaultDir,
      keyFilePath: paths.keyFilePath,
    });
    try {
      const provider = buildProviderFromFlags(flags);
      const modelRes = await runModelPreflight({ store, provider });
      const connectionProbes = [];

      if (flags.connections || flags['all-connections'] || flags.connection) {
        const targetId = typeof flags.connection === 'string' ? flags.connection : null;
        const conns = store.listConnections();
        const targets = targetId ? conns.filter((c) => c.id === targetId) : conns;
        for (const c of targets) {
          const probeRes = await runConnectionProbe({ store, connectionId: c.id });
          connectionProbes.push({
            connectionId: c.id,
            channel: c.channel,
            ok: probeRes.ok,
            statusCode: probeRes.statusCode,
            connectionStatus: probeRes.connectionStatus,
            credentialStatus: probeRes.credentialStatus,
            error: probeRes.error || null,
          });
        }
      }

      const allConnsOk = connectionProbes.every((c) => c.ok);
      const out = {
        ok: Boolean(modelRes.ok) && allConnsOk,
        model: modelRes.log,
        schemaValid: modelRes.schemaValid,
        error: modelRes.error || null,
        connections: connectionProbes,
      };
      printOutput(out, jsonMode, (res) => {
        console.log(
          `[preflight] model=${res.model.provider}/${res.model.model} ok=${res.model.ok} latencyMs=${res.model.latencyMs} tokens=${res.model.inputTokens}/${res.model.outputTokens}`,
        );
        if (res.error) console.log(`  error: ${res.error}`);
        for (const c of res.connections) {
          console.log(
            `  [connection] ${c.connectionId} (${c.channel}) ok=${c.ok} status=${c.connectionStatus} cred=${c.credentialStatus}${c.error ? ` err=${c.error}` : ''}`,
          );
        }
      });
      if (!out.ok) process.exitCode = 1;
      return out;
    } finally {
      store.close();
    }
  }

  if (command === 'sync') {
    const store = createStore({
      dbPath: paths.dbPath,
      vaultDir: paths.vaultDir,
      keyFilePath: paths.keyFilePath,
    });
    try {
      const runner = createCollectorRunner({ store });
      const targetConnId = typeof flags.connection === 'string' ? flags.connection : null;
      const syncResult = targetConnId
        ? await runner.syncConnection(targetConnId)
        : await runner.syncAll();

      const processedJobs = [];
      if (flags['process-jobs']) {
        const provider = buildProviderFromFlags(flags);
        const reviewProvider = buildReviewProviderFromFlags(flags, provider);
        let more = true;
        while (more) {
          try {
            const outcome = await processNextJob({
              store,
              provider,
              reviewProvider,
              workerId: 'cli-sync-worker',
            });
            if (outcome.processed) {
              processedJobs.push({
                jobId: outcome.jobId,
                workItemId: outcome.workItem?.id || null,
                status: outcome.workItem?.status || null,
              });
            } else {
              more = false;
            }
          } catch (jobErr) {
            processedJobs.push({
              jobId: null,
              workItemId: null,
              status: 'error',
              error: jobErr instanceof Error ? jobErr.message : String(jobErr),
            });
          }
        }
      }

      const out = {
        ok: Boolean(syncResult?.ok),
        sync: syncResult,
        processedJobs,
      };
      printOutput(out, jsonMode, (res) => {
        if (targetConnId) {
          console.log(
            `[sync] connection=${targetConnId} ok=${res.sync.ok} coverage=${res.sync.coverageStatus} fetched=${res.sync.fetchedCount} created=${res.sync.createdCount}`,
          );
        } else {
          console.log(
            `[sync] total=${res.sync.total} ok=${res.sync.succeeded} failed=${res.sync.failed} created=${res.sync.createdCount}`,
          );
        }
        if (res.processedJobs.length > 0) {
          console.log(`[worker] processed ${res.processedJobs.length} queued job(s)`);
        }
      });
      if (!out.ok) process.exitCode = 1;
      return out;
    } finally {
      store.close();
    }
  }

  if (command === 'backup') {
    const recoveryKey = await resolveRecoveryKey(flags);
    const defaultName = `briefdesk-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.bdbak`;
    const outputPath = resolve(String(flags.out || flags.output || args[0] || join(paths.dataDir, 'backups', defaultName)));
    const result = await createEncryptedBackup({
      dbPath: paths.dbPath,
      vaultDir: paths.vaultDir,
      outputPath,
      recoveryKey,
      keyFilePath: paths.keyFilePath,
      includeMasterKey: flags['no-master-key'] ? false : true,
    });
    printOutput(result, jsonMode, (res) => {
      console.log(
        `[backup] 已创建加密备份: ${res.outputPath} (${res.bytes} bytes, sqlite=${res.sqliteBytes} bytes, vaultFiles=${res.vaultFileCount}, sha256=${res.sqliteSha256.slice(0, 12)}...)`,
      );
    });
    return result;
  }

  if (command === 'verify-backup') {
    const backupPath = flags.in || flags.backup || args[0];
    if (!backupPath) throw new Error('verify-backup 需要 --in <backupPath> 或位置参数');
    const recoveryKey = await resolveRecoveryKey(flags);
    const result = await restoreEncryptedBackup({
      backupPath: resolve(String(backupPath)),
      recoveryKey,
      verifyOnly: true,
    });
    printOutput(result, jsonMode, (res) => {
      console.log(
        `[verify-backup] 校验通过: integrity=${res.integrityCheck} schema=v${res.schemaVersion} vaultFiles=${res.vaultFilesVerified} createdAt=${res.createdAt}`,
      );
    });
    return result;
  }

  if (command === 'restore') {
    const backupPath = flags.in || flags.backup || args[0];
    if (!backupPath) throw new Error('restore 需要 --in <backupPath> 或位置参数');
    const recoveryKey = await resolveRecoveryKey(flags);
    const verifyOnly = Boolean(flags['verify-only']);
    const targetDbPath = resolve(String(flags['target-db'] || paths.dbPath));
    const targetVaultDir = resolve(String(flags['target-vault'] || paths.vaultDir));
    const targetKeyFilePath = flags['target-key-file']
      ? resolve(String(flags['target-key-file']))
      : flags['key-file']
        ? paths.keyFilePath
        : null;

    const result = await restoreEncryptedBackup({
      backupPath: resolve(String(backupPath)),
      targetDbPath,
      targetVaultDir,
      targetKeyFilePath,
      recoveryKey,
      verifyOnly,
    });
    printOutput(result, jsonMode, (res) => {
      if (res.verifyOnly) {
        console.log(
          `[restore --verify-only] 校验通过: integrity=${res.integrityCheck} vaultFiles=${res.vaultFilesVerified}`,
        );
      } else {
        console.log(
          `[restore] 恢复完成: db=${res.dbPath} vault=${res.vaultDir} vaultFiles=${res.vaultFilesRestored} integrity=${res.integrityCheck}`,
        );
      }
    });
    return result;
  }

  if (command === 'upgrade') {
    const dryRun = readSwitch(flags, 'dry-run');
    const backupDir = resolveBackupDir(flags, paths.dataDir);
    const recoveryKey = dryRun ? undefined : await resolveRecoveryKey(flags);
    const recoveryKeyFile = flags['recovery-key-file'] || process.env.BRIEFDESK_RECOVERY_KEY_FILE;
    const result = await runMigrations({ ...paths, backupDir, recoveryKey, recoveryKeyFile, dryRun, backupWhenCurrent: true });
    printOutput(result, jsonMode, (res) => {
      console.log(`[upgrade] 迁移版本 ${res.status.currentVersion}/${res.status.targetVersion}`);
      if (res.dryRun) console.log(`  升级前快照目录 ${res.backupDir}`);
      if (res.backupPath) console.log(`  升级前加密快照 ${res.backupPath}`);
      if (res.rollbackCommand) console.log(`  回滚命令 ${res.rollbackCommand}`);
      for (const migration of res.dryRun ? res.status.pending : res.appliedMigrations) {
        console.log(`  v${migration.version} ${migration.name}${migration.irreversible ? '（无反向 SQL）' : ''}`);
        if (migration.rollback) console.log(`  ${migration.rollback}`);
      }
    });
    return result;
  }

  if (command === 'uninstall') {
    const dryRun = readSwitch(flags, 'dry-run');
    const confirmed = readSwitch(flags, 'confirm');
    const purgeData = readSwitch(flags, 'purge-data');
    const backupDirs = [...new Set([resolveBackupDir(flags, paths.dataDir), join(paths.dataDir, 'backups')])];
    const files = [...new Set([paths.dbPath, `${paths.dbPath}-wal`, `${paths.dbPath}-shm`,
      `${paths.dbPath}-journal`, paths.keyFilePath])];
    const dataPaths = [...files, paths.vaultDir];
    const cleanup = purgeData ? await planInstanceCleanup(paths, files, backupDirs) : [];
    const pathsDeleted = [];
    if (confirmed && !dryRun) {
      for (const { path, location, recursive } of cleanup) {
        if (await canonicalCleanupPath(path) !== location) {
          throw new Error(`清理路径在校验后发生变化: ${path}`);
        }
        await rm(location, { force: true, recursive });
        pathsDeleted.push(path);
      }
    }
    const result = {
      ok: true,
      dryRun,
      confirmed,
      purgeData,
      servicesToStop: {
        macos: ['com.briefdesk.worker', 'com.briefdesk.daemon'],
        compose: ['caddy', 'worker', 'api'],
      },
      pathsToClean: purgeData ? dataPaths : [],
      pathsToKeep: purgeData ? backupDirs : [...dataPaths, ...backupDirs],
      pathsDeleted,
    };
    printOutput(result, jsonMode, (res) => {
      console.log(`[uninstall] macOS 停止 ${res.servicesToStop.macos.join(', ')}`);
      console.log(`  Docker Compose 停止 ${res.servicesToStop.compose.join(', ')}`);
      if (res.pathsToClean.length) console.log(`  清理路径 ${res.pathsToClean.join(', ')}`);
      console.log(`  保留路径 ${res.pathsToKeep.join(', ')}`);
      if (res.pathsDeleted.length) console.log(`  已删除 ${res.pathsDeleted.join(', ')}`);
      if (purgeData && !confirmed && !dryRun) console.log('  停止服务后传入 --confirm 执行清理');
    });
    return result;
  }

  if (command === 'pair') {
    const store = createStore({
      dbPath: paths.dbPath,
      vaultDir: paths.vaultDir,
      keyFilePath: paths.keyFilePath,
    });
    try {
      if (flags['list-sessions']) {
        const sessions = store.listDeviceSessions({
          status: typeof flags.status === 'string' ? flags.status : null,
        });
        const out = { ok: true, sessions };
        printOutput(out, jsonMode, (res) => {
          console.log(`[sessions] 共 ${res.sessions.length} 条设备会话:`);
          for (const s of res.sessions) {
            console.log(`  - ${s.id} [${s.status}] ${s.deviceName} (${s.platform}) lastSeen=${s.lastSeenAt || '-'}`);
          }
        });
        return out;
      }

      if (typeof flags.revoke === 'string' && flags.revoke.trim()) {
        const res = store.revokeDeviceSession({ sessionId: flags.revoke.trim() });
        printOutput(res, jsonMode, (r) => {
          if (!r.found) {
            console.error(`[pair] 未找到会话: ${flags.revoke}`);
          } else {
            console.log(`[pair] 会话 ${r.session.id} (${r.session.deviceName}) 已撤销`);
          }
        });
        if (!res.found) process.exitCode = 1;
        return res;
      }

      const ttlSeconds = flags['ttl-seconds'] != null ? Number(flags['ttl-seconds']) : 600;
      const pairing = store.createPairingCode({
        deviceName: typeof flags.device === 'string' ? flags.device : '',
        createdBy: typeof flags['created-by'] === 'string' ? flags['created-by'] : 'cli-admin',
        ttlSeconds,
      });
      const out = { ok: true, ...pairing };
      printOutput(out, jsonMode, (res) => {
        console.log(`[pair] 一次性配对码（仅显示这一次）: ${res.code}`);
        console.log(`  id: ${res.id}`);
        console.log(`  expiresAt: ${res.expiresAt}`);
      });
      return out;
    } finally {
      store.close();
    }
  }

  throw new Error(`未知子命令: ${command}\n\n${USAGE}`);
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
