import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  WecomDecryptError,
  decryptEncryptedChatItem,
  decryptFixtureChatMsg,
} from '../decrypt.mjs';

const REVOKED_ERRCODES = new Set([40001, 40014, 41001, 48002, 60011, 60020, 40096, 40097]);
const RATE_LIMIT_ERRCODES = new Set([45009, -1]);
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_KEY_LINE_BYTES = 4 * 1024;
const MAX_MESSAGE_LINE_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_SIZE = 1000;
const MAX_TIMEOUT_MS = 120_000;

export class WecomSdkAdapterError extends Error {
  constructor(
    message,
    {
      code = 'sdk_adapter_error',
      errcode = -1,
      statusCode = 500,
      retryable = false,
      retryAfterSec = null,
      cause = null,
    } = {},
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WecomSdkAdapterError';
    this.code = code;
    this.errcode = errcode;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.retryAfterSec = retryAfterSec;
  }
}

function classifyUpstreamErrcode(errcode, errmsg = '') {
  const num = Number(errcode);
  if (RATE_LIMIT_ERRCODES.has(num)) {
    return new WecomSdkAdapterError(errmsg || `WeCom rate limit or transient error (${num})`, {
      code: 'upstream_rate_limited',
      errcode: num,
      statusCode: num === 45009 ? 429 : 503,
      retryable: true,
    });
  }
  if (REVOKED_ERRCODES.has(num)) {
    const isForbidden = num === 60011 || num === 48002 || num === 60020;
    return new WecomSdkAdapterError(errmsg || `WeCom credential or permission error (${num})`, {
      code: isForbidden ? 'upstream_forbidden' : 'upstream_unauthorized',
      errcode: num,
      statusCode: isForbidden ? 403 : 401,
      retryable: false,
    });
  }
  if (num === 10000) {
    return new WecomSdkAdapterError(errmsg || 'WeCom SDK parameter error (10000)', {
      code: 'sdk_param_error',
      errcode: 10000,
      statusCode: 400,
      retryable: false,
    });
  }
  if (num === 10001 || num === 10003) {
    return new WecomSdkAdapterError(errmsg || `WeCom SDK transient error (${num})`, {
      code: num === 10001 ? 'sdk_network_error' : 'sdk_system_error',
      errcode: num,
      statusCode: 502,
      retryable: true,
    });
  }
  return new WecomSdkAdapterError(errmsg || `WeCom SDK error (${num})`, {
    code: 'sdk_error',
    errcode: Number.isFinite(num) ? num : -1,
    statusCode: 500,
    retryable: false,
  });
}

function bridgeTimeout() {
  return new WecomSdkAdapterError('Native WeCom bridge timed out', {
    code: 'native_bridge_timeout', errcode: 10001, statusCode: 504, retryable: true,
  });
}

function bridgeIoError(code, message, cause) {
  return new WecomSdkAdapterError(message, { code, errcode: 10003, statusCode: 502, retryable: true, cause });
}

function bridgeAborted(signal) {
  if (signal.reason instanceof WecomSdkAdapterError && signal.reason.code === 'native_bridge_timeout') {
    return signal.reason;
  }
  return bridgeIoError('native_bridge_aborted', 'Native WeCom request was cancelled');
}

function defaultRunProcess(binaryPath, args, { env, stdin = null, timeoutMs, signal } = {}) {
  if (signal.aborted) return Promise.reject(bridgeAborted(signal));

  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let failure = null;

    const stdoutChunks = [];
    const stderrChunks = [];

    function fail(error) {
      if (failure) return;
      failure = error;
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function collect(stream, chunks, maxBytes) {
      let bytes = 0;
      stream.on('data', (chunk) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > maxBytes) {
          fail(bridgeIoError('native_bridge_output_limit', 'Native WeCom bridge exceeded its output limit'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', (cause) => fail(bridgeIoError('native_bridge_io_failed', 'Native WeCom bridge stream failed', cause)));
    }

    const onAbort = () => fail(bridgeAborted(signal));
    const timer = setTimeout(() => fail(bridgeTimeout()), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', (cause) => {
      fail(bridgeIoError('native_bridge_stdin_failed', 'Native WeCom bridge closed its input early', cause));
    });
    collect(child.stdout, stdoutChunks, MAX_STDOUT_BYTES);
    collect(child.stderr, stderrChunks, MAX_STDERR_BYTES);

    child.on('error', (cause) => {
      const isMissing = cause.code === 'ENOENT';
      fail(new WecomSdkAdapterError('Failed to launch native WeCom bridge', {
        code: isMissing ? 'native_bridge_missing' : 'native_bridge_spawn_failed',
        errcode: 10003, statusCode: 500, cause,
      }));
    });

    // Keep the batch slot until the child and its streams have actually closed.
    child.once('close', (exitCode, termSignal) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (failure || termSignal) {
        reject(failure || bridgeIoError('native_bridge_failed', 'Native WeCom bridge exited unexpectedly'));
        return;
      }
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    child.stdin.end(stdin ?? undefined);
  });
}

function isEncryptedEnvelope(item) {
  return Boolean(
    item &&
      typeof item === 'object' &&
      typeof item.encrypt_random_key === 'string' &&
      typeof item.encrypt_chat_msg === 'string',
  );
}

function listKeyVersions(keyMap) {
  if (!keyMap) return [];
  if (keyMap instanceof Map) return [...keyMap.keys()].map(String).sort();
  if (typeof keyMap === 'object') return Object.keys(keyMap).map(String).sort();
  return [];
}

function readFixtureItemsFromFile(fixtureFile) {
  const rawText = fs.readFileSync(fixtureFile, 'utf8');
  const parsed = JSON.parse(rawText);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.chatdata)) return parsed.chatdata;
  if (Array.isArray(parsed?.items)) return parsed.items;
  if (Array.isArray(parsed?.messages)) return parsed.messages;
  throw new WecomSdkAdapterError(
    `Fixture file ${fixtureFile} must contain a JSON array or an object with chatdata/items array`,
    { code: 'invalid_fixture_file', errcode: 10002, statusCode: 500 },
  );
}

/**
 * Offline fixture/mock adapter for automated tests and air-gapped integration validation.
 * Supports encrypted WeCom envelopes (full RSA-PKCS1 + payload decrypt roundtrip) as well as plaintext items.
 */
export function createFixtureAdapter({
  items = [],
  fixtureFile = null,
  reloadFixtureOnRead = false,
  keyMap = new Map(),
  payloadDecryptor = decryptFixtureChatMsg,
} = {}) {
  let queue = [];

  if (fixtureFile) {
    queue = [...readFixtureItemsFromFile(fixtureFile)];
  }
  if (Array.isArray(items) && items.length > 0) {
    queue = [...queue, ...items];
  }

  function currentItems() {
    if (fixtureFile && reloadFixtureOnRead) {
      return readFixtureItemsFromFile(fixtureFile);
    }
    return queue;
  }

  return {
    mode: 'fixture',

    pushItems(newItems) {
      const arr = Array.isArray(newItems) ? newItems : [newItems];
      queue.push(...arr);
      return queue.length;
    },

    setItems(newItems) {
      queue = Array.isArray(newItems) ? [...newItems] : [];
      return queue.length;
    },

    clearItems() {
      queue = [];
    },

    getStats() {
      return {
        mode: 'fixture',
        totalItems: currentItems().length,
        keyVersions: listKeyVersions(keyMap),
        fixtureFile: fixtureFile || null,
      };
    },

    async health() {
      if (fixtureFile && !fs.existsSync(fixtureFile)) {
        return {
          ok: false,
          mode: 'fixture',
          error: `fixture file not found: ${fixtureFile}`,
          keyVersions: listKeyVersions(keyMap),
        };
      }
      return {
        ok: true,
        mode: 'fixture',
        itemCount: currentItems().length,
        keyVersions: listKeyVersions(keyMap),
      };
    },

    async getChatData({ seq = 0, limit = 100 } = {}) {
      const startSeq = Number(seq) || 0;
      const pageLimit = Math.max(1, Math.floor(Number(limit) || 100));

      const eligible = currentItems()
        .filter((item) => item && Number.isFinite(Number(item.seq)) && Number(item.seq) > startSeq)
        .sort((a, b) => Number(a.seq) - Number(b.seq));

      const slice = eligible.slice(0, pageLimit);
      const hasMore = eligible.length > pageLimit;
      const chatdata = [];
      let nextSeq = startSeq;

      for (const rawItem of slice) {
        const itemSeq = Number(rawItem.seq);
        if (itemSeq > nextSeq) nextSeq = itemSeq;

        if (isEncryptedEnvelope(rawItem)) {
          const decrypted = await decryptEncryptedChatItem(rawItem, keyMap, { payloadDecryptor });
          chatdata.push(decrypted);
        } else {
          chatdata.push({ ...rawItem, seq: itemSeq });
        }
      }

      return {
        errcode: 0,
        errmsg: 'ok',
        hasMore,
        nextSeq,
        chatdata,
      };
    },
  };
}

/**
 * Native Linux C SDK adapter wrapping `native/wecom_bridge` linked against Tencent's `libWeWorkFinanceSdk_C.so`.
 * RSA-PKCS1 private key decryption runs in Node.js (`decrypt.mjs`), then the unwrapped `encrypt_key` is
 * piped over stdin to the native bridge for `DecryptData()`.
 */
export function createNativeCommandAdapter({
  corpId = '',
  secret = '',
  binaryPath = path.resolve(process.cwd(), 'native/wecom_bridge'),
  sdkLibDir = null,
  proxy = '',
  passwd = '',
  timeoutSec = 10,
  commandTimeoutMs = 20_000,
  batchTimeoutMs = 45_000,
  maxConcurrentBatches = 2,
  keyMap = new Map(),
  runProcess = defaultRunProcess,
} = {}) {
  const batchLimit = Math.min(4, Math.max(1, Math.floor(Number(maxConcurrentBatches) || 2)));
  const batchTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(1, Number(batchTimeoutMs) || 45_000));
  const commandTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(1, Number(commandTimeoutMs) || 20_000));
  let activeBatches = 0;

  function buildChildEnv(requestCorpId) {
    const effectiveCorpId = requestCorpId || corpId;
    const libDir = sdkLibDir || path.join(path.dirname(binaryPath), 'sdk');
    const existingLd = process.env.LD_LIBRARY_PATH || '';
    const ldPath = existingLd ? `${libDir}:${existingLd}` : libDir;
    return {
      ...process.env,
      WECOM_CORP_ID: effectiveCorpId || '',
      WECOM_ARCHIVE_SECRET: secret || '',
      WECOM_PROXY: proxy || '',
      WECOM_PROXY_PASSWD: passwd || '',
      LD_LIBRARY_PATH: ldPath,
    };
  }

  async function decryptViaBridge(encryptKey, encryptChatMsg, publickeyVer, runBridge) {
    if (/[\r\n\0]/.test(encryptKey) || /[\r\n\0]/.test(encryptChatMsg) ||
        Buffer.byteLength(encryptKey) > MAX_KEY_LINE_BYTES ||
        Buffer.byteLength(encryptChatMsg) > MAX_MESSAGE_LINE_BYTES) {
      throw new WecomDecryptError('Invalid native bridge input', { code: 'invalid_ciphertext', publickeyVer });
    }
    const res = await runBridge(['decrypt'], `${encryptKey}\n${encryptChatMsg}\n`);

    if (res.exitCode !== 0) {
      let parsedErr = null;
      try {
        parsedErr = JSON.parse(res.stdout || res.stderr || '{}');
      } catch {
        parsedErr = null;
      }
      if (parsedErr && parsedErr.errcode != null && Number(parsedErr.errcode) !== 0) {
        throw classifyUpstreamErrcode(parsedErr.errcode, parsedErr.errmsg);
      }
      throw new WecomDecryptError(
        'Native DecryptData failed',
        {
          code: 'payload_decrypt_failed',
          publickeyVer,
        },
      );
    }

    const out = res.stdout.trim();
    if (!out) {
      throw new WecomDecryptError('Native DecryptData returned empty payload', {
        code: 'payload_decrypt_failed',
        publickeyVer,
      });
    }
    return out;
  }

  async function fetchBatch({ seq, limit, reqCorpId, signal, deadline }) {
    const effectiveCorpId = reqCorpId || corpId;
    if (!effectiveCorpId || !secret) {
      throw new WecomSdkAdapterError('Missing WECOM_CORP_ID or WECOM_ARCHIVE_SECRET for native SDK mode', {
        code: 'missing_native_credentials',
        errcode: 40001,
        statusCode: 500,
      });
    }

    const startSeq = Math.max(0, Math.floor(Number(seq) || 0));
    const pageLimit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(limit) || 100)));
    const env = buildChildEnv(effectiveCorpId);

    function timeRemaining() {
      if (signal.aborted) throw bridgeAborted(signal);
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw bridgeTimeout();
      return remaining;
    }

    async function runBridge(args, stdin = null) {
      const timeoutMs = Math.min(commandTimeout, timeRemaining());
      try {
        const result = await runProcess(binaryPath, args, { env, stdin, timeoutMs, signal });
        timeRemaining();
        return result;
      } catch (error) {
        if (signal.aborted) throw bridgeAborted(signal);
        throw error;
      }
    }

    const res = await runBridge(['getchatdata', String(startSeq), String(pageLimit), String(Math.max(1, Math.floor(timeoutSec)))]);

    let parsed = null;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = null;
    }

    if (res.exitCode !== 0) {
      if (parsed && parsed.errcode != null && Number(parsed.errcode) !== 0) {
        throw classifyUpstreamErrcode(parsed.errcode, parsed.errmsg);
      }
      throw new WecomSdkAdapterError(
        'Native bridge getchatdata failed',
        {
          code: 'native_bridge_failed',
          errcode: 10003,
          statusCode: 502,
          retryable: true,
        },
      );
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new WecomSdkAdapterError('Native bridge returned non-JSON output for getchatdata', {
        code: 'invalid_bridge_output',
        errcode: 10002,
        statusCode: 502,
        retryable: false,
      });
    }

    if (parsed.errcode !== undefined && Number(parsed.errcode) !== 0) {
      throw classifyUpstreamErrcode(parsed.errcode, parsed.errmsg);
    }

    const rawList = Array.isArray(parsed.chatdata) ? parsed.chatdata : [];
    if (rawList.length > pageLimit) {
      throw bridgeIoError('invalid_bridge_output', 'Native bridge returned too many items');
    }
    const chatdata = [];
    let nextSeq = startSeq;
    let pageBytes = 0;

    for (const rawItem of rawList) {
      timeRemaining();
      const itemSeq = Number(rawItem?.seq);
      if (Number.isFinite(itemSeq) && itemSeq > nextSeq) {
        nextSeq = itemSeq;
      }
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = isEncryptedEnvelope(rawItem)
        ? await decryptEncryptedChatItem(rawItem, keyMap, {
          payloadDecryptor: (encryptKey, encryptChatMsg, publickeyVer) =>
            decryptViaBridge(encryptKey, encryptChatMsg, publickeyVer, runBridge),
        })
        : rawItem;
      pageBytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (pageBytes > MAX_STDOUT_BYTES) {
        throw bridgeIoError('native_bridge_output_limit', 'Decrypted WeCom batch exceeded its output limit');
      }
      chatdata.push(item);
    }
    timeRemaining();

    const hasMore =
      typeof parsed.hasMore === 'boolean'
        ? parsed.hasMore
        : rawList.length >= pageLimit && nextSeq > startSeq;

    return {
      errcode: 0,
      errmsg: 'ok',
      hasMore,
      nextSeq,
      chatdata,
    };
  }

  return {
    mode: 'native',

    async health() {
      const keyVersions = listKeyVersions(keyMap);
      let binaryAccessible = false;
      try {
        await fs.promises.access(binaryPath, fs.constants.X_OK);
        binaryAccessible = true;
      } catch {
        // An unavailable executable marks native mode unhealthy.
      }
      return {
        ok: Boolean(corpId && secret && keyVersions.length && binaryAccessible),
        mode: 'native',
        binaryAccessible,
        keyVersions,
      };
    },

    async getChatData({ seq = 0, limit = 100, corpId: reqCorpId = null, signal: requestSignal } = {}) {
      if (requestSignal?.aborted) throw bridgeAborted(requestSignal);
      if (activeBatches >= batchLimit) {
        throw new WecomSdkAdapterError('Native WeCom bridge is busy', {
          code: 'native_bridge_busy', errcode: 10003, statusCode: 503, retryable: true, retryAfterSec: 1,
        });
      }
      activeBatches += 1;
      const timeout = new AbortController();
      const deadline = performance.now() + batchTimeout;
      const timer = setTimeout(() => timeout.abort(bridgeTimeout()), batchTimeout);
      try {
        const signal = requestSignal ? AbortSignal.any([requestSignal, timeout.signal]) : timeout.signal;
        return await fetchBatch({ seq, limit, reqCorpId, signal, deadline });
      } finally {
        clearTimeout(timer);
        activeBatches -= 1;
      }
    },
  };
}

export function createSdkAdapter({ mode = 'native', ...options } = {}) {
  const normalized = String(mode || 'native').trim().toLowerCase();
  if (normalized === 'fixture' || normalized === 'mock') {
    return createFixtureAdapter(options);
  }
  if (normalized === 'native' || normalized === 'command') {
    return createNativeCommandAdapter(options);
  }
  throw new Error(`Unsupported WECOM_SIDECAR_MODE: ${mode} (expected 'fixture' or 'native')`);
}
