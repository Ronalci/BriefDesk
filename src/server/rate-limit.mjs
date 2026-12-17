const DEFAULT_RULES = [
  {
    name: 'pairing_exchange',
    method: 'POST',
    match: (path) => path === '/api/v1/pairing/exchange',
    windowMs: 60_000,
    max: 20,
  },
  {
    name: 'model_expensive',
    method: 'POST',
    match: (path) =>
      path === '/api/v1/preflight/model' ||
      path === '/api/v1/identity/p2/extract-signature' ||
      path === '/api/v1/identity/p2/recompute' ||
      /^\/api\/v1\/work-items\/[^/]+\/draft\/generate$/.test(path),
    windowMs: 60_000,
    max: 30,
  },
  {
    name: 'sync_and_ingest',
    method: 'POST',
    match: (path) =>
      path === '/api/v1/sync' ||
      path === '/api/v1/ingest' ||
      /^\/api\/v1\/connections\/[^/]+\/sync$/.test(path),
    windowMs: 60_000,
    max: 60,
  },
];

const MAX_BUCKETS = 2048;

function resolveClientKey(request) {
  const sessionId = request.auth?.type === 'session' ? request.auth.session?.id : null;
  if (sessionId) return `sess:${sessionId}`;
  return `ip:${request.ip || request.socket?.remoteAddress || 'local'}`;
}

function stripQuery(url) {
  const raw = String(url || '');
  const idx = raw.indexOf('?');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

/**
 * Lightweight zero-dependency sliding-window rate limiter for sensitive/expensive API endpoints.
 * Scoped per Fastify app instance with bounded memory.
 */
export function registerRateLimiter(app, options = {}) {
  if (options === false || options?.enabled === false) return;

  const rules = Array.isArray(options?.rules) ? options.rules : DEFAULT_RULES;
  const nowFn = typeof options?.now === 'function' ? options.now : Date.now;
  const maxBuckets = Number.isInteger(options?.maxBuckets) && options.maxBuckets > 0
    ? options.maxBuckets
    : MAX_BUCKETS;

  const buckets = new Map(); // `${rule.name}:${clientKey}` -> { timestamps: number[], windowMs: number }
  let opsSinceSweep = 0;

  function sweepExpired(nowMs) {
    for (const [key, bucket] of buckets.entries()) {
      const cutoff = nowMs - bucket.windowMs;
      let firstValid = 0;
      while (firstValid < bucket.timestamps.length && bucket.timestamps[firstValid] <= cutoff) {
        firstValid += 1;
      }
      if (firstValid >= bucket.timestamps.length) {
        buckets.delete(key);
      } else if (firstValid > 0) {
        bucket.timestamps.splice(0, firstValid);
      }
    }
    while (buckets.size > maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  app.addHook('preHandler', async (request, reply) => {
    const method = String(request.method || '').toUpperCase();
    const path = stripQuery(request.url);
    let matchedRule = null;
    for (const rule of rules) {
      if (rule.method && rule.method !== method) continue;
      if (typeof rule.match === 'function' && rule.match(path)) {
        matchedRule = rule;
        break;
      }
    }
    if (!matchedRule) return;

    const nowMs = nowFn();
    opsSinceSweep += 1;
    if (opsSinceSweep >= 128 || buckets.size > maxBuckets) {
      opsSinceSweep = 0;
      sweepExpired(nowMs);
    }

    const clientKey = resolveClientKey(request);
    const bucketKey = `${matchedRule.name}:${clientKey}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { timestamps: [], windowMs: matchedRule.windowMs };
      buckets.set(bucketKey, bucket);
    }

    const cutoff = nowMs - matchedRule.windowMs;
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    if (bucket.timestamps.length >= matchedRule.max) {
      const oldest = bucket.timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + matchedRule.windowMs - nowMs) / 1000));
      reply.header('Retry-After', String(retryAfterSeconds));
      return reply.code(429).send({
        ok: false,
        error: 'rate_limit_exceeded',
        rule: matchedRule.name,
        retryAfterSeconds,
      });
    }

    bucket.timestamps.push(nowMs);
  });
}
