import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

async function writeContentAddressedFile(vaultDir, relativePath, data, contentHash) {
  const fullPath = join(vaultDir, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });

  // Fast path: already persisted with identical hash
  try {
    const existing = await readFile(fullPath);
    if (sha256(existing) === contentHash) {
      const info = await stat(fullPath);
      return { contentHash, relativePath, fullPath, bytes: info.size, reused: true };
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
  const info = await stat(fullPath);
  return { contentHash, relativePath, fullPath, bytes: info.size, reused: false };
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
  const fullPath = join(vaultDir, relativePath);
  const data = await readFile(fullPath);
  if (expectedHash && sha256(data) !== expectedHash) {
    throw new Error(`文件库原始附件校验失败: ${relativePath}`);
  }
  return data;
}

export async function readEvidenceFile(vaultDir, relativePath, expectedHash = null) {
  const fullPath = join(vaultDir, relativePath);
  const text = await readFile(fullPath, 'utf8');
  if (expectedHash && sha256(Buffer.from(text, 'utf8')) !== expectedHash) {
    throw new Error(`文件库完整性校验失败: ${relativePath}`);
  }
  return JSON.parse(text);
}
