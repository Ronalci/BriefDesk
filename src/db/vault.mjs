import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

const ensuredDirs = new Set();

function resolveVaultPath(vaultDir, relativePath) {
  if (!vaultDir || !relativePath || typeof relativePath !== 'string') {
    throw new Error('无效的文件库路径');
  }
  const root = resolve(vaultDir);
  const fullPath = resolve(root, relativePath);
  const rel = relative(root, fullPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`非法文件库路径穿越: ${relativePath}`);
  }
  return fullPath;
}

async function ensureDirOnce(dirPath) {
  if (ensuredDirs.has(dirPath)) return;
  await mkdir(dirPath, { recursive: true });
  if (ensuredDirs.size > 4096) ensuredDirs.clear();
  ensuredDirs.add(dirPath);
}

async function writeContentAddressedFile(vaultDir, relativePath, data, contentHash) {
  const fullPath = resolveVaultPath(vaultDir, relativePath);
  await ensureDirOnce(dirname(fullPath));

  // Fast path: already persisted with identical hash
  try {
    const existing = await readFile(fullPath);
    if (sha256(existing) === contentHash) {
      return { contentHash, relativePath, fullPath, bytes: existing.length, reused: true };
    }
  } catch {
    // Not present yet; proceed to atomic write
  }

  const tmpPath = `${fullPath}.tmp.${randomUUID()}`;
  const fh = await open(tmpPath, 'w', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (error) {
    await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await fh.close();

  await rename(tmpPath, fullPath);
  return { contentHash, relativePath, fullPath, bytes: data.length, reused: false };
}

/**
 * Atomically persist raw source payload to a content-addressed file vault:
 *   write temp file -> fsync -> atomic rename -> verify integrity.
 * Re-writing the exact same content is idempotent.
 */
export async function writeEvidenceFile(vaultDir, payload) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const buf = Buffer.from(serialized, 'utf8');
  const contentHash = sha256(buf);
  const relativePath = join(contentHash.slice(0, 2), `${contentHash}.json`);
  return writeContentAddressedFile(vaultDir, relativePath, buf, contentHash);
}

/**
 * Atomically persist raw binary/text source artifacts (such as .eml files) in the vault.
 */
export async function writeRawBlob(vaultDir, content, ext = 'eml') {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const safeExt = String(ext || 'bin').replace(/[^a-zA-Z0-9_-]/g, '') || 'bin';
  const contentHash = sha256(buf);
  const relativePath = join('blobs', contentHash.slice(0, 2), `${contentHash}.${safeExt}`);
  return writeContentAddressedFile(vaultDir, relativePath, buf, contentHash);
}

export async function readRawBlob(vaultDir, relativePath, expectedHash = null) {
  const fullPath = resolveVaultPath(vaultDir, relativePath);
  const data = await readFile(fullPath);
  if (expectedHash && sha256(data) !== expectedHash) {
    throw new Error(`文件库原始附件校验失败: ${relativePath}`);
  }
  return data;
}

export async function readEvidenceFile(vaultDir, relativePath, expectedHash = null) {
  const fullPath = resolveVaultPath(vaultDir, relativePath);
  const data = await readFile(fullPath);
  if (expectedHash && sha256(data) !== expectedHash) {
    throw new Error(`文件库完整性校验失败: ${relativePath}`);
  }
  return JSON.parse(data.toString('utf8'));
}

function sanitizePathSegment(value, fallback = 'default', maxLen = 48) {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Persist an email/IM attachment locally under `vault/media/{channel}_{scopeId}/`
 * with content-addressed deduplication and atomic 0600 file writes.
 */
export async function writeMediaAttachment(
  vaultDir,
  { channel = 'misc', scopeId = 'default', filename = 'attachment.bin', content } = {},
) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content || '');
  const contentHash = sha256(buf);
  const safeChannel = sanitizePathSegment(channel, 'misc', 24);
  const safeScope = sanitizePathSegment(scopeId, 'default', 48);
  const safeFile = sanitizePathSegment(filename, 'attachment.bin', 64);
  const relativePath = join('media', `${safeChannel}_${safeScope}`, `${contentHash.slice(0, 12)}_${safeFile}`);
  return writeContentAddressedFile(vaultDir, relativePath, buf, contentHash);
}

/**
 * Remove expired local attachment files under `vault/media/` older than `retentionDays`.
 * `retentionDays <= 0` disables automatic pruning (matches MEDIA_RETENTION_DAYS=0).
 */
export async function pruneExpiredMedia(
  vaultDir,
  { retentionDays = 30, nowMs = Date.now() } = {},
) {
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) {
    return { disabled: true, retentionDays: 0, deletedFiles: 0, deletedBytes: 0, removedDirs: 0 };
  }

  const mediaRoot = resolve(vaultDir, 'media');
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let removedDirs = 0;

  let sessionDirs;
  try {
    sessionDirs = await readdir(mediaRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { disabled: false, retentionDays: days, deletedFiles: 0, deletedBytes: 0, removedDirs: 0 };
    }
    throw err;
  }

  for (const entry of sessionDirs) {
    if (!entry.isDirectory()) continue;
    const sessionPath = join(mediaRoot, entry.name);
    let files;
    try {
      files = await readdir(sessionPath, { withFileTypes: true });
    } catch {
      continue;
    }

    let remaining = 0;
    for (const fileEntry of files) {
      if (!fileEntry.isFile()) {
        remaining += 1;
        continue;
      }
      const filePath = join(sessionPath, fileEntry.name);
      try {
        const info = await stat(filePath);
        if (info.mtimeMs < cutoffMs) {
          await unlink(filePath);
          deletedFiles += 1;
          deletedBytes += info.size;
        } else {
          remaining += 1;
        }
      } catch {
        remaining += 1;
      }
    }

    if (remaining === 0) {
      try {
        await rmdir(sessionPath);
        removedDirs += 1;
      } catch {
        // ignore if concurrently populated
      }
    }
  }

  return { disabled: false, retentionDays: days, deletedFiles, deletedBytes, removedDirs };
}
