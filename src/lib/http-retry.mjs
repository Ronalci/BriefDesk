export function parseRetryAfterMs(headerVal, { nowMs = Date.now(), maxMs = 15_000 } = {}) {
  if (headerVal === undefined || headerVal === null || headerVal === '') return null;
  const trimmed = String(headerVal).trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(maxMs, secs * 1000);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta > 0) return Math.min(maxMs, delta);
  }
  return null;
}

export function computeRetryDelayMs({
  attempt = 0,
  retryAfterMs = null,
  baseMs = 500,
  maxMs = 10_000,
  jitter = true,
} = {}) {
  const raw = retryAfterMs !== null && retryAfterMs !== undefined
    ? Math.min(maxMs, Math.max(0, Number(retryAfterMs) || 0))
    : Math.min(maxMs, baseMs * (2 ** Math.max(0, attempt)));
  if (!jitter || raw <= 0) return Math.round(raw);
  return Math.round(raw * (0.5 + Math.random() * 0.5));
}
