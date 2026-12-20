import { prepareCached, withImmediateTransaction } from './schema.mjs';

export const DEFAULT_SYNC_INTERVAL_MS = 300_000; // 5 minutes
export const MIN_SYNC_INTERVAL_MS = 10_000; // 10 seconds
export const MAX_SYNC_INTERVAL_MS = 86_400_000; // 24 hours

export const SYNC_INTERVAL_PRESETS = [
  { value: 60_000, label: '每 1 分钟' },
  { value: 300_000, label: '每 5 分钟' },
  { value: 900_000, label: '每 15 分钟' },
  { value: 1_800_000, label: '每 30 分钟' },
  { value: 3_600_000, label: '每 1 小时' },
  { value: 0, label: '仅手动同步' },
];

const SYNC_POLICY_KEY = 'sync_policy';
const WORKER_HEARTBEAT_KEY = 'worker_heartbeat';
const DEFAULT_WORKER_STALE_MS = 45_000;
const ensuredDbs = new WeakSet();

export function ensureAppSettingsTable(db) {
  if (!db || ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensuredDbs.add(db);
}

export function normalizeSyncIntervalMs(rawValue, { allowNull = false } = {}) {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    if (allowNull) return null;
    throw new Error('invalid_sync_interval');
  }
  if (rawValue === 'manual' || rawValue === 0 || rawValue === '0') {
    return 0;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < MIN_SYNC_INTERVAL_MS || num > MAX_SYNC_INTERVAL_MS) {
    throw new Error('invalid_sync_interval');
  }
  return num;
}

function resolveFallbackIntervalMs(fallbackIntervalMs) {
  const envVal = Number(fallbackIntervalMs ?? process.env.BRIEFDESK_SYNC_INTERVAL_MS);
  if (Number.isFinite(envVal) && envVal >= MIN_SYNC_INTERVAL_MS && envVal <= MAX_SYNC_INTERVAL_MS) {
    return Math.round(envVal);
  }
  return DEFAULT_SYNC_INTERVAL_MS;
}

export function getSyncSettings(db, { fallbackIntervalMs = null } = {}) {
  const fallback = resolveFallbackIntervalMs(fallbackIntervalMs);
  let row = null;
  try {
    ensureAppSettingsTable(db);
    row = prepareCached(
      db,
      `SELECT value_json, updated_at FROM app_settings WHERE key = ?`,
    ).get(SYNC_POLICY_KEY);
  } catch {
    row = null;
  }

  let parsed = null;
  if (row?.value_json) {
    try {
      parsed = JSON.parse(row.value_json);
    } catch {
      parsed = null;
    }
  }

  const enabled = typeof parsed?.enabled === 'boolean' ? parsed.enabled : true;
  let defaultIntervalMs = fallback;
  if (parsed && Object.hasOwn(parsed, 'defaultIntervalMs')) {
    try {
      defaultIntervalMs = normalizeSyncIntervalMs(parsed.defaultIntervalMs, { allowNull: false });
    } catch {
      defaultIntervalMs = fallback;
    }
  }

  return {
    enabled,
    defaultIntervalMs,
    updatedAt: row?.updated_at || null,
    minIntervalMs: MIN_SYNC_INTERVAL_MS,
    maxIntervalMs: MAX_SYNC_INTERVAL_MS,
    presets: SYNC_INTERVAL_PRESETS,
  };
}

export function saveSyncSettings(db, { enabled, defaultIntervalMs, nowMs = Date.now() } = {}) {
  ensureAppSettingsTable(db);
  const current = getSyncSettings(db);
  const nextEnabled = enabled !== undefined ? Boolean(enabled) : current.enabled;
  const nextIntervalMs =
    defaultIntervalMs !== undefined
      ? normalizeSyncIntervalMs(defaultIntervalMs, { allowNull: false })
      : current.defaultIntervalMs;
  const updatedAt = new Date(nowMs).toISOString();
  const payload = JSON.stringify({
    enabled: nextEnabled,
    defaultIntervalMs: nextIntervalMs,
  });

  withImmediateTransaction(db, () => {
    prepareCached(
      db,
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(SYNC_POLICY_KEY, payload, updatedAt);
  });

  return getSyncSettings(db);
}

export function resolveConnectionSyncSchedule(conn, globalSettings, nowMs = Date.now(), lastAttemptMs = null) {
  const paused = conn?.status === 'paused';
  const revoked = conn?.status === 'revoked';
  const rawCustom = conn?.scope?.syncIntervalMs;
  let mode = 'inherit';
  let intervalMs = null;

  if (rawCustom !== undefined && rawCustom !== null) {
    const parsed = Number(rawCustom);
    if (parsed === 0) {
      mode = 'manual';
      intervalMs = 0;
    } else if (Number.isFinite(parsed) && parsed >= MIN_SYNC_INTERVAL_MS && parsed <= MAX_SYNC_INTERVAL_MS) {
      mode = 'custom';
      intervalMs = Math.round(parsed);
    }
  }

  const globalEnabled = globalSettings?.enabled !== false;
  const globalInterval = Number(globalSettings?.defaultIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS);
  const effectiveIntervalMs =
    mode === 'manual' ? 0 : mode === 'custom' ? intervalMs : globalInterval;

  const autoSyncActive = !paused && !revoked && globalEnabled && effectiveIntervalMs > 0;
  const parsedLastSynced = conn?.lastSyncedAt ? Date.parse(conn.lastSyncedAt) : NaN;
  const effectiveLastMs = Math.max(
    Number.isFinite(parsedLastSynced) ? parsedLastSynced : 0,
    Number.isFinite(lastAttemptMs) ? lastAttemptMs : 0,
  );

  let due = false;
  let nextSyncDueAt = null;
  if (autoSyncActive) {
    if (!effectiveLastMs) {
      due = true;
      nextSyncDueAt = new Date(nowMs).toISOString();
    } else {
      const nextMs = effectiveLastMs + effectiveIntervalMs;
      due = nowMs >= nextMs;
      nextSyncDueAt = new Date(nextMs).toISOString();
    }
  }

  return {
    mode,
    intervalMs,
    effectiveIntervalMs,
    globalEnabled,
    paused,
    autoSyncActive,
    due,
    nextSyncDueAt,
  };
}

export function recordWorkerHeartbeat(
  db,
  { workerId = 'worker', pollIntervalMs = 2_000, nowMs = Date.now() } = {},
) {
  ensureAppSettingsTable(db);
  const nowIso = new Date(nowMs).toISOString();
  const payload = JSON.stringify({
    workerId: String(workerId || 'worker'),
    pollIntervalMs: Number.isFinite(Number(pollIntervalMs)) ? Math.max(250, Math.round(Number(pollIntervalMs))) : 2_000,
    lastBeatAt: nowIso,
    stopped: false,
  });
  withImmediateTransaction(db, () => {
    prepareCached(
      db,
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(WORKER_HEARTBEAT_KEY, payload, nowIso);
  });
  return { running: true, lastHeartbeatAt: nowIso };
}

export function clearWorkerHeartbeat(db, { nowMs = Date.now() } = {}) {
  ensureAppSettingsTable(db);
  const nowIso = new Date(nowMs).toISOString();
  const payload = JSON.stringify({
    lastBeatAt: nowIso,
    stopped: true,
  });
  withImmediateTransaction(db, () => {
    prepareCached(
      db,
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(WORKER_HEARTBEAT_KEY, payload, nowIso);
  });
  return { running: false, lastHeartbeatAt: nowIso };
}

export function getWorkerStatus(
  db,
  { nowMs = Date.now(), staleThresholdMs = DEFAULT_WORKER_STALE_MS } = {},
) {
  let row = null;
  try {
    ensureAppSettingsTable(db);
    row = prepareCached(
      db,
      `SELECT value_json, updated_at FROM app_settings WHERE key = ?`,
    ).get(WORKER_HEARTBEAT_KEY);
  } catch {
    return { running: false, lastHeartbeatAt: null };
  }
  if (!row?.value_json) {
    return { running: false, lastHeartbeatAt: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return { running: false, lastHeartbeatAt: null };
  }
  const lastBeatAt = typeof parsed?.lastBeatAt === 'string' ? parsed.lastBeatAt : row.updated_at || null;
  if (parsed?.stopped === true || !lastBeatAt) {
    return { running: false, lastHeartbeatAt: lastBeatAt };
  }
  const beatMs = Date.parse(lastBeatAt);
  if (!Number.isFinite(beatMs)) {
    return { running: false, lastHeartbeatAt: null };
  }
  const pollMs = Number(parsed?.pollIntervalMs || 2_000);
  const threshold = Math.max(
    Number.isFinite(staleThresholdMs) ? staleThresholdMs : DEFAULT_WORKER_STALE_MS,
    Number.isFinite(pollMs) ? pollMs * 6 : DEFAULT_WORKER_STALE_MS,
  );
  const ageMs = Math.max(0, nowMs - beatMs);
  return {
    running: ageMs <= threshold,
    lastHeartbeatAt: lastBeatAt,
  };
}
