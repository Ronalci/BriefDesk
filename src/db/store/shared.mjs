export function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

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
