import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;

export function hashSecret(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
    return false;
  }
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function generatePairingCode() {
  const hex = randomBytes(16).toString('hex').toUpperCase();
  return `BD-${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}-${hex.slice(24, 32)}`;
}

export function normalizePairingCode(code) {
  return String(code ?? '').trim();
}

export function generateSessionToken() {
  return `bds_${randomBytes(32).toString('base64url')}`;
}

export function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return null;
  const match = authorizationHeader.match(/^\s*Bearer\s+(.+?)\s*$/i);
  return match ? match[1] : null;
}

function invokeStoreAuth(methodName, storeOrOpts, maybeOpts = {}) {
  const isStore = storeOrOpts && typeof storeOrOpts[methodName] === 'function';
  const store = isStore ? storeOrOpts : storeOrOpts?.store;
  const opts = isStore ? maybeOpts : (storeOrOpts || {});
  if (!store || typeof store[methodName] !== 'function') {
    throw new Error(`store.${methodName} is required`);
  }
  return store[methodName](opts);
}

export function createPairingCode(storeOrOpts, opts = {}) {
  return invokeStoreAuth('createPairingCode', storeOrOpts, opts);
}

export function exchangePairingCode(storeOrOpts, opts = {}) {
  return invokeStoreAuth('exchangePairingCode', storeOrOpts, opts);
}

export function verifySessionToken(storeOrOpts, opts = {}) {
  if (typeof opts === 'string') {
    return invokeStoreAuth('verifySessionToken', storeOrOpts, { token: opts });
  }
  return invokeStoreAuth('verifySessionToken', storeOrOpts, opts);
}

export function listDeviceSessions(storeOrOpts, opts = {}) {
  return invokeStoreAuth('listDeviceSessions', storeOrOpts, opts);
}

export function revokeDeviceSession(storeOrOpts, opts = {}) {
  if (typeof opts === 'string') {
    return invokeStoreAuth('revokeDeviceSession', storeOrOpts, { sessionId: opts });
  }
  return invokeStoreAuth('revokeDeviceSession', storeOrOpts, opts);
}

function normalizeAdminKey(adminKey) {
  if (typeof adminKey !== 'string') return null;
  const trimmed = adminKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function authenticateHeaders(request, { store, resolvedAdminKey }) {
  const headerAdminKey =
    request.headers['x-briefdesk-admin-key'] ??
    request.headers['x-admin-key'] ??
    null;

  if (resolvedAdminKey && typeof headerAdminKey === 'string' && constantTimeEqual(headerAdminKey.trim(), resolvedAdminKey)) {
    return { ok: true, auth: { type: 'admin' } };
  }

  const bearer = extractBearerToken(request.headers.authorization);
  if (bearer) {
    if (resolvedAdminKey && constantTimeEqual(bearer, resolvedAdminKey)) {
      return { ok: true, auth: { type: 'admin' } };
    }
    const verified = store.verifySessionToken({ token: bearer });
    if (verified.valid) {
      return { ok: true, auth: { type: 'session', session: verified.session } };
    }
    return { ok: false };
  }

  return { ok: false };
}

/**
 * Register Fastify authentication hooks.
 * When requireAuth is false (default), all existing routes remain open for backwards compatibility.
 * When requireAuth is true, all /api/v1/* endpoints except /api/v1/health and POST /api/v1/pairing/exchange
 * require a valid active device session Bearer token or configured adminKey.
 */
export function registerAuthGuard(app, { store, requireAuth = false, adminKey = null } = {}) {
  const resolvedAdminKey = normalizeAdminKey(adminKey);
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (request, reply) => {
    const path = String(request.url || '').split('?')[0];
    const isApiRoute = path === '/api/v1' || path.startsWith('/api/v1/');
    if (!isApiRoute) return;

    if (!requireAuth) {
      if (
        request.headers.authorization ||
        request.headers['x-briefdesk-admin-key'] ||
        request.headers['x-admin-key']
      ) {
        const headerCheck = authenticateHeaders(request, { store, resolvedAdminKey });
        if (headerCheck.ok) request.auth = headerCheck.auth;
      }
      return;
    }

    const method = String(request.method || 'GET').toUpperCase();
    if ((method === 'GET' || method === 'HEAD') && path === '/api/v1/health') {
      return;
    }
    if (method === 'POST' && path === '/api/v1/pairing/exchange') {
      return;
    }
    // Push webhooks authenticate via per-connection X-BriefDesk-Webhook-Secret inside the route handler
    if (method === 'POST' && /^\/api\/v1\/webhooks\/[^/]+\/ingest$/.test(path)) {
      return;
    }

    const headerCheck = authenticateHeaders(request, { store, resolvedAdminKey });
    if (headerCheck.ok) {
      request.auth = headerCheck.auth;
    }

    // POST /api/v1/pairing/codes may authenticate with body.adminKey, checked in preHandler after JSON parsing
    if (method === 'POST' && path === '/api/v1/pairing/codes') {
      return;
    }

    if (!headerCheck.ok) {
      return reply.code(401).send({ ok: false, error: 'session_revoked_or_invalid' });
    }
  });

  if (requireAuth) {
    app.addHook('preHandler', async (request, reply) => {
      const path = String(request.url || '').split('?')[0];
      const method = String(request.method || 'GET').toUpperCase();
      if (method !== 'POST' || path !== '/api/v1/pairing/codes') return;
      if (request.auth?.type === 'admin') return;

      const bodyAdminKey = request.body && typeof request.body === 'object' ? request.body.adminKey : null;
      if (resolvedAdminKey && typeof bodyAdminKey === 'string' && constantTimeEqual(bodyAdminKey.trim(), resolvedAdminKey)) {
        request.auth = { type: 'admin' };
        return;
      }

      if (request.auth?.type === 'session') {
        return reply.code(403).send({ ok: false, error: 'admin_required' });
      }

      return reply.code(401).send({ ok: false, error: 'session_revoked_or_invalid' });
    });
  }
}
