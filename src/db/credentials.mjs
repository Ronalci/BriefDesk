import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const MASTER_KEY_BYTES = 32;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const DEFAULT_KEY_VERSION = 1;
export const CREDENTIAL_STATUSES = Object.freeze(['active', 'expired', 'revoked', 'invalid']);

const EXACT_SENSITIVE_KEYS = new Set([
  'secret',
  'pass',
  'password',
  'passwd',
  'passphrase',
  'token',
  'apikey',
  'privatekey',
  'secretkey',
  'encryptkey',
  'masterkey',
  'accesskey',
  'signingkey',
  'authorization',
  'cookie',
  'setcookie',
  'xapikey',
  'bearer',
]);

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * Normalize a 256-bit master key from Buffer, Uint8Array, 64-char hex, or base64.
 */
export function normalizeMasterKey(masterKey) {
  if (Buffer.isBuffer(masterKey) || masterKey instanceof Uint8Array) {
    const buf = Buffer.from(masterKey);
    if (buf.length !== MASTER_KEY_BYTES) {
      throw makeError('invalid_master_key', `Master key must be ${MASTER_KEY_BYTES} bytes, got ${buf.length}`);
    }
    return buf;
  }

  if (typeof masterKey === 'string') {
    let trimmed = masterKey.trim();
    if (trimmed.startsWith('hex:')) {
      trimmed = trimmed.slice(4).trim();
    }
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

  throw makeError('invalid_master_key', 'masterKey must be a 32-byte Buffer or 64-char hex string');
}

function readMasterKeyFile(keyFilePath) {
  const raw = readFileSync(keyFilePath);
  const text = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text) || text.startsWith('hex:') || text.startsWith('base64:')) {
    return normalizeMasterKey(text);
  }
  if (raw.length === MASTER_KEY_BYTES) {
    return Buffer.from(raw);
  }
  return normalizeMasterKey(text);
}

/**
 * Load an existing master key file or atomically generate one with 0600 permissions.
 * Uses exclusive creation ('wx') via link/open to avoid concurrent cold-start overwrite races.
 */
export function loadOrCreateMasterKey(keyFilePath) {
  if (!keyFilePath || !String(keyFilePath).trim()) {
    throw makeError('invalid_key_file_path', 'keyFilePath is required');
  }

  if (existsSync(keyFilePath)) {
    return readMasterKeyFile(keyFilePath);
  }

  mkdirSync(dirname(keyFilePath), { recursive: true, mode: 0o700 });
  const key = randomBytes(MASTER_KEY_BYTES);
  const tmpPath = `${keyFilePath}.tmp.${randomUUID()}`;
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeSync(fd, `${key.toString('hex')}\n`, null, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    // Atomically link tmpPath -> keyFilePath without overwriting an existing file
    try {
      linkSync(tmpPath, keyFilePath);
      unlinkSync(tmpPath);
      return key;
    } catch (linkErr) {
      try { unlinkSync(tmpPath); } catch {}
      if (linkErr && linkErr.code === 'EEXIST') {
        return readMasterKeyFile(keyFilePath);
      }
      // Fallback for filesystems without hardlink support: exclusive open directly
      try {
        const directFd = openSync(keyFilePath, 'wx', 0o600);
        try {
          writeSync(directFd, `${key.toString('hex')}\n`, null, 'utf8');
          fsyncSync(directFd);
        } finally {
          closeSync(directFd);
        }
        chmodSync(keyFilePath, 0o600);
        return key;
      } catch (openErr) {
        if (openErr && openErr.code === 'EEXIST') {
          return readMasterKeyFile(keyFilePath);
        }
        throw openErr;
      }
    }
  } catch (error) {
    if (fd !== null && fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

export function buildCredentialAad({ connectionId, kind = 'default', keyVersion = DEFAULT_KEY_VERSION }) {
  return `${connectionId}:${kind}:v${keyVersion}`;
}

/**
 * Encrypt a JSON-serializable credential payload with AES-256-GCM.
 */
export function encryptCredential(
  payload,
  masterKey,
  { keyVersion = DEFAULT_KEY_VERSION, aad = null } = {},
) {
  if (payload === undefined) {
    throw makeError('credential_payload_required', 'Credential payload cannot be undefined');
  }
  const key = normalizeMasterKey(masterKey);
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AES_GCM_TAG_BYTES });

  if (aad !== null && aad !== undefined) {
    cipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(String(aad), 'utf8'));
  }

  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    algorithm: 'aes-256-gcm',
    keyVersion,
    ciphertextB64: ciphertext.toString('base64'),
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
  };
}

export function isCredentialExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export function effectiveCredentialStatus(row, nowMs = Date.now()) {
  if (!row) return null;
  const status = row.status || 'active';
  const expiresAt = row.expires_at ?? row.expiresAt ?? null;
  if (status === 'active' && isCredentialExpired(expiresAt, nowMs)) {
    return 'expired';
  }
  return status;
}

/**
 * Decrypt an AES-256-GCM credential record, verifying integrity tag and status.
 */
export function decryptCredential(
  record,
  masterKey,
  { aad = null, allowNonActive = false, nowMs = Date.now() } = {},
) {
  if (!record || typeof record !== 'object') {
    throw makeError('credential_missing', 'Encrypted credential record is required');
  }

  const status = record.status || 'active';
  const expiresAt = record.expiresAt ?? record.expires_at ?? null;
  if (!allowNonActive) {
    if (status !== 'active') {
      throw makeError(`credential_${status}`, `Credential status is ${status}`);
    }
    if (isCredentialExpired(expiresAt, nowMs)) {
      throw makeError('credential_expired', `Credential expired at ${expiresAt}`);
    }
  }

  const ciphertextB64 = record.ciphertextB64 ?? record.ciphertext_b64;
  const ivB64 = record.ivB64 ?? record.iv_b64;
  const tagB64 = record.tagB64 ?? record.tag_b64;

  if (!ciphertextB64 || !ivB64 || !tagB64) {
    throw makeError('credential_decryption_failed', 'Missing ciphertext, iv, or auth tag');
  }

  const key = normalizeMasterKey(masterKey);
  const iv = Buffer.from(String(ivB64), 'base64');
  const tag = Buffer.from(String(tagB64), 'base64');
  const ciphertext = Buffer.from(String(ciphertextB64), 'base64');

  if (iv.length !== AES_GCM_IV_BYTES) {
    throw makeError('credential_decryption_failed', `Invalid IV length: ${iv.length}`);
  }
  if (tag.length !== AES_GCM_TAG_BYTES) {
    throw makeError('credential_decryption_failed', `Invalid auth tag length: ${tag.length}`);
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AES_GCM_TAG_BYTES });
    if (aad !== null && aad !== undefined) {
      decipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(String(aad), 'utf8'));
    }
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw makeError('credential_decryption_failed', `Credential integrity check failed: ${msg}`);
  }
}

export function isSensitiveKey(key) {
  const raw = String(key || '');
  const compact = raw.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (EXACT_SENSITIVE_KEYS.has(compact)) return true;
  if (/(?:^|_)(?:secret|pass|password|passwd|passphrase|token)$/.test(raw.toLowerCase())) return true;
  if (/(?:Secret|Password|Passwd|Passphrase|Token)$/.test(raw)) return true;
  return false;
}

export function hasSensitiveData(value) {
  if (Array.isArray(value)) return value.some((item) => hasSensitiveData(item));
  if (!value || typeof value !== 'object') return false;
  for (const [key, val] of Object.entries(value)) {
    if (val === undefined || val === null) continue;
    if (isSensitiveKey(key)) return true;
    if (typeof val === 'object' && hasSensitiveData(val)) return true;
  }
  return false;
}

/**
 * Deep-clone an object/array while masking all sensitive fields for safe API responses & storage.
 */
export function redactSecrets(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value !== 'object') return value;

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if ((key === 'auth' || key === 'credential' || key === 'credentials') && val && typeof val === 'object') {
      out[key] = redactSecrets(val);
    } else if (isSensitiveKey(key)) {
      out[key] = val === null || val === undefined ? val : '[REDACTED]';
    } else {
      out[key] = redactSecrets(val);
    }
  }
  return out;
}

export function redactCredentialMetadata(row, nowMs = Date.now()) {
  if (!row) return null;
  return {
    id: row.id,
    connectionId: row.connection_id,
    kind: row.kind,
    status: effectiveCredentialStatus(row, nowMs),
    keyVersion: row.key_version,
    expiresAt: row.expires_at || null,
    updatedAt: row.updated_at,
  };
}
