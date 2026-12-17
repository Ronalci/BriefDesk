import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
} from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gunzip } from 'node:zlib';
import { AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES, MASTER_KEY_BYTES, normalizeMasterKey } from './credentials.mjs';

const scryptAsync = promisify(scrypt);
const gunzipAsync = promisify(gunzip);

export const BACKUP_MAGIC = 'BDESKBK1';
export const BACKUP_FORMAT_VERSION = 1;
const MAGIC_BUF = Buffer.from(BACKUP_MAGIC, 'ascii');
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });

function makeBackupError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function tryParseRaw32ByteKey(recoveryKey) {
  if (Buffer.isBuffer(recoveryKey) || recoveryKey instanceof Uint8Array) {
    const buf = Buffer.from(recoveryKey);
    return buf.length === MASTER_KEY_BYTES ? buf : null;
  }
  if (typeof recoveryKey === 'string') {
    let trimmed = recoveryKey.trim();
    if (trimmed.startsWith('hex:')) trimmed = trimmed.slice(4).trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    const b64Candidate = trimmed.startsWith('base64:') ? trimmed.slice(7).trim() : trimmed;
    if (b64Candidate.length >= 43 && b64Candidate.length <= 44) {
      const decoded = Buffer.from(b64Candidate, 'base64');
      if (
        decoded.length === MASTER_KEY_BYTES &&
        decoded.toString('base64').replace(/=+$/, '') === b64Candidate.replace(/=+$/, '')
      ) {
        return decoded;
      }
    }
  }
  return null;
}

function toKeyMaterialBytes(recoveryKey) {
  if (Buffer.isBuffer(recoveryKey) || recoveryKey instanceof Uint8Array) {
    const buf = Buffer.from(recoveryKey);
    if (buf.length === 0) throw makeBackupError('recovery_key_required', 'recoveryKey cannot be empty');
    return buf;
  }
  if (typeof recoveryKey === 'string') {
    if (recoveryKey.trim().length === 0) {
      throw makeBackupError('recovery_key_required', 'recoveryKey cannot be empty');
    }
    return Buffer.from(recoveryKey, 'utf8');
  }
  throw makeBackupError('recovery_key_required', 'recoveryKey is required');
}

async function deriveEncryptionKeyForBackup(recoveryKey) {
  toKeyMaterialBytes(recoveryKey);
  const salt = randomBytes(16);
  const raw32 = tryParseRaw32ByteKey(recoveryKey);
  if (raw32) {
    return {
      kdf: 'raw-aes-256',
      salt,
      aesKey: raw32,
    };
  }
  const keyBytes = toKeyMaterialBytes(recoveryKey);
  const aesKey = await scryptAsync(keyBytes, salt, MASTER_KEY_BYTES, SCRYPT_PARAMS);
  return {
    kdf: 'scrypt-v1',
    salt,
    aesKey,
  };
}

async function deriveDecryptionKeyForRestore(recoveryKey, header) {
  toKeyMaterialBytes(recoveryKey);
  if (header.kdf === 'raw-aes-256') {
    const raw32 = tryParseRaw32ByteKey(recoveryKey);
    if (!raw32) {
      throw makeBackupError('backup_decryption_failed', '恢复密钥错误或密钥格式不匹配');
    }
    return raw32;
  }
  if (header.kdf === 'scrypt-v1') {
    const salt = Buffer.from(String(header.saltB64 || ''), 'base64');
    if (salt.length !== 16) {
      throw makeBackupError('invalid_backup_format', '备份文件头缺少有效的盐值');
    }
    return scryptAsync(toKeyMaterialBytes(recoveryKey), salt, MASTER_KEY_BYTES, SCRYPT_PARAMS);
  }
  throw makeBackupError('invalid_backup_format', `不支持的密钥派生方式: ${header.kdf}`);
}

function assertSafeRelativePosixPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\')) {
    throw makeBackupError('invalid_backup_manifest', `非法归档路径: ${relPath}`);
  }
  if (relPath.startsWith('/') || posix.isAbsolute(relPath)) {
    throw makeBackupError('invalid_backup_manifest', `不允许绝对路径: ${relPath}`);
  }
  const normalized = posix.normalize(relPath);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw makeBackupError('invalid_backup_manifest', `检测到越权相对路径: ${relPath}`);
  }
  return normalized;
}

async function atomicWriteFile(filePath, buffer, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${randomUUID()}`;
  const fh = await open(tmpPath, 'wx', mode);
  try {
    try {
      await fh.writeFile(buffer);
      await fh.chmod(mode);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function hashFileStreaming(filePath) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function collectVaultFiles(vaultDir) {
  if (!vaultDir || !existsSync(vaultDir)) return [];
  const files = [];

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.includes('.tmp.')) continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const relPosix = relative(vaultDir, fullPath).split(sep).join('/');
        const safeRel = assertSafeRelativePosixPath(relPosix);
        const { bytes, sha256: digest } = await hashFileStreaming(fullPath);
        files.push({
          relativePath: safeRel,
          fullPath,
          bytes,
          sha256: digest,
        });
      }
    }
  }

  await walk(vaultDir);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

function readSnapshotMetadata(db) {
  const integrityRow = db.prepare('PRAGMA integrity_check').get();
  const integrity = integrityRow?.integrity_check;
  if (integrity !== 'ok') {
    throw makeBackupError('sqlite_integrity_failed', `SQLite 快照完整性校验失败: ${integrity}`);
  }

  let schemaVersion = null;
  try {
    const metaRow = db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get();
    schemaVersion = metaRow ? Number(metaRow.value) : null;
  } catch {
    schemaVersion = null;
  }

  const counts = {};
  const countQueries = [
    ['connections', 'SELECT COUNT(*) AS c FROM connection'],
    ['credentials', 'SELECT COUNT(*) AS c FROM credential'],
    ['syncCursors', 'SELECT COUNT(*) AS c FROM sync_cursor'],
    ['sourceVersions', 'SELECT COUNT(*) AS c FROM source_version'],
    ['identities', 'SELECT COUNT(*) AS c FROM identity'],
    ['people', 'SELECT COUNT(*) AS c FROM person'],
    ['workItems', 'SELECT COUNT(*) AS c FROM work_item'],
    ['decisions', 'SELECT COUNT(*) AS c FROM decision'],
    ['jobs', 'SELECT COUNT(*) AS c FROM job_queue'],
  ];
  for (const [key, sql] of countQueries) {
    try {
      counts[key] = db.prepare(sql).get()?.c ?? 0;
    } catch {
      counts[key] = 0;
    }
  }

  return { integrity, schemaVersion, counts };
}

/**
 * Create an AES-256-GCM encrypted consistent snapshot backup containing:
 *   1. SQLite WAL-consistent snapshot produced via VACUUM INTO
 *   2. All content-addressed vault files (.json & blobs/*.eml)
 *   3. Optional master.key (encrypted inside the recovery-key envelope)
 *   4. Versioned manifest with per-file SHA-256 checksums
 */
export async function createEncryptedBackup({
  dbPath,
  vaultDir,
  outputPath,
  recoveryKey,
  keyFilePath = null,
  includeMasterKey = true,
  nowMs = Date.now(),
}) {
  if (!dbPath || dbPath === ':memory:') {
    throw makeBackupError('invalid_db_path', 'File-backed dbPath is required for backup');
  }
  if (!existsSync(dbPath)) {
    throw makeBackupError('db_not_found', `SQLite 数据库文件不存在: ${dbPath}`);
  }
  if (!outputPath) {
    throw makeBackupError('output_path_required', 'outputPath is required');
  }

  const { kdf, salt, aesKey } = await deriveEncryptionKeyForBackup(recoveryKey);
  const tempDir = await mkdtemp(join(tmpdir(), 'briefdesk-backup-'));

  try {
    const snapshotPath = join(tempDir, 'snapshot.sqlite');
    const srcDb = new DatabaseSync(dbPath);
    try {
      srcDb.exec('PRAGMA busy_timeout = 5000;');
      srcDb.prepare('VACUUM INTO ?').run(snapshotPath);
    } finally {
      srcDb.close();
    }

    let snapshotMeta;
    const snapDb = new DatabaseSync(snapshotPath);
    try {
      snapshotMeta = readSnapshotMetadata(snapDb);
    } finally {
      snapDb.close();
    }

    const { bytes: sqliteByteLength, sha256: sqliteSha256 } = await hashFileStreaming(snapshotPath);

    const vaultEntries = await collectVaultFiles(vaultDir);

    let masterKeyBytes = null;
    let masterKeyMeta = null;
    if (includeMasterKey) {
      const candidateKeyFile = keyFilePath || join(dirname(dbPath), 'master.key');
      if (candidateKeyFile && existsSync(candidateKeyFile)) {
        masterKeyBytes = await readFile(candidateKeyFile);
        masterKeyMeta = {
          filename: 'master.key',
          bytes: masterKeyBytes.length,
          sha256: sha256(masterKeyBytes),
        };
      }
    }

    const createdAt = new Date(nowMs).toISOString();
    const manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt,
      schemaVersion: snapshotMeta.schemaVersion,
      sqlite: {
        filename: 'briefdesk.sqlite',
        bytes: sqliteByteLength,
        sha256: sqliteSha256,
        snapshotMethod: 'vacuum_into',
      },
      masterKey: masterKeyMeta,
      vaultFiles: vaultEntries.map((entry) => ({
        relativePath: entry.relativePath,
        bytes: entry.bytes,
        sha256: entry.sha256,
      })),
      counts: snapshotMeta.counts,
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const manifestLenBuf = Buffer.alloc(4);
    manifestLenBuf.writeUInt32BE(manifestBuf.length, 0);

    const iv = randomBytes(AES_GCM_IV_BYTES);

    const header = {
      magic: BACKUP_MAGIC,
      formatVersion: BACKUP_FORMAT_VERSION,
      algorithm: 'aes-256-gcm',
      kdf,
      saltB64: salt.toString('base64'),
      ivB64: iv.toString('base64'),
      compression: 'gzip',
      createdAt,
      schemaVersion: snapshotMeta.schemaVersion,
    };
    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const headerLenBuf = Buffer.alloc(4);
    headerLenBuf.writeUInt32BE(headerBuf.length, 0);
    const aad = Buffer.concat([MAGIC_BUF, headerLenBuf, headerBuf]);

    const cipher = createCipheriv('aes-256-gcm', aesKey, iv, { authTagLength: AES_GCM_TAG_BYTES });
    cipher.setAAD(aad);

    await mkdir(dirname(outputPath), { recursive: true });
    const tmpOutPath = `${outputPath}.tmp.${randomUUID()}`;
    const fh = await open(tmpOutPath, 'w', 0o600);
    try {
      // Reserve prefix: [AAD][16-byte authTag placeholder]
      const prefix = Buffer.concat([aad, Buffer.alloc(AES_GCM_TAG_BYTES)]);
      let writePos = 0;
      await fh.write(prefix, 0, prefix.length, writePos);
      writePos += prefix.length;

      async function* archiveStream() {
        yield manifestLenBuf;
        yield manifestBuf;
        for await (const chunk of createReadStream(snapshotPath)) yield chunk;
        if (masterKeyBytes) yield masterKeyBytes;
        for (const entry of vaultEntries) {
          for await (const chunk of createReadStream(entry.fullPath)) yield chunk;
        }
      }

      const sink = new Writable({
        write(chunk, _enc, cb) {
          fh.write(chunk, 0, chunk.length, writePos)
            .then(({ bytesWritten }) => {
              writePos += bytesWritten;
              cb();
            })
            .catch(cb);
        },
      });

      await pipeline(Readable.from(archiveStream()), createGzip(), cipher, sink);

      const authTag = cipher.getAuthTag();
      await fh.write(authTag, 0, authTag.length, aad.length);
      await fh.sync();
      await fh.close();
      await rename(tmpOutPath, outputPath);
    } catch (error) {
      await fh.close().catch(() => {});
      await rm(tmpOutPath, { force: true }).catch(() => {});
      throw error;
    }

    const outStat = await stat(outputPath);

    return {
      ok: true,
      outputPath,
      bytes: outStat.size,
      createdAt,
      schemaVersion: snapshotMeta.schemaVersion,
      sqliteSha256,
      sqliteBytes: sqliteByteLength,
      vaultFileCount: vaultEntries.length,
      hasMasterKey: Boolean(masterKeyMeta),
      manifest,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function includesPath(parent, child) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function lstatIfPresent(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function realpathAllowMissing(filePath) {
  try {
    return await realpath(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT' || await lstatIfPresent(filePath)) throw error;
    return join(await realpathAllowMissing(dirname(filePath)), basename(filePath));
  }
}

async function stageFile(filePath, data, digest) {
  await atomicWriteFile(filePath, data);
  if (sha256(await readFile(filePath)) !== digest) {
    throw makeBackupError('checksum_mismatch', `恢复暂存文件 SHA-256 校验失败: ${filePath}`);
  }
}

function inspectSqliteSnapshot(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    return readSnapshotMetadata(db);
  } finally {
    db.close();
  }
}

/** The caller must stop API and worker writes before restoring an instance. */
async function restoreFileSet({ backupPath, dbPath, vaultDir, keyPath, sqliteBytes, masterKeyBytes, manifest, vaultFiles, overwrite }) {
  const sqlite = { path: dbPath, kind: 'file' };
  const journals = ['-wal', '-shm', '-journal'].map(suffix => ({ path: `${dbPath}${suffix}`, kind: 'file' }));
  const vault = { path: vaultDir, kind: 'directory' };
  const key = keyPath ? { path: keyPath, kind: 'file' } : null;
  const entries = [sqlite, ...journals, vault, ...(key ? [key] : [])];
  const locations = [await realpath(backupPath)];
  const lockName = '.briefdesk-restore.lock';
  for (const entry of entries) {
    const path = resolve(entry.path);
    const parent = await realpathAllowMissing(dirname(path));
    entry.path = join(parent, basename(path));
    const existing = await lstatIfPresent(entry.path);
    if (existing && !(entry.kind === 'directory' ? existing.isDirectory() : existing.isFile())) {
      throw makeBackupError('invalid_restore_target', `恢复目标的文件类型不符: ${entry.path}`);
    }
    if (existing && !overwrite) {
      throw makeBackupError('target_already_exists', `恢复目标已存在且 overwrite=false: ${entry.path}`);
    }
    if (existing) entry.path = await realpath(entry.path);
    if (entry.path === dirname(entry.path) || basename(entry.path) === lockName || locations.some(
      other => includesPath(other, entry.path) || includesPath(entry.path, other),
    )) {
      throw makeBackupError('overlapping_restore_targets', `恢复目标路径重叠: ${entry.path}`);
    }
    locations.push(entry.path);
    entry.before = existing;
  }

  const locks = [];
  const staging = new Map();
  let keepStaging = false;
  try {
    const parents = [...new Set(entries.map(entry => dirname(entry.path)))].sort();
    for (const parent of parents) {
      await mkdir(parent, { recursive: true });
      const lockPath = join(parent, lockName);
      await mkdir(lockPath, { mode: 0o700 });
      locks.push(lockPath);
      staging.set(parent, await mkdtemp(join(parent, '.briefdesk-restore-')));
    }
    for (const [index, entry] of entries.entries()) {
      const dir = staging.get(dirname(entry.path));
      entry.oldPath = join(dir, `old-${index}`);
      if (!journals.includes(entry)) entry.newPath = join(dir, `new-${index}`);
    }

    await stageFile(sqlite.newPath, sqliteBytes, manifest.sqlite.sha256);
    const snapshotMeta = inspectSqliteSnapshot(sqlite.newPath);
    await mkdir(vault.newPath, { mode: 0o700 });
    for (const file of vaultFiles) {
      await stageFile(join(vault.newPath, file.relativePath), file.data, file.sha256);
    }
    if (key) await stageFile(key.newPath, masterKeyBytes, manifest.masterKey.sha256);

    // Detect changes while staging before moving any of the existing files.
    for (const { path, before } of entries) {
      const current = await lstatIfPresent(path);
      if (before?.ino !== current?.ino || before?.dev !== current?.dev) {
        throw makeBackupError('restore_target_changed', `暂存期间恢复目标发生变化: ${path}`);
      }
    }

    try {
      for (const entry of entries) {
        if (!entry.before) continue;
        await rename(entry.path, entry.oldPath);
        entry.saved = true;
      }
      for (const entry of entries) {
        if (!entry.newPath) continue;
        if (await lstatIfPresent(entry.path)) {
          throw makeBackupError('restore_target_changed', `恢复目标已被占用: ${entry.path}`);
        }
        await rename(entry.newPath, entry.path);
        entry.published = true;
      }
    } catch (error) {
      const rollbackErrors = [];
      for (const entry of [...entries].reverse()) {
        try {
          if (entry.published) await rename(entry.path, entry.newPath);
          if (entry.saved) await rename(entry.oldPath, entry.path);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        keepStaging = true;
        throw new AggregateError([error, ...rollbackErrors],
          `恢复回滚未完成。已保留暂存目录: ${[...staging.values()].join(', ')}`);
      }
      throw error;
    }
    return snapshotMeta;
  } finally {
    if (!keepStaging) {
      await Promise.allSettled([...staging.values()].map(path => rm(path, { recursive: true, force: true })));
    }
    await Promise.allSettled(locks.map(path => rmdir(path)));
  }
}

/**
 * Decrypt, verify (GCM authTag + AAD + per-file SHA-256 + SQLite PRAGMA integrity_check),
 * and optionally atomically restore a BriefDesk encrypted backup.
 * On verifyOnly: true or on ANY verification failure, target files are never touched.
 */
export async function restoreEncryptedBackup({
  backupPath,
  targetDbPath = null,
  targetVaultDir = null,
  recoveryKey,
  verifyOnly = false,
  targetKeyFilePath = null,
  overwrite = true,
}) {
  if (!backupPath || !existsSync(backupPath)) {
    throw makeBackupError('backup_not_found', `备份文件不存在: ${backupPath}`);
  }
  if (!verifyOnly && (!targetDbPath || !targetVaultDir)) {
    throw makeBackupError('target_paths_required', '恢复模式需要指定 targetDbPath 与 targetVaultDir');
  }

  const raw = await readFile(backupPath);
  if (raw.length < MAGIC_BUF.length + 4 + 2 + AES_GCM_TAG_BYTES) {
    throw makeBackupError('invalid_backup_format', '备份文件过短或格式损坏');
  }
  if (!raw.subarray(0, MAGIC_BUF.length).equals(MAGIC_BUF)) {
    throw makeBackupError('invalid_backup_format', '备份文件魔数校验失败，不是有效的 BriefDesk 备份');
  }

  const headerLen = raw.readUInt32BE(MAGIC_BUF.length);
  const headerStart = MAGIC_BUF.length + 4;
  const tagStart = headerStart + headerLen;
  const cipherStart = tagStart + AES_GCM_TAG_BYTES;
  if (headerLen < 2 || cipherStart > raw.length) {
    throw makeBackupError('invalid_backup_format', '备份文件头长度越界或已截断');
  }

  let header;
  try {
    header = JSON.parse(raw.subarray(headerStart, tagStart).toString('utf8'));
  } catch {
    throw makeBackupError('invalid_backup_format', '备份文件头 JSON 解析失败');
  }

  if (
    header?.magic !== BACKUP_MAGIC ||
    header?.formatVersion !== BACKUP_FORMAT_VERSION ||
    header?.algorithm !== 'aes-256-gcm'
  ) {
    throw makeBackupError('invalid_backup_format', '不支持的备份版本或加密算法');
  }

  const iv = Buffer.from(String(header.ivB64 || ''), 'base64');
  if (iv.length !== AES_GCM_IV_BYTES) {
    throw makeBackupError('invalid_backup_format', '备份文件头 IV 长度无效');
  }

  const aesKey = await deriveDecryptionKeyForRestore(recoveryKey, header);
  const aad = raw.subarray(0, tagStart);
  const authTag = raw.subarray(tagStart, cipherStart);
  const ciphertext = raw.subarray(cipherStart);

  let plaintext;
  try {
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv, {
      authTagLength: AES_GCM_TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw makeBackupError(
      'backup_decryption_failed',
      `恢复密钥错误或备份包完整性校验失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let unpacked;
  try {
    unpacked = header.compression === 'gzip' ? await gunzipAsync(plaintext) : plaintext;
  } catch (error) {
    throw makeBackupError(
      'backup_corrupted',
      `备份包解压失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (unpacked.length < 4) {
    throw makeBackupError('invalid_backup_manifest', '备份归档载荷损坏');
  }
  const manifestLen = unpacked.readUInt32BE(0);
  const manifestStart = 4;
  const payloadStart = manifestStart + manifestLen;
  if (manifestLen < 2 || payloadStart > unpacked.length) {
    throw makeBackupError('invalid_backup_manifest', '备份清单长度无效');
  }

  let manifest;
  try {
    manifest = JSON.parse(unpacked.subarray(manifestStart, payloadStart).toString('utf8'));
  } catch {
    throw makeBackupError('invalid_backup_manifest', '备份清单 JSON 解析失败');
  }

  if (!Number.isSafeInteger(manifest?.sqlite?.bytes) || manifest.sqlite.bytes <= 0 ||
      !manifest.sqlite.sha256 || !Array.isArray(manifest.vaultFiles)) {
    throw makeBackupError('invalid_backup_manifest', '备份清单缺少必要字段');
  }

  let cursor = payloadStart;
  const sqliteEnd = cursor + Number(manifest.sqlite.bytes);
  if (sqliteEnd > unpacked.length) {
    throw makeBackupError('backup_corrupted', 'SQLite 快照载荷被截断');
  }
  const sqliteBytes = unpacked.subarray(cursor, sqliteEnd);
  cursor = sqliteEnd;
  if (sha256(sqliteBytes) !== manifest.sqlite.sha256) {
    throw makeBackupError('checksum_mismatch', 'SQLite 快照 SHA-256 校验失败');
  }

  let masterKeyBytes = null;
  if (manifest.masterKey) {
    const keySize = manifest.masterKey.bytes;
    const mkEnd = cursor + keySize;
    if (!Number.isSafeInteger(keySize) || keySize <= 0 || mkEnd > unpacked.length) {
      throw makeBackupError('backup_corrupted', 'master.key 载荷被截断');
    }
    masterKeyBytes = unpacked.subarray(cursor, mkEnd);
    cursor = mkEnd;
    if (sha256(masterKeyBytes) !== manifest.masterKey.sha256) {
      throw makeBackupError('checksum_mismatch', 'master.key SHA-256 校验失败');
    }
    const keyText = masterKeyBytes.toString('utf8').trim();
    if (masterKeyBytes.length !== MASTER_KEY_BYTES || /^(hex:|base64:)/.test(keyText)) {
      normalizeMasterKey(keyText);
    }
  }

  const vaultFiles = [];
  for (const entry of manifest.vaultFiles) {
    const safeRel = assertSafeRelativePosixPath(entry.relativePath);
    const len = Number(entry.bytes);
    if (!Number.isInteger(len) || len < 0 || cursor + len > unpacked.length) {
      throw makeBackupError('backup_corrupted', `Vault 文件 ${safeRel} 载荷越界`);
    }
    const fileBytes = unpacked.subarray(cursor, cursor + len);
    cursor += len;
    if (sha256(fileBytes) !== entry.sha256) {
      throw makeBackupError('checksum_mismatch', `Vault 文件 SHA-256 校验失败: ${safeRel}`);
    }
    vaultFiles.push({
      relativePath: safeRel,
      bytes: len,
      sha256: entry.sha256,
      data: fileBytes,
    });
  }

  if (cursor !== unpacked.length) {
    throw makeBackupError('invalid_backup_manifest', '备份归档存在未声明的多余字节');
  }

  if (verifyOnly) {
    const verifyDir = await mkdtemp(join(tmpdir(), 'briefdesk-verify-'));
    try {
      const verifyDbPath = join(verifyDir, 'verify.sqlite');
      await stageFile(verifyDbPath, sqliteBytes, manifest.sqlite.sha256);
      const snapshotMeta = inspectSqliteSnapshot(verifyDbPath);
      return {
        ok: true,
        verified: true,
        verifyOnly: true,
        restored: false,
        backupPath,
        createdAt: header.createdAt,
        schemaVersion: snapshotMeta.schemaVersion ?? manifest.schemaVersion,
        integrityCheck: snapshotMeta.integrity,
        sqliteSha256: manifest.sqlite.sha256,
        sqliteBytes: sqliteBytes.length,
        vaultFilesVerified: vaultFiles.length,
        hasMasterKey: Boolean(masterKeyBytes),
        counts: manifest.counts || snapshotMeta.counts,
      };
    } finally {
      await rm(verifyDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const restoredKeyPath = masterKeyBytes ? targetKeyFilePath || join(dirname(targetDbPath), 'master.key') : null;
  const snapshotMeta = await restoreFileSet({
    backupPath, dbPath: targetDbPath, vaultDir: targetVaultDir, keyPath: restoredKeyPath,
    sqliteBytes, masterKeyBytes, manifest, vaultFiles, overwrite,
  });

  return {
    ok: true,
    verified: true,
    verifyOnly: false,
    restored: true,
    dbPath: targetDbPath,
    vaultDir: targetVaultDir,
    keyFilePath: restoredKeyPath,
    createdAt: header.createdAt,
    schemaVersion: snapshotMeta.schemaVersion ?? manifest.schemaVersion,
    integrityCheck: snapshotMeta.integrity,
    sqliteSha256: manifest.sqlite.sha256,
    sqliteBytes: sqliteBytes.length,
    vaultFilesRestored: vaultFiles.length,
    counts: manifest.counts || snapshotMeta.counts,
  };
}
