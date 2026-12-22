import { randomUUID } from 'node:crypto';
import { withImmediateTransaction } from '../db/schema.mjs';
import { readEvidenceFile } from '../db/vault.mjs';
import { higherTier, resolveEffectiveTier, tierToPriority } from '../shared/contact-tiers.mjs';
import { intersectAllowSets } from './feishu-notifier.mjs';

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DUE_SOON_MINUTES = 120;
const VALID_PRIORITIES = new Set(['high', 'normal', 'low', 's', 'a', 'b', 'c']);
const WORKDAY_NAMES = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

function safeParseJson(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeStringList(input) {
  if (input === undefined || input === null) return null;
  const arr = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : null;
  if (!arr) return null;
  // Preserve explicit empty allowlist [] as [] (deny-all), NOT null (unrestricted)!
  return [...new Set(arr.map((v) => String(v ?? '').trim()).filter(Boolean))];
}

function addCalendarDays({ year, month, day }, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function formatDateKey({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const TZ_FORMATTER_CACHE = new Map();
const MAX_TZ_CACHE_SIZE = 128;

function getTimeZoneFormatter(tz) {
  const candidate = String(tz || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  let cached = TZ_FORMATTER_CACHE.get(candidate);
  if (cached) return { tz: candidate, formatter: cached };
  try {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone: candidate,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    cached.format(0);
    if (TZ_FORMATTER_CACHE.size >= MAX_TZ_CACHE_SIZE) TZ_FORMATTER_CACHE.clear();
    TZ_FORMATTER_CACHE.set(candidate, cached);
    return { tz: candidate, formatter: cached };
  } catch {
    throw new Error(`invalid_timezone: ${candidate}`);
  }
}

function validateTimeZone(tz) {
  return getTimeZoneFormatter(tz).tz;
}

export function parseTimeOfDayMinutes(value) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new Error(`invalid_time_of_day: ${raw}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`invalid_time_of_day: ${raw}`);
  }
  return hour * 60 + minute;
}

function normalizeTimeOfDay(value) {
  const mins = parseTimeOfDayMinutes(value);
  if (mins === null) return null;
  const hh = String(Math.floor(mins / 60)).padStart(2, '0');
  const mm = String(mins % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Convert a UTC epoch millisecond timestamp into local wall-clock parts in an IANA timezone.
 */
export function getLocalTimeParts(nowMs = Date.now(), timezone = DEFAULT_TIMEZONE) {
  const { tz, formatter } = getTimeZoneFormatter(timezone);
  const parts = formatter.formatToParts(new Date(nowMs));
  const map = Object.create(null);
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const second = Number(map.second);
  const weekday = String(map.weekday || '');
  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    timezone: tz,
    year,
    month,
    day,
    dateKey,
    weekday,
    isWorkday: WORKDAY_NAMES.has(weekday),
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Convert local wall-clock date/time in an IANA timezone to UTC epoch ms (zero external deps).
 * Explicitly handles DST spring-forward missing local times by advancing to the next valid
 * local instant instead of jumping backwards by 1 hour.
 */
export function localDateTimeToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timezone = DEFAULT_TIMEZONE) {
  const tz = validateTimeZone(timezone);
  const targetUtcAsWall = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const toWall = (ms) => {
    const p = getLocalTimeParts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  };

  let guess = targetUtcAsWall;
  for (let i = 0; i < 3; i += 1) {
    const actualAsWall = toWall(guess);
    const diff = actualAsWall - targetUtcAsWall;
    if (diff === 0) return guess;
    guess -= diff;
  }

  // If the target wall-clock time fell inside a DST spring-forward gap (non-existent local time),
  // iterative subtraction oscillates around the gap (landing either before or past the transition).
  // Locate the exact first valid local instant whose wall-clock representation is >= targetUtcAsWall.
  const finalWall = toWall(guess);
  if (finalWall !== targetUtcAsWall) {
    let low = Math.floor(guess / 1000) * 1000;
    let high = low;
    if (finalWall < targetUtcAsWall) {
      high = low + 3_600_000;
      for (let step = 0; step < 4 && toWall(high) < targetUtcAsWall; step += 1) {
        high += 3_600_000;
      }
    } else {
      low = high - 3_600_000;
      for (let step = 0; step < 4 && toWall(low) >= targetUtcAsWall; step += 1) {
        low -= 3_600_000;
      }
    }
    if (toWall(low) < targetUtcAsWall && toWall(high) >= targetUtcAsWall) {
      while (high - low > 1000) {
        const mid = Math.floor((low + high) / 2000) * 1000;
        if (toWall(mid) >= targetUtcAsWall) {
          high = mid;
        } else {
          low = mid;
        }
      }
      return high;
    }
  }

  return guess;
}

/**
 * Evaluate whether local minutesOfDay falls inside [quietHoursStart, quietHoursEnd).
 * Supports overnight ranges such as 22:00 -> 08:00.
 */
export function isInQuietHours(minutesOfDay, quietHoursStart, quietHoursEnd) {
  const start = parseTimeOfDayMinutes(quietHoursStart);
  const end = parseTimeOfDayMinutes(quietHoursEnd);
  if (start === null || end === null || start === end) return false;
  if (start < end) {
    return minutesOfDay >= start && minutesOfDay < end;
  }
  // Overnight wrap (e.g. 22:00 - 08:00)
  return minutesOfDay >= start || minutesOfDay < end;
}

/**
 * Parse a work item deadline string into UTC ms and local dateKey.
 * Supports ISO timestamps, YYYY-MM-DD HH:MM, YYYY-MM-DD, and Chinese "今天/今日 HH:MM".
 */
export function parseDeadlineInfo(rawDeadline, nowMs = Date.now(), timezone = DEFAULT_TIMEZONE) {
  if (rawDeadline === undefined || rawDeadline === null) return null;
  if (typeof rawDeadline === 'number' && Number.isFinite(rawDeadline)) {
    const local = getLocalTimeParts(rawDeadline, timezone);
    return { deadlineMs: rawDeadline, dateKey: local.dateKey, hasTime: true, raw: String(rawDeadline) };
  }
  const str = String(rawDeadline).trim();
  if (!str) return null;

  // 1. ISO-8601 with explicit timezone offset or trailing Z
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const parsed = Date.parse(str.replace(' ', 'T'));
    if (Number.isFinite(parsed)) {
      const local = getLocalTimeParts(parsed, timezone);
      return { deadlineMs: parsed, dateKey: local.dateKey, hasTime: true, raw: str };
    }
  }

  // 2. Local date + time without offset: YYYY-MM-DD HH:MM or YYYY-MM-DDTHH:MM
  const localDateTimeMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (localDateTimeMatch) {
    const year = Number(localDateTimeMatch[1]);
    const month = Number(localDateTimeMatch[2]);
    const day = Number(localDateTimeMatch[3]);
    const hour = Number(localDateTimeMatch[4]);
    const minute = Number(localDateTimeMatch[5]);
    const second = Number(localDateTimeMatch[6] || 0);
    if (hour <= 23 && minute <= 59 && second <= 59) {
      const deadlineMs = localDateTimeToUtcMs({ year, month, day, hour, minute, second }, timezone);
      const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return { deadlineMs, dateKey, hasTime: true, raw: str };
    }
  }

  // 3. Date-only: YYYY-MM-DD
  const dateOnlyMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const deadlineMs = localDateTimeToUtcMs({ year, month, day, hour: 23, minute: 59, second: 59 }, timezone);
    return { deadlineMs, dateKey: str, hasTime: false, raw: str };
  }

  // 4. Chinese relative day + time: "今天/今日/明天/明日/后天 HH:MM" anchored to anchorMs (work item creation/evidence)
  const relativeTimeMatch = str.match(/^(今天|今日|明天|明日|后天)\s*(\d{1,2}):(\d{2})$/);
  if (relativeTimeMatch) {
    const dayWord = relativeTimeMatch[1];
    const hour = Number(relativeTimeMatch[2]);
    const minute = Number(relativeTimeMatch[3]);
    if (hour <= 23 && minute <= 59) {
      const deltaDays = dayWord === '后天' ? 2 : dayWord === '明天' || dayWord === '明日' ? 1 : 0;
      const anchorLocal = getLocalTimeParts(nowMs, timezone);
      const targetDay = deltaDays === 0 ? anchorLocal : addCalendarDays(anchorLocal, deltaDays);
      const deadlineMs = localDateTimeToUtcMs(
        { year: targetDay.year, month: targetDay.month, day: targetDay.day, hour, minute, second: 0 },
        timezone,
      );
      return { deadlineMs, dateKey: formatDateKey(targetDay), hasTime: true, raw: str };
    }
  }

  // 5. Chinese relative date-only: "今天/今日/明天/明日/后天" (+ optional 内/前/下班前)
  const relativeDateMatch = str.match(/^(今天|今日|明天|明日|后天)(?:内|前|下班前)?$/);
  if (relativeDateMatch) {
    const dayWord = relativeDateMatch[1];
    const deltaDays = dayWord === '后天' ? 2 : dayWord === '明天' || dayWord === '明日' ? 1 : 0;
    const anchorLocal = getLocalTimeParts(nowMs, timezone);
    const targetDay = deltaDays === 0 ? anchorLocal : addCalendarDays(anchorLocal, deltaDays);
    const deadlineMs = localDateTimeToUtcMs(
      { year: targetDay.year, month: targetDay.month, day: targetDay.day, hour: 23, minute: 59, second: 59 },
      timezone,
    );
    return { deadlineMs, dateKey: formatDateKey(targetDay), hasTime: false, raw: str };
  }

  return null;
}

/**
 * Ensure notification scheduling tables exist. Startup owns the core schema,
 * while this guard also supports isolated scheduler tests and callers.
 */
const schedulerSchemaDbs = new WeakSet();

export function ensureSchedulerSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new Error('sqlite_db_required');
  }
  if (schedulerSchemaDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_rule (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      recipient_open_id TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      daily_brief_time TEXT,
      workdays_only INTEGER NOT NULL DEFAULT 1,
      quiet_hours_start TEXT,
      quiet_hours_end TEXT,
      instant_priority_levels_json TEXT NOT NULL DEFAULT '["high"]',
      due_soon_minutes INTEGER NOT NULL DEFAULT 120,
      include_overdue INTEGER NOT NULL DEFAULT 1,
      dedupe_window_ms INTEGER NOT NULL DEFAULT 86400000,
      allowed_scopes_json TEXT,
      allowed_connection_ids_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notification_rule_enabled
      ON notification_rule(enabled, updated_at DESC);

    CREATE TABLE IF NOT EXISTS notification_pending_digest (
      rule_id TEXT NOT NULL,
      date_key TEXT NOT NULL,
      recipient_open_id TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (rule_id, date_key)
    );

    CREATE TABLE IF NOT EXISTS daily_brief_run (
      idempotency_key TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      date_key TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      generation_status TEXT NOT NULL CHECK (generation_status IN ('generated', 'failed')),
      scoped_connections INTEGER NOT NULL,
      coverage_gaps_json TEXT NOT NULL,
      delivery_block TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_daily_brief_run_generated
      ON daily_brief_run(recorded_at DESC);
  `);
  schedulerSchemaDbs.add(db);
}

export function listDailyBriefRuns(store, { limit = 30 } = {}) {
  ensureSchedulerSchema(store.db);
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 30)));
  const rows = store.db.prepare(
    `SELECT r.idempotency_key, r.rule_id, r.date_key, r.timezone, r.recorded_at, r.generation_status,
            r.scoped_connections, r.coverage_gaps_json, r.delivery_block,
            d.status AS delivery_status, d.attempts, d.updated_at AS delivery_updated_at,
            r.recorded_at AS sort_at
     FROM daily_brief_run r
     LEFT JOIN notification_delivery d ON d.idempotency_key = r.idempotency_key
     UNION ALL
     SELECT d.idempotency_key, substr(d.rule_key, 13), substr(d.idempotency_key, -10),
            NULL, d.created_at, 'unrecorded', NULL, NULL, NULL, d.status, d.attempts, d.updated_at, d.created_at
     FROM notification_delivery d
     WHERE d.rule_key LIKE 'daily_brief:%' AND d.idempotency_key LIKE 'sched:digest:%'
       AND NOT EXISTS (SELECT 1 FROM daily_brief_run r WHERE r.idempotency_key = d.idempotency_key)
     ORDER BY sort_at DESC, idempotency_key DESC LIMIT ?`,
  ).all(safeLimit);
  return rows.map((row) => {
    const gaps = safeParseJson(row.coverage_gaps_json, []);
    return {
      id: row.idempotency_key,
      ruleId: row.rule_id,
      dateKey: row.date_key,
      timezone: row.timezone,
      recordedAt: row.recorded_at,
      generationStatus: row.generation_status,
      coverage: row.generation_status === 'generated' ? { sourceCount: row.scoped_connections, gaps } : null,
      delivery: {
        status: row.delivery_status || (row.delivery_block ? 'blocked' : 'not_attempted'),
        attempts: row.attempts || 0,
        updatedAt: row.delivery_updated_at,
        reason: row.delivery_status ? null : row.delivery_block,
      },
    };
  });
}

function prepareDailyBriefRun(store, { idempotencyKey, rule, dateKey, coverage, recordedAt, generationStatus = 'generated' }) {
  const gaps = (coverage?.gaps ?? []).map(({ connectionId, channel, reason, lastSyncedAt }) => ({
    connectionId, channel, reason, lastSyncedAt,
  }));
  const gapJson = JSON.stringify(gaps);
  const sourceCount = coverage?.totalConnections ?? 0;
  store.db.prepare(
    `INSERT INTO daily_brief_run
     (idempotency_key, rule_id, date_key, timezone, recorded_at, generation_status, scoped_connections, coverage_gaps_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO UPDATE SET
       recorded_at = excluded.recorded_at, generation_status = excluded.generation_status,
       timezone = excluded.timezone, scoped_connections = excluded.scoped_connections,
       coverage_gaps_json = excluded.coverage_gaps_json, delivery_block = NULL
     WHERE daily_brief_run.generation_status = 'failed' AND excluded.generation_status = 'generated'`,
  ).run(idempotencyKey, rule.id, dateKey, rule.timezone, recordedAt, generationStatus, sourceCount, gapJson);
  return {
    // The notifier invokes this inside the transaction that claims the delivery, including retries.
    onClaim() {
      store.db.prepare(
        `UPDATE daily_brief_run SET recorded_at = ?, timezone = ?, scoped_connections = ?,
         coverage_gaps_json = ?, delivery_block = NULL WHERE idempotency_key = ?`,
      ).run(recordedAt, rule.timezone, sourceCount, gapJson, idempotencyKey);
    },
    block(reason) {
      store.db.prepare(
        `UPDATE daily_brief_run SET delivery_block = ?
         WHERE idempotency_key = ? AND delivery_block IS NOT ?
           AND NOT EXISTS (SELECT 1 FROM notification_delivery WHERE idempotency_key = ?)`,
      ).run(reason, idempotencyKey, reason, idempotencyKey);
    },
  };
}

function mapRuleRow(row) {
  if (!row) return null;
  const priorities = safeParseJson(row.instant_priority_levels_json, ['high']);
  return {
    id: row.id,
    enabled: Boolean(row.enabled),
    recipientOpenId: row.recipient_open_id,
    timezone: row.timezone || DEFAULT_TIMEZONE,
    dailyBriefTime: row.daily_brief_time || null,
    workdaysOnly: Boolean(row.workdays_only),
    quietHoursStart: row.quiet_hours_start || null,
    quietHoursEnd: row.quiet_hours_end || null,
    instantPriorityLevels: Array.isArray(priorities) ? priorities : ['high'],
    dueSoonMinutes: Number.isFinite(Number(row.due_soon_minutes)) ? Number(row.due_soon_minutes) : DEFAULT_DUE_SOON_MINUTES,
    includeOverdue: Boolean(row.include_overdue),
    dedupeWindowMs: Number.isFinite(Number(row.dedupe_window_ms)) ? Number(row.dedupe_window_ms) : DEFAULT_DEDUPE_WINDOW_MS,
    allowedScopes: safeParseJson(row.allowed_scopes_json, null),
    allowedConnectionIds: safeParseJson(row.allowed_connection_ids_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeRuleInput(input = {}) {
  const id = String(input.id || `nrule_${randomUUID().slice(0, 12)}`).trim();
  if (!id) throw new Error('rule_id_required');
  const recipientOpenId = String(input.recipientOpenId ?? input.recipient_open_id ?? '').trim();
  if (!recipientOpenId) throw new Error('recipient_open_id_required');

  const timezone = validateTimeZone(input.timezone || DEFAULT_TIMEZONE);
  const dailyBriefTime = normalizeTimeOfDay(input.dailyBriefTime ?? input.daily_brief_time ?? null);
  const quietHoursStart = normalizeTimeOfDay(input.quietHoursStart ?? input.quiet_hours_start ?? null);
  const quietHoursEnd = normalizeTimeOfDay(input.quietHoursEnd ?? input.quiet_hours_end ?? null);
  if ((quietHoursStart && !quietHoursEnd) || (!quietHoursStart && quietHoursEnd)) {
    throw new Error('quiet_hours_pair_required');
  }

  const rawPriorities = input.instantPriorityLevels ?? input.instant_priority_levels;
  let instantPriorityLevels;
  if (rawPriorities === undefined) {
    instantPriorityLevels = ['high'];
  } else if (Array.isArray(rawPriorities)) {
    instantPriorityLevels = [...new Set(rawPriorities.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))];
    for (const level of instantPriorityLevels) {
      if (!VALID_PRIORITIES.has(level)) {
        throw new Error(`invalid_priority_level: ${level}`);
      }
    }
  } else {
    throw new Error('invalid_instant_priority_levels');
  }

  const rawDueSoon = input.dueSoonMinutes ?? input.due_soon_minutes;
  const dueSoonMinutes = rawDueSoon === undefined || rawDueSoon === null ? DEFAULT_DUE_SOON_MINUTES : Number(rawDueSoon);
  if (!Number.isFinite(dueSoonMinutes) || dueSoonMinutes < 0) {
    throw new Error('invalid_due_soon_minutes');
  }

  const rawDedupe = input.dedupeWindowMs ?? input.dedupe_window_ms;
  const dedupeWindowMs = rawDedupe === undefined || rawDedupe === null ? DEFAULT_DEDUPE_WINDOW_MS : Number(rawDedupe);
  if (!Number.isFinite(dedupeWindowMs) || dedupeWindowMs < 0) {
    throw new Error('invalid_dedupe_window_ms');
  }

  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const workdaysOnly = input.workdaysOnly ?? input.workdays_only;
  const includeOverdue = input.includeOverdue ?? input.include_overdue;

  return {
    id,
    enabled,
    recipientOpenId,
    timezone,
    dailyBriefTime,
    workdaysOnly: workdaysOnly === undefined ? true : Boolean(workdaysOnly),
    quietHoursStart,
    quietHoursEnd,
    instantPriorityLevels,
    dueSoonMinutes: Math.round(dueSoonMinutes),
    includeOverdue: includeOverdue === undefined ? true : Boolean(includeOverdue),
    dedupeWindowMs: Math.round(dedupeWindowMs),
    allowedScopes: normalizeStringList(input.allowedScopes ?? input.allowed_scopes),
    allowedConnectionIds: normalizeStringList(input.allowedConnectionIds ?? input.allowed_connection_ids),
  };
}

export function listNotificationRules(store, { enabledOnly = false } = {}) {
  ensureSchedulerSchema(store.db);
  const rows = enabledOnly
    ? store.db
        .prepare(`SELECT * FROM notification_rule WHERE enabled = 1 ORDER BY created_at ASC, id ASC`)
        .all()
    : store.db
        .prepare(`SELECT * FROM notification_rule ORDER BY created_at ASC, id ASC`)
        .all();
  return rows.map(mapRuleRow);
}

export function upsertNotificationRule(store, ruleInput, { nowMs = Date.now() } = {}) {
  ensureSchedulerSchema(store.db);
  const normalized = normalizeRuleInput(ruleInput);
  const timestamp = new Date(nowMs).toISOString();

  return withImmediateTransaction(store.db, () => {
    store.db
      .prepare(
        `INSERT INTO notification_rule
         (id, enabled, recipient_open_id, timezone, daily_brief_time, workdays_only,
          quiet_hours_start, quiet_hours_end, instant_priority_levels_json,
          due_soon_minutes, include_overdue, dedupe_window_ms,
          allowed_scopes_json, allowed_connection_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           recipient_open_id = excluded.recipient_open_id,
           timezone = excluded.timezone,
           daily_brief_time = excluded.daily_brief_time,
           workdays_only = excluded.workdays_only,
           quiet_hours_start = excluded.quiet_hours_start,
           quiet_hours_end = excluded.quiet_hours_end,
           instant_priority_levels_json = excluded.instant_priority_levels_json,
           due_soon_minutes = excluded.due_soon_minutes,
           include_overdue = excluded.include_overdue,
           dedupe_window_ms = excluded.dedupe_window_ms,
           allowed_scopes_json = excluded.allowed_scopes_json,
           allowed_connection_ids_json = excluded.allowed_connection_ids_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalized.id,
        normalized.enabled ? 1 : 0,
        normalized.recipientOpenId,
        normalized.timezone,
        normalized.dailyBriefTime,
        normalized.workdaysOnly ? 1 : 0,
        normalized.quietHoursStart,
        normalized.quietHoursEnd,
        JSON.stringify(normalized.instantPriorityLevels),
        normalized.dueSoonMinutes,
        normalized.includeOverdue ? 1 : 0,
        normalized.dedupeWindowMs,
        normalized.allowedScopes ? JSON.stringify(normalized.allowedScopes) : null,
        normalized.allowedConnectionIds ? JSON.stringify(normalized.allowedConnectionIds) : null,
        timestamp,
        timestamp,
      );

    const row = store.db.prepare(`SELECT * FROM notification_rule WHERE id = ?`).get(normalized.id);
    return mapRuleRow(row);
  });
}

export function upsertNotificationRules(store, rulesInput, { nowMs = Date.now() } = {}) {
  const list = Array.isArray(rulesInput) ? rulesInput : [rulesInput];
  if (!list.length) {
    throw new Error('notification_rules_required');
  }
  ensureSchedulerSchema(store.db);
  return list.map((entry) => upsertNotificationRule(store, entry, { nowMs }));
}

function collectBlockedTokens(text, outSet) {
  if (!text) return;
  const raw = String(text).trim();
  if (raw.length >= 4) outSet.add(raw);
  for (const segment of raw.split(/[\r\n。！？；;!?]+/)) {
    const clean = segment.trim();
    if (clean.length >= 6) outSet.add(clean);
  }
  for (const token of raw.match(/[A-Z0-9_]{8,}/g) || []) {
    outSet.add(token);
  }
}

function redactBlockedText(text, blockedFragments, fallback = '') {
  let result = String(text || '');
  const sorted = [...blockedFragments].sort((a, b) => b.length - a.length);
  let redactedAny = false;
  for (const fragment of sorted) {
    if (fragment && result.includes(fragment)) {
      result = result.split(fragment).join('');
      redactedAny = true;
    }
  }
  result = result.replace(/\s+/g, ' ').replace(/^[，,、；;：:\s]+|[，,、；;：:\s]+$/g, '').trim();
  if (!result || (redactedAny && result.length < 4)) return fallback;
  return result;
}

function resolveEffectivePolicy(rule, notifierPolicy = null) {
  const policyScopesSet = notifierPolicy && notifierPolicy.allowedScopes !== null && notifierPolicy.allowedScopes !== undefined
    ? new Set(notifierPolicy.allowedScopes)
    : null;
  const policyConnsSet = notifierPolicy && notifierPolicy.allowedConnectionIds !== null && notifierPolicy.allowedConnectionIds !== undefined
    ? new Set(notifierPolicy.allowedConnectionIds)
    : null;
  const ruleScopesSet = rule.allowedScopes !== null && rule.allowedScopes !== undefined
    ? new Set(rule.allowedScopes)
    : null;
  const ruleConnsSet = rule.allowedConnectionIds !== null && rule.allowedConnectionIds !== undefined
    ? new Set(rule.allowedConnectionIds)
    : null;

  const effectiveScopesSet = intersectAllowSets(policyScopesSet, ruleScopesSet);
  const effectiveConnsSet = intersectAllowSets(policyConnsSet, ruleConnsSet);
  const approvedOpenIdsSet = notifierPolicy && notifierPolicy.approvedOpenIds !== null && notifierPolicy.approvedOpenIds !== undefined
    ? new Set(notifierPolicy.approvedOpenIds)
    : null;

  return {
    policyScopesSet,
    effectiveScopesSet,
    effectiveConnsSet,
    effectiveScopesList: effectiveScopesSet !== null ? [...effectiveScopesSet] : null,
    effectiveConnsList: effectiveConnsSet !== null ? [...effectiveConnsSet] : null,
    approvedOpenIdsSet,
  };
}

async function loadActiveWorkItemsForRule(store, rule, effectivePolicy = null) {
  const policy = effectivePolicy || resolveEffectivePolicy(rule, null);
  const { policyScopesSet, effectiveScopesSet: scopesSet, effectiveConnsSet: connsSet } = policy;

  // Empty allowlist = strict deny-all!
  if ((scopesSet !== null && scopesSet.size === 0) || (connsSet !== null && connsSet.size === 0)) {
    return [];
  }

  const rows = store.db
    .prepare(
      `SELECT wi.*, p.display_name AS person_name, p.priority AS person_priority,
              p.tier AS person_tier, p.tier_source AS person_tier_source,
              pr.name AS project_name
       FROM work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.status NOT IN ('completed', 'muted')
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    )
    .all();

  const evidenceStmt = store.db.prepare(
    `SELECT e.quote, sv.id AS source_version_id, sv.connection_id, sv.file_path, sv.content_hash,
            sv.allowed_scope, sv.retracted, sv.occurred_at, c.status AS connection_status
     FROM evidence e
     JOIN source_version sv ON sv.id = e.source_version_id
     JOIN connection c ON c.id = sv.connection_id
     WHERE e.work_item_id = ?`,
  );

  const latestRunStmt = store.db.prepare(
    `SELECT evidence_versions_json, allowed_source_ids_json
     FROM judgment_run
     WHERE work_item_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
  );

  const svLookupStmt = store.db.prepare(
    `SELECT sv.id AS source_version_id, sv.connection_id, sv.file_path, sv.content_hash,
            sv.allowed_scope, sv.retracted, sv.occurred_at, c.status AS connection_status
     FROM source_version sv
     JOIN connection c ON c.id = sv.connection_id
     WHERE sv.id = ?`,
  );

  async function evaluateSource(ev, blockedFragments) {
    const isRevoked =
      !ev ||
      ev.connection_status === 'revoked' ||
      ev.allowed_scope === 'revoked' ||
      Boolean(ev.retracted);
    // Restricted/confidential scopes are NEVER allowed unless instance notifier policy explicitly approves them
    const isRestricted =
      Boolean(ev) &&
      (ev.allowed_scope === 'restricted' || ev.allowed_scope === 'confidential') &&
      (!policyScopesSet || !policyScopesSet.has(ev.allowed_scope) || (scopesSet && !scopesSet.has(ev.allowed_scope)));
    const outOfScope = Boolean(scopesSet && (!ev || !scopesSet.has(ev.allowed_scope)));
    const outOfConn = Boolean(connsSet && (!ev || !connsSet.has(ev.connection_id)));

    if (!isRevoked && !isRestricted && !outOfScope && !outOfConn) {
      return true;
    }

    // Any unauthorized input switches safeTitle/safeNextStep to static placeholders,
    // so vault disk reads for redaction tokens are unnecessary here.
    collectBlockedTokens(ev?.quote, blockedFragments);
    return false;
  }

  const participantTierStmt = store.db.prepare(
    `SELECT p.priority, p.tier, p.tier_source
     FROM work_item_participant wip
     JOIN person p ON p.id = wip.person_id
     WHERE wip.work_item_id = ? AND wip.is_removed = 0 AND p.merged_into IS NULL`,
  );

  const eligible = [];
  for (const row of rows) {
    const evRows = evidenceStmt.all(row.id);
    const blockedFragments = new Set();
    let authorizedCount = 0;
    let blockedCount = 0;
    const seenSvIds = new Set();
    let latestEvidenceOccurredMs = null;

    for (const ev of evRows) {
      seenSvIds.add(ev.source_version_id);
      const occMs = Date.parse(ev.occurred_at);
      if (Number.isFinite(occMs) && (latestEvidenceOccurredMs === null || occMs > latestEvidenceOccurredMs)) {
        latestEvidenceOccurredMs = occMs;
      }
      const ok = await evaluateSource(ev, blockedFragments);
      if (ok) {
        authorizedCount += 1;
      } else {
        blockedCount += 1;
      }
    }

    // Also inspect latest judgment_run inputs so mixed-source items with unauthorized judgment inputs
    // are caught even if those unauthorized sources were omitted from final citations.
    const latestRun = latestRunStmt.get(row.id);
    if (latestRun) {
      const runIds = new Set();
      for (const rev of safeParseJson(latestRun.evidence_versions_json, []) || []) {
        if (rev?.id) runIds.add(String(rev.id));
      }
      for (const sid of safeParseJson(latestRun.allowed_source_ids_json, []) || []) {
        if (sid) runIds.add(String(sid));
      }
      for (const svId of runIds) {
        if (seenSvIds.has(svId)) continue;
        seenSvIds.add(svId);
        const svRow = svLookupStmt.get(svId);
        const ok = await evaluateSource(svRow, blockedFragments);
        if (!ok) {
          blockedCount += 1;
        }
      }
    }

    const totalSources = seenSvIds.size;

    // If explicit connection/scope allowlist is active, skip items with zero matching authorized sources
    if ((connsSet !== null || scopesSet !== null) && authorizedCount === 0) {
      continue;
    }

    const allSourcesBlocked = totalSources > 0 && authorizedCount === 0;
    const hasUnauthorizedInput = blockedCount > 0;
    const candidate = safeParseJson(row.candidate_json, {}) || {};

    // For mixed-source items with ANY unauthorized input (or all-blocked items), NEVER include
    // LLM-rewritten title/summary/nextStep in Feishu preview — use generic safe reminder only.
    const safeTitle = hasUnauthorizedInput
      ? '有事项待核实（含受限来源）'
      : redactBlockedText(row.title, blockedFragments, '有事项待核实');
    const safeNextStep = hasUnauthorizedInput
      ? '该事项涉及未授权或受限来源，请打开私有实例完成鉴权后查看详情。'
      : redactBlockedText(candidate.nextStep || row.summary || row.title, blockedFragments, '请打开私有实例查看详情。');

    const createdMs = Date.parse(row.created_at);
    const deadlineAnchorMs =
      latestEvidenceOccurredMs !== null
        ? latestEvidenceOccurredMs
        : Number.isFinite(createdMs)
          ? createdMs
          : null;

    let resolvedTier = row.person_id
      ? resolveEffectiveTier({
          tier: row.person_tier,
          tier_source: row.person_tier_source,
          priority: row.person_priority,
        })
      : 'B';
    try {
      for (const part of participantTierStmt.all(row.id)) {
        resolvedTier = higherTier(resolvedTier, resolveEffectiveTier(part));
      }
    } catch {
      // participant table may not exist in legacy test fixtures
    }
    const mappedPersonPriority = tierToPriority(resolvedTier);

    eligible.push({
      id: row.id,
      status: row.status,
      title: safeTitle,
      rawTitle: row.title,
      summary: hasUnauthorizedInput ? safeNextStep : redactBlockedText(row.summary, blockedFragments, safeNextStep),
      nextStep: safeNextStep,
      personId: row.person_id || null,
      personName: hasUnauthorizedInput ? null : (row.person_name || candidate.person || null),
      personTier: resolvedTier,
      personPriority: String(row.person_priority || mappedPersonPriority || 'normal').toLowerCase(),
      projectId: row.project_id || null,
      projectName: hasUnauthorizedInput ? null : (row.project_name || candidate.project || null),
      candidate,
      effectivePriority: String(candidate.priority || mappedPersonPriority || row.person_priority || 'normal').toLowerCase(),
      allSourcesBlocked,
      hasUnauthorizedInput,
      authorizedEvidenceCount: authorizedCount,
      blockedEvidenceCount: blockedCount,
      deadlineAnchorMs,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  return eligible;
}

/**
 * Inspect connection sync health and coverage gaps so digests distinguish
 * "本轮无新事项" from "某来源未同步成功".
 */
export function inspectCoverageGaps(store, { allowedConnectionIds = null, nowMs = Date.now() } = {}) {
  const connections = store.listConnections(nowMs);
  // Preserve explicit empty allowlist [] as empty Set (deny-all, 0 connections scoped)
  const allowSet = allowedConnectionIds !== null && allowedConnectionIds !== undefined
    ? new Set(allowedConnectionIds)
    : null;
  const scoped = connections.filter((conn) =>
    conn.status !== 'paused' && (allowSet === null || allowSet.has(conn.id)));

  const gaps = [];
  for (const conn of scoped) {
    let reason = null;
    if (conn.status === 'revoked') {
      reason = '授权已撤销';
    } else if (conn.status === 'error') {
      reason = '同步失败';
    } else if (conn.credentialStatus && conn.credentialStatus !== 'active') {
      reason = `凭证状态异常(${conn.credentialStatus})`;
    } else if (conn.coverageStatus === 'gap') {
      reason = '覆盖存在缺口(gap)';
    } else if (conn.coverageStatus === 'partial') {
      reason = '仅部分同步(partial)';
    } else if (conn.coverageStatus === 'pending' && !conn.lastSyncedAt) {
      reason = '尚未同步成功';
    }

    if (reason) {
      gaps.push({
        connectionId: conn.id,
        channel: conn.channel,
        displayName: conn.displayName || conn.id,
        status: conn.status,
        coverageStatus: conn.coverageStatus,
        lastSyncedAt: conn.lastSyncedAt || null,
        reason,
      });
    }
  }

  return {
    totalConnections: scoped.length,
    healthyConnections: scoped.length - gaps.length,
    hasCoverageGap: gaps.length > 0,
    gaps,
  };
}

function classifyDigestGroups(items, { nowMs, timezone, localDateKey }) {
  const pendingAction = [];
  const dueToday = [];
  const pendingConfirmation = [];

  for (const item of items) {
    const deadlineRaw = item.candidate?.customerDeadline ?? item.candidate?.dueAt ?? null;
    const anchorMs = item.deadlineAnchorMs ?? nowMs;
    const deadlineInfo = parseDeadlineInfo(deadlineRaw, anchorMs, timezone);
    const isOverdue = Boolean(
      deadlineInfo &&
        ((deadlineInfo.hasTime && deadlineInfo.deadlineMs < nowMs) ||
          (!deadlineInfo.hasTime && deadlineInfo.dateKey < localDateKey)),
    );
    const isDueToday = Boolean(deadlineInfo && (deadlineInfo.dateKey === localDateKey || isOverdue));

    const entry = {
      id: item.id,
      title: item.title,
      status: item.status,
      personName: item.personName,
      projectName: item.projectName,
      priority: item.effectivePriority,
      deadline: item.hasUnauthorizedInput ? null : deadlineRaw,
      isOverdue,
      isDueToday,
      nextStep: item.nextStep,
      hasUnauthorizedInput: Boolean(item.hasUnauthorizedInput),
    };

    if (item.status === 'pending_verification' || item.status === 'stale') {
      pendingConfirmation.push(entry);
      if (isDueToday) {
        dueToday.push(entry);
      }
    } else if (isDueToday) {
      dueToday.push(entry);
    } else {
      pendingAction.push(entry);
    }
  }

  return { pendingAction, dueToday, pendingConfirmation };
}

function buildDailyBriefContent({ dateKey, groups, coverage }) {
  const { pendingAction, dueToday, pendingConfirmation } = groups;
  const totalItems = pendingAction.length + dueToday.length + pendingConfirmation.length;
  const gapNames = coverage.gaps.map((g) => `${g.displayName}(${g.reason})`).join('、');
  const title = `每日工作简报 (${dateKey})`;

  const lines = [`每日工作简报 · ${dateKey}`];
  let bodyPreview;

  if (totalItems === 0) {
    if (coverage.hasCoverageGap) {
      bodyPreview = `暂未发现新事项，但以下来源未同步成功：${gapNames}，可能存在遗漏。`;
      lines.push('【异常提示】当前暂未生成新事项，但以下来源未同步成功，可能存在遗漏：');
      for (const gap of coverage.gaps) {
        lines.push(`- ${gap.displayName}：${gap.reason}`);
      }
    } else {
      bodyPreview = '本轮无新事项（待我处理 0 / 今日到期 0 / 待确认 0），已接入来源同步正常。';
      lines.push('本轮无新事项（待我处理 0 / 今日到期 0 / 待确认 0）。');
      lines.push('【覆盖情况】所有已接入来源同步正常。');
    }
  } else {
    const countsPart = `待我处理 ${pendingAction.length} / 今日到期 ${dueToday.length} / 待确认 ${pendingConfirmation.length}`;
    const gapPart = coverage.hasCoverageGap ? `；来源未同步成功：${gapNames}` : '';
    const highlights = [...dueToday, ...pendingAction, ...pendingConfirmation]
      .slice(0, 2)
      .map((i) => i.title)
      .join('；');
    bodyPreview = `${countsPart}${gapPart}${highlights ? `；重点：${highlights}` : ''}`;

    lines.push(`【待我处理】(${pendingAction.length})`);
    for (const item of pendingAction.slice(0, 5)) {
      lines.push(`- ${item.title}`);
    }
    lines.push(`【今日到期】(${dueToday.length})`);
    for (const item of dueToday.slice(0, 5)) {
      lines.push(`- ${item.isOverdue ? '[已逾期] ' : ''}${item.title}${item.deadline ? ` (${item.deadline})` : ''}`);
    }
    lines.push(`【待确认】(${pendingConfirmation.length})`);
    for (const item of pendingConfirmation.slice(0, 5)) {
      lines.push(`- ${item.title}`);
    }
    if (coverage.hasCoverageGap) {
      lines.push(`【来源未同步成功提示】${gapNames}`);
    } else {
      lines.push('【覆盖情况】已接入来源覆盖完整。');
    }
  }

  return {
    title,
    bodyPreview,
    fullDigestText: lines.join('\n'),
    noNewItems: totalItems === 0 && !coverage.hasCoverageGap,
  };
}

function isAlreadyDeliveredWithinWindow(store, idempotencyKey, dedupeWindowMs, nowMs) {
  const existing = store.getNotificationByKey(idempotencyKey);
  if (!existing) return { deduped: false, existing: null };
  if (existing.status === 'delivered') {
    return { deduped: true, existing, reason: 'already_delivered' };
  }
  if (existing.status === 'unknown') {
    const createdMs = Date.parse(existing.createdAt);
    if (Number.isFinite(createdMs) && nowMs - createdMs <= dedupeWindowMs) {
      return { deduped: true, existing, reason: 'pending_unknown_within_dedupe_window' };
    }
  }
  return { deduped: false, existing };
}

function evaluateInstantTrigger(item, rule, { nowMs, local }) {
  const deadlineRaw = item.candidate?.customerDeadline ?? item.candidate?.dueAt ?? null;
  const anchorMs = item.deadlineAnchorMs ?? nowMs;
  const deadlineInfo = parseDeadlineInfo(deadlineRaw, anchorMs, rule.timezone);

  // Check overdue first (highest urgency)
  if (rule.includeOverdue && deadlineInfo) {
    const isOverdue = deadlineInfo.hasTime
      ? deadlineInfo.deadlineMs < nowMs
      : deadlineInfo.dateKey < local.dateKey;
    if (isOverdue) {
      return {
        triggerReason: 'overdue',
        triggerLabel: '已逾期',
        deadline: item.hasUnauthorizedInput ? null : deadlineRaw,
        bodyPreview: item.hasUnauthorizedInput
          ? item.nextStep
          : `已逾期（${deadlineRaw}）：${item.nextStep}`,
      };
    }
  }

  // Check due soon within rule.dueSoonMinutes
  if (rule.dueSoonMinutes > 0 && deadlineInfo) {
    const msUntilDue = deadlineInfo.deadlineMs - nowMs;
    const windowMs = rule.dueSoonMinutes * 60 * 1000;
    if (msUntilDue >= 0 && msUntilDue <= windowMs) {
      const minsLeft = Math.max(1, Math.ceil(msUntilDue / 60_000));
      return {
        triggerReason: 'due_soon',
        triggerLabel: '临近到期',
        deadline: item.hasUnauthorizedInput ? null : deadlineRaw,
        bodyPreview: item.hasUnauthorizedInput
          ? item.nextStep
          : `临近到期（约 ${minsLeft} 分钟内，截止 ${deadlineRaw}）：${item.nextStep}`,
      };
    }
  }

  // Check priority / tier level match (supports legacy 'high'/'normal'/'low' and S/A/B/C tiers)
  const itemTierLower = item.personTier ? String(item.personTier).toLowerCase() : null;
  if (
    Array.isArray(rule.instantPriorityLevels) &&
    (rule.instantPriorityLevels.includes(item.effectivePriority) ||
      (itemTierLower && rule.instantPriorityLevels.includes(itemTierLower)))
  ) {
    return {
      triggerReason: 'high_priority',
      triggerLabel: item.personTier === 'S' ? 'S 级核心联系人事项' : '高优先级事项',
      deadline: item.hasUnauthorizedInput ? null : deadlineRaw,
      bodyPreview: item.hasUnauthorizedInput
        ? item.nextStep
        : `高优先级提醒：${item.nextStep}`,
    };
  }

  return null;
}

function buildDigestIdempotencyKey(ruleId, recipientOpenId, dateKey) {
  return `sched:digest:${ruleId}:${recipientOpenId}:${dateKey}`;
}

function buildInstantIdempotencyKey(ruleId, recipientOpenId, workItemId, triggerReason, dayBucket) {
  return `sched:instant:${ruleId}:${recipientOpenId}:${workItemId}:${triggerReason}:${dayBucket}`;
}

function recordPendingDigest(store, { ruleId, dateKey, recipientOpenId, scheduledAtIso, nowIso }) {
  store.db
    .prepare(
      `INSERT INTO notification_pending_digest (rule_id, date_key, recipient_open_id, scheduled_at, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rule_id, date_key) DO UPDATE SET
         recipient_open_id = excluded.recipient_open_id`,
    )
    .run(ruleId, dateKey, recipientOpenId, scheduledAtIso, nowIso);
}

function clearPendingDigest(store, ruleId, dateKey) {
  store.db
    .prepare(`DELETE FROM notification_pending_digest WHERE rule_id = ? AND date_key = ?`)
    .run(ruleId, dateKey);
}

function listPendingDigests(store, ruleId) {
  return store.db
    .prepare(
      `SELECT rule_id, date_key, recipient_open_id, scheduled_at, created_at
       FROM notification_pending_digest
       WHERE rule_id = ?
       ORDER BY date_key ASC`,
    )
    .all(ruleId);
}

function verifyLiveRuleBeforeSend(store, ruleId, { nowMs, overrideQuietHours, notifierPolicy }) {
  const row = store.db.prepare(`SELECT * FROM notification_rule WHERE id = ?`).get(ruleId);
  if (!row) return { ok: false, reason: 'rule_deleted' };
  const liveRule = mapRuleRow(row);
  if (!liveRule.enabled) return { ok: false, reason: 'rule_disabled' };
  const liveLocal = getLocalTimeParts(nowMs, liveRule.timezone);
  const liveQuiet =
    !overrideQuietHours && isInQuietHours(liveLocal.minutesOfDay, liveRule.quietHoursStart, liveRule.quietHoursEnd);
  if (liveQuiet) return { ok: false, reason: 'quiet_hours', liveRule, liveLocal };
  const livePolicy = resolveEffectivePolicy(liveRule, notifierPolicy);
  if (livePolicy.approvedOpenIdsSet !== null && !livePolicy.approvedOpenIdsSet.has(liveRule.recipientOpenId)) {
    return { ok: false, reason: 'recipient_not_approved', liveRule, liveLocal };
  }
  return { ok: true, liveRule, liveLocal, livePolicy };
}

/**
 * Evaluate enabled notification rules at `nowMs` and dispatch due daily briefs & instant reminders.
 */
export async function runNotificationSchedule({
  store,
  notifier = null,
  nowMs = Date.now(),
  now = null,
  dryRun = false,
  overrideQuietHours = false,
  ruleIds = null,
} = {}) {
  if (!store) throw new Error('store is required');
  ensureSchedulerSchema(store.db);

  const getCurrentMs = typeof now === 'function' ? now : () => nowMs;
  const notifierPolicy = typeof notifier?.getPolicy === 'function'
    ? notifier.getPolicy()
    : notifier && typeof notifier.getApprovedOpenIds === 'function'
      ? { approvedOpenIds: notifier.getApprovedOpenIds(), allowedScopes: null, allowedConnectionIds: null }
      : null;

  let rules = listNotificationRules(store, { enabledOnly: true });
  if (Array.isArray(ruleIds) && ruleIds.length > 0) {
    const filterSet = new Set(ruleIds.map((id) => String(id).trim()));
    rules = rules.filter((r) => filterSet.has(r.id));
  }

  const report = {
    nowIso: new Date(nowMs).toISOString(),
    dryRun: Boolean(dryRun),
    evaluatedRules: rules.length,
    digestsSent: [],
    remindersSent: [],
    skippedQuietHours: [],
    skippedDedupe: [],
    errors: [],
  };

  for (const rule of rules) {
    const local = getLocalTimeParts(nowMs, rule.timezone);
    const inQuietHours = !overrideQuietHours && isInQuietHours(local.minutesOfDay, rule.quietHoursStart, rule.quietHoursEnd);
    const effectivePolicy = resolveEffectivePolicy(rule, notifierPolicy);
    let loadError = null;
    const activeItems = await loadActiveWorkItemsForRule(store, rule, effectivePolicy).catch((error) => {
      loadError = error;
      return [];
    });

    // ── 1. Daily Brief Digest (including deferred overnight quiet-hours digests) ──
    if (rule.dailyBriefTime) {
      const briefTargetMinutes = parseTimeOfDayMinutes(rule.dailyBriefTime);
      const workdayOk = !rule.workdaysOnly || local.isWorkday;
      const reachedTime = briefTargetMinutes !== null && local.minutesOfDay >= briefTargetMinutes;

      const dueDigestDates = [];
      const seenDigestDates = new Set();

      // 1a. If currently inside quiet hours and today's brief is due, defer it cleanly for post-quiet delivery
      if (workdayOk && reachedTime && inQuietHours) {
        const idempotencyKey = buildDigestIdempotencyKey(rule.id, rule.recipientOpenId, local.dateKey);
        const alreadySent = isAlreadyDeliveredWithinWindow(store, idempotencyKey, rule.dedupeWindowMs, nowMs);
        if (!alreadySent.deduped) {
          if (!dryRun) {
            const targetH = Math.floor(briefTargetMinutes / 60);
            const targetM = briefTargetMinutes % 60;
            const scheduledUtc = localDateTimeToUtcMs(
              { year: local.year, month: local.month, day: local.day, hour: targetH, minute: targetM, second: 0 },
              rule.timezone,
            );
            recordPendingDigest(store, {
              ruleId: rule.id,
              dateKey: local.dateKey,
              recipientOpenId: rule.recipientOpenId,
              scheduledAtIso: new Date(scheduledUtc).toISOString(),
              nowIso: new Date(nowMs).toISOString(),
            });
          }
          report.skippedQuietHours.push({
            type: 'daily_brief',
            ruleId: rule.id,
            idempotencyKey,
            dateKey: local.dateKey,
            timezone: rule.timezone,
            quietHoursStart: rule.quietHoursStart,
            quietHoursEnd: rule.quietHoursEnd,
            deferred: true,
          });
        }
      }

      // 1b. When NOT in quiet hours, collect any tracked pending digests + overnight-missed brief + today's brief
      if (!inQuietHours) {
        const pendingRows = listPendingDigests(store, rule.id);
        const maxDeferAgeMs = Math.max(rule.dedupeWindowMs || DEFAULT_DEDUPE_WINDOW_MS, 36 * 60 * 60 * 1000);
        for (const pRow of pendingRows) {
          const schedMs = Date.parse(pRow.scheduled_at);
          if (Number.isFinite(schedMs) && nowMs - schedMs > maxDeferAgeMs) {
            if (!dryRun) clearPendingDigest(store, rule.id, pRow.date_key);
            continue;
          }
          if (!seenDigestDates.has(pRow.date_key)) {
            seenDigestDates.add(pRow.date_key);
            dueDigestDates.push({ dateKey: pRow.date_key, deferred: true });
          }
        }

        // Also handle overnight quiet hours where dailyBriefTime falls inside the late-night segment
        // (e.g. 23:00 inside 22:00-08:00) even if the worker wasn't running at 23:00 to record pending_digest.
        const qStart = parseTimeOfDayMinutes(rule.quietHoursStart);
        const qEnd = parseTimeOfDayMinutes(rule.quietHoursEnd);
        const briefInOvernightPreMidnight =
          briefTargetMinutes !== null &&
          qStart !== null &&
          qEnd !== null &&
          qStart > qEnd &&
          briefTargetMinutes >= qStart;
        if (briefInOvernightPreMidnight) {
          const prevDay = addCalendarDays(local, -1);
          const prevDateKey = formatDateKey(prevDay);
          const prevTargetUtc = localDateTimeToUtcMs(
            {
              year: prevDay.year,
              month: prevDay.month,
              day: prevDay.day,
              hour: Math.floor(briefTargetMinutes / 60),
              minute: briefTargetMinutes % 60,
              second: 0,
            },
            rule.timezone,
          );
          const prevLocal = getLocalTimeParts(prevTargetUtc, rule.timezone);
          const prevWorkdayOk = !rule.workdaysOnly || prevLocal.isWorkday;
          const withinWindow = nowMs >= prevTargetUtc && nowMs - prevTargetUtc <= Math.max(rule.dedupeWindowMs || DEFAULT_DEDUPE_WINDOW_MS, 24 * 60 * 60 * 1000);
          if (prevWorkdayOk && withinWindow && !seenDigestDates.has(prevDateKey)) {
            seenDigestDates.add(prevDateKey);
            dueDigestDates.push({ dateKey: prevDateKey, deferred: true });
          }
        }

        if (workdayOk && reachedTime && !seenDigestDates.has(local.dateKey)) {
          seenDigestDates.add(local.dateKey);
          dueDigestDates.push({ dateKey: local.dateKey, deferred: false });
        }
      }

      for (const { dateKey: targetDateKey, deferred } of dueDigestDates) {
        const idempotencyKey = buildDigestIdempotencyKey(rule.id, rule.recipientOpenId, targetDateKey);
        const dedupeCheck = isAlreadyDeliveredWithinWindow(store, idempotencyKey, rule.dedupeWindowMs, nowMs);
        if (dedupeCheck.deduped) {
          if (!dryRun && deferred) clearPendingDigest(store, rule.id, targetDateKey);
          report.skippedDedupe.push({
            type: 'daily_brief',
            ruleId: rule.id,
            idempotencyKey,
            dateKey: targetDateKey,
            reason: dedupeCheck.reason,
            existingDeliveryId: dedupeCheck.existing?.id || null,
          });
          continue;
        }

        let groups;
        let coverage;
        let digest;
        const recordedAt = new Date(getCurrentMs()).toISOString();
        try {
          if (loadError) throw loadError;
          groups = classifyDigestGroups(activeItems, {
            nowMs,
            timezone: rule.timezone,
            localDateKey: targetDateKey,
          });
          coverage = inspectCoverageGaps(store, {
            allowedConnectionIds: effectivePolicy.effectiveConnsList,
            nowMs,
          });
          digest = buildDailyBriefContent({ dateKey: targetDateKey, groups, coverage });
        } catch {
          if (!dryRun) {
            prepareDailyBriefRun(store, {
              idempotencyKey, rule, dateKey: targetDateKey, recordedAt, generationStatus: 'failed',
            });
          }
          report.errors.push({
            type: 'daily_brief', ruleId: rule.id, idempotencyKey, error: 'daily_brief_generation_failed',
          });
          continue;
        }

        if (dryRun) {
          report.digestsSent.push({
            dryRun: true,
            deferred,
            ruleId: rule.id,
            recipientOpenId: rule.recipientOpenId,
            idempotencyKey,
            dateKey: targetDateKey,
            title: digest.title,
            bodyPreview: digest.bodyPreview,
            fullDigestText: digest.fullDigestText,
            summary: {
              pendingAction: groups.pendingAction.length,
              dueToday: groups.dueToday.length,
              pendingConfirmation: groups.pendingConfirmation.length,
              noNewItems: digest.noNewItems,
              hasCoverageGap: coverage.hasCoverageGap,
              coverageGaps: coverage.gaps,
            },
            delivery: null,
          });
          continue;
        }

        const briefRun = prepareDailyBriefRun(store, {
          idempotencyKey, rule, dateKey: targetDateKey, coverage, recordedAt,
        });
        if (!notifier) {
          briefRun.block('notifier_not_configured');
          report.errors.push({
            type: 'daily_brief',
            ruleId: rule.id,
            idempotencyKey,
            error: 'notifier_not_configured',
          });
          continue;
        }

        // Re-check live clock & live rule state immediately before actual dispatch
        const liveNowMs = getCurrentMs();
        const liveCheck = verifyLiveRuleBeforeSend(store, rule.id, {
          nowMs: liveNowMs,
          overrideQuietHours,
          notifierPolicy,
        });
        if (!liveCheck.ok) {
          briefRun.block(liveCheck.reason);
          if (liveCheck.reason === 'quiet_hours') {
            report.skippedQuietHours.push({
              type: 'daily_brief',
              ruleId: rule.id,
              idempotencyKey,
              dateKey: targetDateKey,
              timezone: liveCheck.liveRule.timezone,
              quietHoursStart: liveCheck.liveRule.quietHoursStart,
              quietHoursEnd: liveCheck.liveRule.quietHoursEnd,
              deferred: true,
            });
          } else if (liveCheck.reason === 'recipient_not_approved') {
            report.errors.push({
              type: 'daily_brief',
              ruleId: rule.id,
              idempotencyKey,
              error: 'recipient_not_approved',
            });
          }
          continue;
        }

        // A rule edited during generation may have a different recipient or source scope.
        if (liveCheck.liveRule.updatedAt !== rule.updatedAt) {
          briefRun.block('rule_changed');
          continue;
        }
        try {
          const res = await notifier.send({
            idempotencyKey,
            recipientOpenId: liveCheck.liveRule.recipientOpenId,
            workItemId: null,
            onClaim: briefRun.onClaim,
            digestWorkItemIds: activeItems.map((i) => i.id),
            ruleKey: `daily_brief:${rule.id}`,
            title: digest.title,
            bodyPreview: digest.bodyPreview,
            allowedScopes: liveCheck.livePolicy.effectiveScopesList,
            allowedConnectionIds: liveCheck.livePolicy.effectiveConnsList,
            nowMs: liveNowMs,
          });
          if (res.idempotentReplay) {
            if (deferred) clearPendingDigest(store, rule.id, targetDateKey);
            report.skippedDedupe.push({
              type: 'daily_brief',
              ruleId: rule.id,
              idempotencyKey,
              dateKey: targetDateKey,
              reason: 'idempotent_replay',
              existingDeliveryId: res.delivery?.id || null,
            });
          } else if (res.ok) {
            if (deferred) clearPendingDigest(store, rule.id, targetDateKey);
            report.digestsSent.push({
              dryRun: false,
              deferred,
              ruleId: rule.id,
              recipientOpenId: liveCheck.liveRule.recipientOpenId,
              idempotencyKey,
              dateKey: targetDateKey,
              title: digest.title,
              bodyPreview: digest.bodyPreview,
              fullDigestText: digest.fullDigestText,
              summary: {
                pendingAction: groups.pendingAction.length,
                dueToday: groups.dueToday.length,
                pendingConfirmation: groups.pendingConfirmation.length,
                noNewItems: digest.noNewItems,
                hasCoverageGap: coverage.hasCoverageGap,
                coverageGaps: coverage.gaps,
              },
              delivery: res.delivery,
            });
          } else {
            if (!res.delivery) briefRun.block('dispatch_failed');
            report.errors.push({
              type: 'daily_brief',
              ruleId: rule.id,
              idempotencyKey,
              status: res.status,
              error: res.error || 'daily_brief_delivery_failed',
              delivery: res.delivery || null,
            });
          }
        } catch (error) {
          briefRun.block(error?.code === 'recipient_not_approved' ? 'recipient_not_approved' : 'dispatch_failed');
          report.errors.push({
            type: 'daily_brief',
            ruleId: rule.id,
            idempotencyKey,
            error: error?.code || (error instanceof Error ? error.message : String(error)),
          });
        }
      }
    }

    // ── 2. Instant Reminders ────────────────────────────────────────────────
    if (loadError) {
      report.errors.push({ type: 'instant_reminder', ruleId: rule.id, error: 'reminder_sources_unavailable' });
      continue;
    }
    for (const item of activeItems) {
      const trigger = evaluateInstantTrigger(item, rule, { nowMs, local });
      if (!trigger) continue;

      const dayBucket = local.dateKey;
      const idempotencyKey = buildInstantIdempotencyKey(
        rule.id,
        rule.recipientOpenId,
        item.id,
        trigger.triggerReason,
        dayBucket,
      );

      if (inQuietHours) {
        report.skippedQuietHours.push({
          type: 'instant_reminder',
          ruleId: rule.id,
          workItemId: item.id,
          triggerReason: trigger.triggerReason,
          idempotencyKey,
          timezone: rule.timezone,
          quietHoursStart: rule.quietHoursStart,
          quietHoursEnd: rule.quietHoursEnd,
        });
        continue;
      }

      const dedupeCheck = isAlreadyDeliveredWithinWindow(store, idempotencyKey, rule.dedupeWindowMs, nowMs);
      if (dedupeCheck.deduped) {
        report.skippedDedupe.push({
          type: 'instant_reminder',
          ruleId: rule.id,
          workItemId: item.id,
          triggerReason: trigger.triggerReason,
          idempotencyKey,
          reason: dedupeCheck.reason,
          existingDeliveryId: dedupeCheck.existing?.id || null,
        });
        continue;
      }

      if (dryRun) {
        report.remindersSent.push({
          dryRun: true,
          ruleId: rule.id,
          recipientOpenId: rule.recipientOpenId,
          workItemId: item.id,
          triggerReason: trigger.triggerReason,
          triggerLabel: trigger.triggerLabel,
          idempotencyKey,
          title: item.title,
          bodyPreview: trigger.bodyPreview,
          delivery: null,
        });
        continue;
      }

      if (!notifier) {
        report.errors.push({
          type: 'instant_reminder',
          ruleId: rule.id,
          workItemId: item.id,
          triggerReason: trigger.triggerReason,
          idempotencyKey,
          error: 'notifier_not_configured',
        });
        continue;
      }

      // Re-check live clock & live rule state immediately before actual dispatch
      const liveNowMs = getCurrentMs();
      const liveCheck = verifyLiveRuleBeforeSend(store, rule.id, {
        nowMs: liveNowMs,
        overrideQuietHours,
        notifierPolicy,
      });
      if (!liveCheck.ok) {
        if (liveCheck.reason === 'quiet_hours') {
          report.skippedQuietHours.push({
            type: 'instant_reminder',
            ruleId: rule.id,
            workItemId: item.id,
            triggerReason: trigger.triggerReason,
            idempotencyKey,
            timezone: liveCheck.liveRule.timezone,
            quietHoursStart: liveCheck.liveRule.quietHoursStart,
            quietHoursEnd: liveCheck.liveRule.quietHoursEnd,
          });
        } else if (liveCheck.reason === 'recipient_not_approved') {
          report.errors.push({
            type: 'instant_reminder',
            ruleId: rule.id,
            workItemId: item.id,
            triggerReason: trigger.triggerReason,
            idempotencyKey,
            error: 'recipient_not_approved',
          });
        }
        continue;
      }

      try {
        const res = await notifier.send({
          idempotencyKey,
          recipientOpenId: liveCheck.liveRule.recipientOpenId,
          workItemId: item.id,
          ruleKey: `instant:${rule.id}:${trigger.triggerReason}`,
          title: item.title,
          bodyPreview: trigger.bodyPreview,
          allowedScopes: liveCheck.livePolicy.effectiveScopesList,
          allowedConnectionIds: liveCheck.livePolicy.effectiveConnsList,
          strictMixedRedaction: true,
          nowMs: liveNowMs,
        });

        if (res.idempotentReplay) {
          report.skippedDedupe.push({
            type: 'instant_reminder',
            ruleId: rule.id,
            workItemId: item.id,
            triggerReason: trigger.triggerReason,
            idempotencyKey,
            reason: 'idempotent_replay',
            existingDeliveryId: res.delivery?.id || null,
          });
        } else if (res.ok) {
          report.remindersSent.push({
            dryRun: false,
            ruleId: rule.id,
            recipientOpenId: liveCheck.liveRule.recipientOpenId,
            workItemId: item.id,
            triggerReason: trigger.triggerReason,
            triggerLabel: trigger.triggerLabel,
            idempotencyKey,
            title: res.delivery?.title || item.title,
            bodyPreview: res.delivery?.bodyPreview || trigger.bodyPreview,
            delivery: res.delivery,
          });
        } else {
          report.errors.push({
            type: 'instant_reminder',
            ruleId: rule.id,
            workItemId: item.id,
            triggerReason: trigger.triggerReason,
            idempotencyKey,
            status: res.status,
            error: res.error || 'instant_reminder_delivery_failed',
            delivery: res.delivery || null,
          });
        }
      } catch (error) {
        report.errors.push({
          type: 'instant_reminder',
          ruleId: rule.id,
          workItemId: item.id,
          triggerReason: trigger.triggerReason,
          idempotencyKey,
          error: error?.code || (error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }

  return report;
}
