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
