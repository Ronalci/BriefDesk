export function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

export const EVIDENCE_READ_CONCURRENCY = 6;
export const timelineSenderNames = new WeakMap();

export function safeParseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

export function orderedPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

export function isSourceUnauthorized(row) {
  if (!row) return true;
  return (
    row.connection_status === 'revoked' ||
    row.allowed_scope === 'revoked' ||
    row.allowed_scope === 'restricted' ||
    row.allowed_scope === 'confidential'
  );
}

export function sanitizeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export async function mapWithConcurrency(items, concurrency, mapper) {
  if (items.length === 0) return [];

  const workerCount = Math.min(items.length, Math.max(1, Math.trunc(concurrency) || 1));
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;

  async function worker() {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
