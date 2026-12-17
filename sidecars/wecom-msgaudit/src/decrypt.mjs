import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WECOM_DECRYPT_ERRCODES = Object.freeze({
  missing_key_version: 10004,
  invalid_private_key: 10004,
  invalid_ciphertext: 10006,
  rsa_decrypt_failed: 10006,
  payload_decrypt_failed: 10006,
  invalid_message_json: 10002,
});

export class WecomDecryptError extends Error {
  constructor(
    message,
    {
      code = 'rsa_decrypt_failed',
      errcode = null,
      statusCode = 500,
      publickeyVer = null,
      cause = null,
    } = {},
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WecomDecryptError';
    this.code = code;
    this.errcode = errcode ?? WECOM_DECRYPT_ERRCODES[code] ?? 10006;
    this.statusCode = statusCode;
    this.publickeyVer = publickeyVer;
  }
}

function normalizeVersionKey(ver) {
  if (ver === null || ver === undefined || ver === '') return null;
  const str = String(ver).trim();
  if (!str) return null;
  if (/^v\d+$/i.test(str)) return str.slice(1);
  return str;
}

function looksLikePem(value) {
  return typeof value === 'string' && value.includes('-----BEGIN ') && value.includes('PRIVATE KEY-----');
}

function validatePrivateKeyPem(pem, versionKey) {
  if (!pem || typeof pem !== 'string') {
    throw new WecomDecryptError(`Private key for version ${versionKey} is empty`, {
      code: 'invalid_private_key',
      publickeyVer: versionKey,
    });
  }
  try {
    return crypto.createPrivateKey(pem);
  } catch (err) {
    throw new WecomDecryptError(`Invalid RSA private key PEM for version ${versionKey}: ${err.message}`, {
      code: 'invalid_private_key',
      publickeyVer: versionKey,
      cause: err,
    });
  }
}

function readPemFromPathOrInline(value, versionKey, { warnPermissions = true, logger = null } = {}) {
  if (looksLikePem(value)) {
    return value;
  }
  const filePath = String(value || '').trim();
  if (!filePath) {
    throw new WecomDecryptError(`Missing private key value for version ${versionKey}`, {
      code: 'invalid_private_key',
      publickeyVer: versionKey,
    });
  }
  const stat = fs.statSync(filePath);
  if (warnPermissions && process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    const modeOctal = (stat.mode & 0o777).toString(8).padStart(4, '0');
    logger?.warn?.(
      `[wecom-msgaudit] Private key file ${filePath} has overly permissive mode ${modeOctal}; recommended mode is 0600`,
    );
  }
  return fs.readFileSync(filePath, 'utf8');
}

/**
 * Load a versioned private key map: publickey_ver (string) -> PEM string.
 * Supports in-memory objects/Maps, JSON config strings, individual key files, and a key directory.
 */
export function loadPrivateKeyMap({
  keys = null,
  keyDir = null,
  keyFile = null,
  keyVer = '1',
  keysJson = null,
  validate = true,
  warnPermissions = true,
  logger = null,
} = {}) {
  const keyMap = new Map();

  const register = (rawVer, rawPemOrPath) => {
    const ver = normalizeVersionKey(rawVer);
    if (!ver) return;
    const pem = readPemFromPathOrInline(rawPemOrPath, ver, { warnPermissions, logger });
    if (validate) {
      validatePrivateKeyPem(pem, ver);
    }
    keyMap.set(ver, pem);
  };

  if (keyDir && fs.existsSync(keyDir)) {
    const entries = fs.readdirSync(keyDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(pem|key)$/i.test(entry.name)) continue;
      // Match filenames like: 1.pem, v1.pem, private_v2.pem, key-3.key
      const match = entry.name.match(/(?:^|[_\-.])v?(\d+)\.(?:pem|key)$/i);
      if (!match) continue;
      register(match[1], path.join(keyDir, entry.name));
    }
  }

  if (keyFile) {
    register(keyVer || '1', keyFile);
  }

  if (keysJson) {
    let parsed;
    try {
      parsed = typeof keysJson === 'string' ? JSON.parse(keysJson) : keysJson;
    } catch (err) {
      throw new WecomDecryptError(`Invalid private key map JSON: ${err.message}`, {
        code: 'invalid_private_key',
        cause: err,
      });
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [ver, pemOrPath] of Object.entries(parsed)) {
        register(ver, pemOrPath);
      }
    }
  }

  if (keys) {
    const entries = keys instanceof Map ? [...keys.entries()] : Object.entries(keys);
    for (const [ver, pemOrPath] of entries) {
      register(ver, pemOrPath);
    }
  }

  return keyMap;
}

function resolveKeyFromMap(keyMap, publickeyVer) {
  const ver = normalizeVersionKey(publickeyVer);
  if (!ver) {
    throw new WecomDecryptError('Missing publickey_ver on encrypted WeCom message', {
      code: 'missing_key_version',
      publickeyVer: null,
    });
  }

  let pem = null;
  if (keyMap instanceof Map) {
    pem = keyMap.get(ver) ?? keyMap.get(Number(ver)) ?? keyMap.get(`v${ver}`) ?? null;
  } else if (keyMap && typeof keyMap === 'object') {
    pem = keyMap[ver] ?? keyMap[`v${ver}`] ?? null;
  }

  if (!pem) {
    throw new WecomDecryptError(`Private key not found for publickey_ver=${ver}`, {
      code: 'missing_key_version',
      publickeyVer: ver,
    });
  }
  return { ver, pem };
}

function decodeBase64Strict(input, label, publickeyVer = null) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new WecomDecryptError(`Missing or empty base64 ${label}`, {
      code: 'invalid_ciphertext',
      publickeyVer,
    });
  }
  const normalized = input.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new WecomDecryptError(`Malformed base64 in ${label}`, {
      code: 'invalid_ciphertext',
      publickeyVer,
    });
  }
  return Buffer.from(normalized, 'base64');
}

/**
 * Constant-time RFC 8017 §7.2.2 EME-PKCS1-v1_5 unpadding.
 * Node.js 22+/24 removed RSA_PKCS1_PADDING from crypto.privateDecrypt (CVE-2023-46809),
 * while Tencent WeCom MsgAudit still mandates RSA-PKCS1-v1_5 for `encrypt_random_key`.
 * Using OpenSSL RSA_NO_PADDING (with RSA blinding) + constant-time unpadding preserves
 * compatibility on Node 22/24 with zero external dependencies.
 */
function unpadPkcs1v15ConstantTime(em) {
  const k = em.length;
  if (k < 11) {
    return null;
  }

  const badPrefix = (em[0] ^ 0x00) | (em[1] ^ 0x02);
  let zeroFound = 0;
  let sepIdx = 0;

  for (let i = 2; i < k; i += 1) {
    const b = em[i];
    const isZero = ((b | -b) >>> 31) ^ 1;
    const isFirstZero = isZero & (zeroFound ^ 1);
    sepIdx |= isFirstZero * i;
    zeroFound |= isFirstZero;
  }

  const sepTooEarly = (sepIdx - 10) >>> 31;
  const missingSep = zeroFound ^ 1;

  if ((badPrefix | sepTooEarly | missingSep) !== 0) {
    return null;
  }

  return Buffer.from(em.subarray(sepIdx + 1));
}

const PARSED_KEY_CACHE = new Map();
const MAX_PARSED_KEY_CACHE = 32;

function getParsedPrivateKey(pem, ver) {
  if (typeof pem !== 'string') return pem;
  let cached = PARSED_KEY_CACHE.get(pem);
  if (!cached) {
    cached = validatePrivateKeyPem(pem, ver);
    if (PARSED_KEY_CACHE.size >= MAX_PARSED_KEY_CACHE) PARSED_KEY_CACHE.clear();
    PARSED_KEY_CACHE.set(pem, cached);
  }
  return cached;
}

/**
 * Decrypt WeCom `encrypt_random_key` using RSA-PKCS1-v1_5 padding and the versioned private key.
 * Matches Tencent WeWorkFinanceSdk RSA_PKCS1_PADDING key-unwrapping specification.
 */
export function decryptRandomKey(encryptRandomKeyBase64, publickeyVer, keyMap) {
  const { ver, pem } = resolveKeyFromMap(keyMap, publickeyVer);
  const keyObj = getParsedPrivateKey(pem, ver);
  const modulusBits = keyObj?.asymmetricKeyDetails?.modulusLength;
  if (keyObj?.type !== 'private' || keyObj.asymmetricKeyType !== 'rsa' || !Number.isInteger(modulusBits)) {
    throw new WecomDecryptError('Expected an RSA private key', {
      code: 'invalid_private_key',
      publickeyVer: ver,
    });
  }
  const cipherBuf = decodeBase64Strict(encryptRandomKeyBase64, 'encrypt_random_key', ver);
  if (cipherBuf.length !== Math.ceil(modulusBits / 8)) {
    throw new WecomDecryptError('encrypt_random_key ciphertext length does not match the RSA modulus', {
      code: 'invalid_ciphertext',
      publickeyVer: ver,
    });
  }

  let rawBlock;
  try {
    rawBlock = crypto.privateDecrypt(
      {
        key: keyObj,
        padding: crypto.constants.RSA_NO_PADDING,
      },
      cipherBuf,
    );
  } catch (err) {
    throw new WecomDecryptError(
      `RSA-PKCS1 decryption failed for publickey_ver=${ver}: ${err.message}`,
      {
        code: 'rsa_decrypt_failed',
        publickeyVer: ver,
        cause: err,
      },
    );
  }

  const unpadded = unpadPkcs1v15ConstantTime(rawBlock);
  if (!unpadded) {
    throw new WecomDecryptError(
      `RSA-PKCS1 decryption failed for publickey_ver=${ver}: invalid PKCS#1 v1.5 padding`,
      {
        code: 'rsa_decrypt_failed',
        publickeyVer: ver,
      },
    );
  }

  return unpadded.toString('utf8');
}

function deriveFixtureAesKey(randomKey) {
  return crypto.createHash('sha256').update(String(randomKey), 'utf8').digest();
}

/**
 * Encrypt a plaintext WeCom message object into a fixture chatdata envelope
 * performing real RSA-PKCS1 encryption of `encrypt_random_key` + AES-256-GCM of `encrypt_chat_msg`.
 * Intended for offline integration tests and fixture generation.
 */
export function encryptFixtureChatItem(
  messageObj,
  { publicKeyPem, publickeyVer = 1, randomKey = null } = {},
) {
  if (!messageObj || typeof messageObj !== 'object') {
    throw new Error('messageObj must be an object');
  }
  if (!publicKeyPem) {
    throw new Error('publicKeyPem is required');
  }

  const keyStr = randomKey ?? crypto.randomBytes(32).toString('base64');
  const encryptedKeyBuf = crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_PADDING,
    },
    Buffer.from(keyStr, 'utf8'),
  );

  const aesKey = deriveFixtureAesKey(keyStr);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const plaintextBuf = Buffer.from(JSON.stringify(messageObj), 'utf8');
  const encryptedPayload = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const packedPayload = Buffer.concat([iv, authTag, encryptedPayload]);

  return {
    seq: messageObj.seq,
    msgid: messageObj.msgid,
    publickey_ver: Number(publickeyVer),
    encrypt_random_key: encryptedKeyBuf.toString('base64'),
    encrypt_chat_msg: packedPayload.toString('base64'),
  };
}

/**
 * Decrypt a fixture `encrypt_chat_msg` payload using the RSA-decrypted random key.
 */
export function decryptFixtureChatMsg(encryptKey, encryptChatMsgBase64, publickeyVer = null) {
  const packed = decodeBase64Strict(encryptChatMsgBase64, 'encrypt_chat_msg', publickeyVer);
  if (packed.length < 28) {
    throw new WecomDecryptError('Fixture encrypt_chat_msg payload is truncated', {
      code: 'payload_decrypt_failed',
      publickeyVer,
    });
  }

  const iv = packed.subarray(0, 12);
  const authTag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);

  let plaintext;
  try {
    const aesKey = deriveFixtureAesKey(encryptKey);
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (err) {
    throw new WecomDecryptError(`Failed to decrypt fixture chat message payload: ${err.message}`, {
      code: 'payload_decrypt_failed',
      publickeyVer,
      cause: err,
    });
  }

  try {
    return JSON.parse(plaintext);
  } catch (err) {
    throw new WecomDecryptError(`Decrypted chat message is not valid JSON: ${err.message}`, {
      code: 'invalid_message_json',
      publickeyVer,
      cause: err,
    });
  }
}

/**
 * Full decryption of an encrypted WeCom chatdata item:
 *   1. RSA-PKCS1 decrypt `encrypt_random_key` via versioned private key map.
 *   2. Decrypt `encrypt_chat_msg` via provided payloadDecryptor (default: fixture AES-GCM decryptor;
 *      native mode passes Tencent C SDK `DecryptData` wrapper).
 */
export async function decryptEncryptedChatItem(
  rawItem,
  keyMap,
  { payloadDecryptor = decryptFixtureChatMsg } = {},
) {
  if (!rawItem || typeof rawItem !== 'object') {
    throw new WecomDecryptError('Encrypted chatdata item must be an object', {
      code: 'invalid_ciphertext',
    });
  }

  const publickeyVer = rawItem.publickey_ver ?? rawItem.publickeyVer;
  const encryptKey = decryptRandomKey(rawItem.encrypt_random_key, publickeyVer, keyMap);
  const decrypted = await payloadDecryptor(encryptKey, rawItem.encrypt_chat_msg, publickeyVer, rawItem);

  let msgObj;
  if (typeof decrypted === 'string') {
    try {
      msgObj = JSON.parse(decrypted);
    } catch (err) {
      throw new WecomDecryptError(`Decrypted chat message JSON parse failed: ${err.message}`, {
        code: 'invalid_message_json',
        publickeyVer,
        cause: err,
      });
    }
  } else if (decrypted && typeof decrypted === 'object') {
    msgObj = decrypted;
  } else {
    throw new WecomDecryptError('Decrypted chat message is empty', {
      code: 'invalid_message_json',
      publickeyVer,
    });
  }

  const seq = rawItem.seq != null ? Number(rawItem.seq) : msgObj.seq != null ? Number(msgObj.seq) : null;
  const msgid = msgObj.msgid || rawItem.msgid || null;

  return {
    ...msgObj,
    ...(seq != null && Number.isFinite(seq) ? { seq } : {}),
    ...(msgid ? { msgid } : {}),
    publickey_ver: publickeyVer != null ? Number(publickeyVer) : undefined,
  };
}
