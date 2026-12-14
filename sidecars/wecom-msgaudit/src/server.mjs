import crypto from 'node:crypto';
import http from 'node:http';
import { WecomSdkAdapterError } from './adapters/sdk-adapter.mjs';
import { WecomDecryptError } from './decrypt.mjs';

const OPERATION_FAILED = 'WeCom sidecar operation failed';

function sendJson(res, statusCode, body, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function timingSafeTokenEquals(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (!expected || !actual) return false;
  const h1 = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const h2 = crypto.createHash('sha256').update(actual, 'utf8').digest();
  return crypto.timingSafeEqual(h1, h2);
}

function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
  return match ? match[1] : null;
}

class HttpPayloadError extends Error {
  constructor(message, { statusCode = 400, code = 'invalid_request', errcode = 40035 } = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.errcode = errcode;
  }
}

async function readJsonBody(req, maxBodyBytes) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBodyBytes) {
      throw new HttpPayloadError(`Request body exceeds ${maxBodyBytes} bytes`, {
        statusCode: 413,
        code: 'payload_too_large',
        errcode: 40035,
      });
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpPayloadError('Request body must be valid JSON', {
      statusCode: 400,
      code: 'invalid_json',
      errcode: 40035,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpPayloadError('Request body must be a JSON object', {
      statusCode: 400,
      code: 'invalid_json',
      errcode: 40035,
    });
  }
  return parsed;
}

function normalizeAllowedCorpIds(corpId, allowedCorpIds) {
  const set = new Set();
  if (corpId && String(corpId).trim()) {
    set.add(String(corpId).trim());
  }
  if (Array.isArray(allowedCorpIds)) {
    for (const id of allowedCorpIds) {
      if (id && String(id).trim()) set.add(String(id).trim());
    }
  } else if (typeof allowedCorpIds === 'string' && allowedCorpIds.trim()) {
    for (const id of allowedCorpIds.split(',')) {
      if (id.trim()) set.add(id.trim());
    }
  }
  return set;
}

export function createWecomSidecarServer({
  adapter,
  authToken = null,
  requireAuth = true,
  corpId = null,
  allowedCorpIds = null,
  defaultLimit = 100,
  maxLimit = 1000,
  maxBodyBytes = 1024 * 1024,
  host = '127.0.0.1',
  port = 0,
  logger = null,
} = {}) {
  if (!adapter || typeof adapter.getChatData !== 'function') {
    throw new Error('adapter with getChatData() is required');
  }

  const allowedCorpIdSet = normalizeAllowedCorpIds(corpId, allowedCorpIds);
  const boundedDefaultLimit = Math.max(1, Math.min(maxLimit, Math.floor(Number(defaultLimit) || 100)));
  const boundedMaxLimit = Math.max(1, Math.floor(Number(maxLimit) || 1000));

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    } catch {
      return sendJson(res, 400, { errcode: 40035, error: 'invalid_url', errmsg: 'invalid request url' });
    }

    // 1. Health endpoint (unauthenticated for container HEALTHCHECK)
    if (pathname === '/health' || pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { errcode: 405, error: 'method_not_allowed', errmsg: 'method not allowed' });
      }
      try {
        const adapterHealth = typeof adapter.health === 'function' ? await adapter.health() : { ok: true, mode: adapter.mode };
        const ok = Boolean(adapterHealth?.ok);
        const body = {
          ok,
          service: 'wecom-msgaudit-sidecar',
          mode: ['fixture', 'native'].includes(adapter.mode) ? adapter.mode : 'unknown',
          authRequired: Boolean(requireAuth),
          corpIdRestricted: allowedCorpIdSet.size > 0,
          maxLimit: boundedMaxLimit,
          keyVersions: Array.isArray(adapterHealth?.keyVersions)
            ? adapterHealth.keyVersions.filter((version) => /^\d+$/.test(version))
            : [],
          ...(!ok && { error: 'health_check_failed', errmsg: OPERATION_FAILED }),
          timestamp: new Date().toISOString(),
        };
        if (method === 'HEAD') {
          res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end();
        }
        return sendJson(res, ok ? 200 : 503, body);
      } catch {
        logger?.error?.('[wecom-msgaudit] health check failed');
        return sendJson(res, 503, {
          ok: false,
          service: 'wecom-msgaudit-sidecar',
          error: 'health_check_failed',
          errmsg: OPERATION_FAILED,
        });
      }
    }

    // 2. Chat data endpoint: POST /getchatdata (and /messages alias)
    if (pathname === '/getchatdata' || pathname === '/messages') {
      if (method !== 'POST') {
        return sendJson(
          res,
          405,
          { errcode: 405, error: 'method_not_allowed', errmsg: 'only POST is allowed' },
          { Allow: 'POST' },
        );
      }

      // 2a. Bearer token enforcement
      if (requireAuth) {
        if (!authToken) {
          return sendJson(res, 401, {
            errcode: 40001,
            error: 'sidecar_token_not_configured',
            errmsg: 'unauthorized: sidecar bearer token is not configured',
          });
        }
        const provided = extractBearerToken(req.headers.authorization);
        if (!provided || !timingSafeTokenEquals(authToken, provided)) {
          return sendJson(res, 401, {
            errcode: 40001,
            error: 'unauthorized',
            errmsg: 'unauthorized: invalid or missing bearer token',
          });
        }
      }

      // 2b. Parse JSON body
      let body;
      try {
        body = await readJsonBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof HttpPayloadError) {
          return sendJson(res, err.statusCode, {
            errcode: err.errcode,
            error: err.code,
            errmsg: err.message,
          });
        }
        return sendJson(res, 400, { errcode: 40035, error: 'invalid_body', errmsg: 'invalid request body' });
      }

      // 2c. corpId enforcement
      const reqCorpIdRaw = body.corpId ?? body.corpid ?? null;
      const reqCorpId = reqCorpIdRaw != null ? String(reqCorpIdRaw).trim() : '';
      if (allowedCorpIdSet.size > 0) {
        if (!reqCorpId || !allowedCorpIdSet.has(reqCorpId)) {
          return sendJson(res, 403, {
            errcode: 60011,
            error: 'corp_id_mismatch',
            errmsg: 'forbidden: corpId is missing or not permitted by this sidecar',
          });
        }
      }

      // 2d. Validate seq & bound limit
      const seqRaw = body.seq === undefined || body.seq === null ? 0 : body.seq;
      const seqNum = typeof seqRaw === 'number' ? seqRaw : typeof seqRaw === 'string' && seqRaw.trim() !== '' ? Number(seqRaw) : NaN;
      if (!Number.isInteger(seqNum) || seqNum < 0) {
        return sendJson(res, 400, {
          errcode: 40035,
          error: 'invalid_seq',
          errmsg: 'seq must be a non-negative integer',
        });
      }

      let boundedLimit = boundedDefaultLimit;
      if (body.limit !== undefined && body.limit !== null) {
        const limitNum = typeof body.limit === 'number' ? body.limit : typeof body.limit === 'string' && body.limit.trim() !== '' ? Number(body.limit) : NaN;
        if (!Number.isFinite(limitNum) || limitNum < 1) {
          return sendJson(res, 400, {
            errcode: 40035,
            error: 'invalid_limit',
            errmsg: 'limit must be a positive integer',
          });
        }
        boundedLimit = Math.min(boundedMaxLimit, Math.max(1, Math.floor(limitNum)));
      }

      // 2e. Fetch & decrypt chat data via SDK adapter
      if (res.destroyed) return;
      const request = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) request.abort();
      };
      res.once('close', onClose);
      try {
        const result = await adapter.getChatData({
          corpId: reqCorpId || null,
          seq: seqNum,
          limit: boundedLimit,
          signal: request.signal,
        });
        const chatdata = Array.isArray(result?.chatdata) ? result.chatdata : [];
        return sendJson(res, 200, {
          errcode: 0,
          errmsg: 'ok',
          hasMore: Boolean(result?.hasMore),
          nextSeq: result?.nextSeq ?? seqNum,
          chatdata,
        });
      } catch (err) {
        if (request.signal.aborted || res.destroyed) return;
        if (err instanceof WecomDecryptError) {
          logger?.error?.(`[wecom-msgaudit] decrypt error (${err.code})`);
          return sendJson(res, err.statusCode || 500, {
            errcode: err.errcode ?? 10006,
            error: err.code,
            errmsg: OPERATION_FAILED,
          });
        }
        if (err instanceof WecomSdkAdapterError) {
          logger?.error?.(`[wecom-msgaudit] adapter error (${err.code})`);
          const headers = {};
          if (err.retryAfterSec != null) {
            headers['Retry-After'] = String(err.retryAfterSec);
          }
          return sendJson(
            res,
            err.statusCode || 500,
            {
              errcode: err.errcode ?? -1,
              error: err.code,
              errmsg: OPERATION_FAILED,
            },
            headers,
          );
        }
        logger?.error?.('[wecom-msgaudit] unexpected adapter failure');
        return sendJson(res, 500, {
          errcode: -1,
          error: 'internal_error',
          errmsg: OPERATION_FAILED,
        });
      } finally {
        res.off('close', onClose);
      }
    }

    return sendJson(res, 404, { errcode: 404, error: 'not_found', errmsg: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (res.destroyed) return;
      logger?.error?.('[wecom-msgaudit] unhandled request failure');
      if (!res.headersSent) {
        sendJson(res, 500, { errcode: -1, error: 'internal_error', errmsg: OPERATION_FAILED });
      } else {
        res.end();
      }
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  let listening = false;

  return {
    server,
    adapter,

    async start() {
      if (listening) return this.address();
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          listening = true;
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return this.address();
    },

    async stop() {
      if (!listening) return;
      listening = false;
      server.closeIdleConnections?.();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },

    address() {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        return { host, port, url: `http://${host}:${port}` };
      }
      const displayHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
      return {
        host: addr.address,
        port: addr.port,
        url: `http://${displayHost}:${addr.port}`,
      };
    },

    getConfig() {
      return {
        mode: adapter.mode,
        authRequired: Boolean(requireAuth),
        allowedCorpIds: [...allowedCorpIdSet],
        defaultLimit: boundedDefaultLimit,
        maxLimit: boundedMaxLimit,
      };
    },
  };
}
