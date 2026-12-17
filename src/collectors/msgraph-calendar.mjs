import { createHash } from 'node:crypto';
import { EVIDENCE_READ_CONCURRENCY, mapWithConcurrency } from '../db/store/shared.mjs';
import { readEvidenceFile } from '../db/vault.mjs';
import { getLocalTimeParts, localDateTimeToUtcMs } from '../notify/scheduler.mjs';

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const FIELDS = 'id,subject,start,end,isAllDay,isCancelled,isOnlineMeeting,sensitivity,organizer,attendees,responseStatus,webLink';
const GRAPH_HOSTS = new Set(['graph.microsoft.com', 'graph.microsoft.us', 'dod-graph.microsoft.us', 'microsoftgraph.chinacloudapi.cn']);
const OUTLOOK_HOSTS = new Set(['outlook.office.com', 'outlook.office365.com', 'outlook.live.com', 'outlook.office365.us', 'outlook.office365.cn']);
const GENERIC_SUBJECTS = new Set(['会议', '例会', '周会', '电话会议', '客户跟进', 'meeting', 'weekly meeting', 'weekly sync', 'follow up', 'touch base', 'catch up']);

function calendarConfig(scope) {
  if (scope?.calendar?.enabled !== true) return null;
  return { timezone: scope.calendar.timezone || DEFAULT_TIMEZONE, userId: scope.userId || 'me' };
}

function todayWindow(nowMs, timezone) {
  const today = getLocalTimeParts(nowMs, timezone);
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return {
    dateKey: today.dateKey,
    startMs: localDateTimeToUtcMs({ year: today.year, month: today.month, day: today.day }, timezone),
    endMs: localDateTimeToUtcMs({ year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate() }, timezone),
  };
}

function readCalendarAccess(store, connectionId, nowMs) {
  const conn = store.db.prepare('SELECT * FROM connection WHERE id = ?').get(connectionId);
  const config = conn ? calendarConfig(JSON.parse(conn.scope_json)) : null;
  if (!config || ['revoked', 'paused'].includes(conn.status)) return null;
  const credential = store.getCredentialMetadata({ connectionId, nowMs });
  const revision = credential && store.db.prepare(
    'SELECT ciphertext_b64, iv_b64, tag_b64 FROM credential WHERE id = ? AND status = ?',
  ).get(credential.id, 'active');
  const configKey = JSON.stringify([conn.channel, conn.tenant_key, config.userId, config.timezone]);
  const key = revision && createHash('sha256').update(JSON.stringify([configKey, revision])).digest('hex');
  return { ...config, configKey, key, credential, name: conn.display_name };
}

function parseGraphDate(value) {
  const timestamp = value?.dateTime;
  if (typeof timestamp !== 'string') return NaN;
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)) return Date.parse(timestamp);
  return value.timeZone === 'UTC' ? Date.parse(timestamp + 'Z') : NaN;
}

function normalizedAddress(value) {
  const address = String(value || '').trim().toLowerCase();
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u.test(address) ? address : '';
}

function outlookLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && OUTLOOK_HOSTS.has(url.hostname)
      ? url.toString() : null;
  } catch {
    return null;
  }
}

function parseMeeting(event, window) {
  if (!event || event.isCancelled || event.sensitivity !== 'normal' || event.responseStatus?.response === 'declined') return null;
  const start = parseGraphDate(event.start);
  const end = parseGraphDate(event.end);
  const subject = String(event.subject || '').trim();
  if (typeof event.id !== 'string' || !event.id || !subject || !(end > start) || end <= window.startMs || start >= window.endMs) return null;
  const attendees = (Array.isArray(event.attendees) ? event.attendees : [])
    .filter((entry) => entry?.type !== 'resource').map((entry) => normalizedAddress(entry?.emailAddress?.address)).filter(Boolean);
  if (!event.isOnlineMeeting && !attendees.length) return null;
  const organizer = normalizedAddress(event.organizer?.emailAddress?.address);
  return {
    id: event.id, subject, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(),
    allDay: Boolean(event.isAllDay), participants: [...new Set([organizer, ...attendees].filter(Boolean))],
    webUrl: outlookLink(event.webLink),
  };
}

export async function syncMsGraphCalendar({ store, connectionId, graphBaseUrl, nowMs, getPage, getAccessToken }) {
  const initial = readCalendarAccess(store, connectionId, nowMs);
  if (!initial) return null;
  let window;
  try { window = todayWindow(nowMs, initial.timezone); } catch {
    return { type: 'calendar', coverageStatus: 'gap', ok: false, error: '日历时区配置无效' };
  }
  const result = { type: 'calendar', dateKey: window.dateKey, meetingCount: 0, coverageStatus: 'gap', ok: false };
  if (!initial.key) return { ...result, error: '日历缺少 Microsoft Graph 凭证' };
  const user = initial.userId === 'me' ? 'me' : 'users/' + encodeURIComponent(initial.userId);
  const endpoint = new URL(graphBaseUrl + '/' + user + '/calendarView');
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port ||
      !GRAPH_HOSTS.has(endpoint.hostname)) return { ...result, error: '日历仅支持 Microsoft Graph 官方端点' };
  endpoint.searchParams.set('startDateTime', new Date(window.startMs).toISOString());
  endpoint.searchParams.set('endDateTime', new Date(window.endMs).toISOString());
  endpoint.searchParams.set('$select', FIELDS);
  const meetings = new Map();
  const visited = new Set();
  let reason = 'calendar_sync_failed';
  let ok = false;
  try {
    let next = endpoint;
    while (next) {
      if (next.origin !== endpoint.origin || next.pathname.toLowerCase() !== endpoint.pathname.toLowerCase() ||
          next.username || next.password || next.hash || visited.has(next.href) || visited.size >= 30) {
        throw new Error('invalid_calendar_pagination');
      }
      visited.add(next.href);
      const page = await getPage(next.href);
      if (!Array.isArray(page?.value)) throw new Error('invalid_calendar_page');
      for (const event of page.value) {
        if (typeof event?.id !== 'string' || !event.id || (!event.isCancelled && typeof event.sensitivity !== 'string')) {
          throw new Error('incomplete_calendar_event');
        }
        const meeting = parseMeeting(event, window);
        if (meeting) meetings.set(meeting.id, meeting);
        else if (typeof event?.id === 'string') meetings.delete(event.id);
      }
      next = page['@odata.nextLink'] ? new URL(page['@odata.nextLink'], endpoint) : null;
    }
    ok = true;
    reason = null;
  } catch (error) {
    if (error?.status === 403) reason = 'calendar_permission_required';
  }

  // Validate that a token refresh, reconfiguration or revocation did not attach this window to another account.
  const live = readCalendarAccess(store, connectionId, nowMs);
  if (!live?.key || live.configKey !== initial.configKey) return null;
  const usedToken = getAccessToken();
  if (live.key !== initial.key || (ok && !usedToken)) {
    const stored = store.loadConnectionCredential({ connectionId, kind: live.credential.kind, nowMs });
    if (!usedToken || (stored?.data?.accessToken || stored?.data?.access_token) !== usedToken) return null;
  }
  store.db.prepare(
    `INSERT INTO msgraph_calendar_window (connection_id, access_key, date_key, synced_at, status, reason, meetings_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connection_id) DO UPDATE SET access_key = excluded.access_key, date_key = excluded.date_key,
       synced_at = excluded.synced_at, status = excluded.status, reason = excluded.reason, meetings_json = excluded.meetings_json
     WHERE msgraph_calendar_window.synced_at <= excluded.synced_at`,
  ).run(connectionId, live.key, window.dateKey, new Date(nowMs).toISOString(), ok ? 'complete' : 'gap', reason,
    JSON.stringify(ok ? [...meetings.values()] : []));
  return ok ? { ...result, ok: true, coverageStatus: 'complete', meetingCount: meetings.size } : {
    ...result, error: reason === 'calendar_permission_required' ? '日历缺少只读授权' : '日历同步未完成',
  };
}

function calendarSources(store, nowMs) {
  const entries = store.db.prepare(
    `SELECT id FROM connection WHERE json_extract(scope_json, '$.calendar.enabled') = 1`,
  ).all();
  const snapshots = store.db.prepare('SELECT * FROM msgraph_calendar_window WHERE connection_id = ?');
  return entries.flatMap(({ id }) => {
    const access = readCalendarAccess(store, id, nowMs);
    if (!access) return [];
    let window;
    try { window = todayWindow(nowMs, access.timezone); } catch {
      return [{ name: access.name, status: 'gap', reason: 'calendar_timezone_invalid', meetings: [] }];
    }
    const stored = snapshots.get(id);
    const current = access.key && stored?.access_key === access.key && stored.date_key === window.dateKey ? stored : null;
    return [{
      connectionId: id, name: access.name, timezone: access.timezone, dateKey: window.dateKey,
      status: current?.status || (access.key ? 'pending' : 'gap'),
      reason: current?.reason || (access.key ? null : 'calendar_credential_required'),
      syncedAt: current?.synced_at || null,
      meetings: current?.status === 'complete' ? JSON.parse(current.meetings_json) : [],
    }];
  });
}

function normalizedSubject(value) {
  const subject = String(value || '').normalize('NFKC').toLowerCase()
    .replace(/^(?:(?:re|fwd?|回复|转发)\s*:\s*)+/iu, '').replace(/\s+/g, ' ').trim();
  const minLength = /\p{Script=Han}/u.test(subject) ? 4 : 8;
  return subject.length >= minLength && !GENERIC_SUBJECTS.has(subject) ? subject : '';
}

export async function projectCalendarBrief(store, items, { nowMs = Date.now() } = {}) {
  const sources = calendarSources(store, nowMs);
  if (!sources.length) return null;
  const matches = new Map();
  const workItems = new Map(items.filter(({ status }) => status === 'published' || status === 'pending_verification')
    .map((item) => [item.id, item]));
  const evidence = store.db.prepare(
    `SELECT s.id, s.file_path, s.content_hash, i.native_id AS sender, c.from_address
     FROM evidence e JOIN source_version s ON s.id = e.source_version_id
     JOIN connection cn ON cn.id = s.connection_id
     LEFT JOIN identity i ON i.id = s.sender_identity_id
     LEFT JOIN source_mail_clue c ON c.source_version_id = s.id
     WHERE e.work_item_id = ? AND s.channel = 'email' AND s.allowed_scope = 'default' AND s.retracted = 0
       AND cn.status NOT IN ('paused', 'revoked') AND COALESCE(c.is_delegated, 0) = 0
       AND NOT EXISTS (SELECT 1 FROM source_version newer WHERE newer.connection_id = s.connection_id
                        AND newer.native_id = s.native_id AND newer.version > s.version)`,
  );
  const participants = new Set(sources.flatMap(({ meetings }) => meetings.flatMap((meeting) => meeting.participants)));
  const subjectsBySource = new Map();
  let didAsyncRead = false;
  if (participants.size > 0) {
    const recordsToRead = new Map();
    const itemEvidenceRecords = new Map();
    for (const item of workItems.values()) {
      const matchedRecords = [];
      for (const record of evidence.all(item.id)) {
        const sender = normalizedAddress(record.from_address || record.sender);
        if (!participants.has(sender)) continue;
        matchedRecords.push({ record, sender });
        if (!recordsToRead.has(record.id)) recordsToRead.set(record.id, record);
      }
      if (matchedRecords.length) itemEvidenceRecords.set(item.id, matchedRecords);
    }

    if (recordsToRead.size > 0) {
      didAsyncRead = true;
      await mapWithConcurrency(
        [...recordsToRead.values()],
        EVIDENCE_READ_CONCURRENCY,
        async (record) => {
          const archived = await readEvidenceFile(store.vaultDir, record.file_path, record.content_hash).catch(() => null);
          subjectsBySource.set(record.id, normalizedSubject(archived?.metadata?.subject));
        },
      );
    }

    for (const [itemId, matchedRecords] of itemEvidenceRecords) {
      const clues = [];
      for (const { record, sender } of matchedRecords) {
        const subject = subjectsBySource.get(record.id);
        if (subject) clues.push({ id: record.id, sender, subject });
      }
      if (clues.length) matches.set(itemId, clues);
    }
  }
  const candidates = new Map();
  if (matches.size > 0) {
    const liveItemStmt = store.db.prepare('SELECT status FROM work_item WHERE id = ?');
    for (const [itemId, clues] of matches) {
      const liveItem = liveItemStmt.get(itemId);
      if (!['published', 'pending_verification'].includes(liveItem?.status)) continue;
      const liveEvidence = new Set(evidence.all(itemId).map(({ id }) => id));
      candidates.set(itemId, clues.filter(({ id }) => liveEvidence.has(id)));
    }
  }
  const current = didAsyncRead ? calendarSources(store, nowMs) : sources;
  const projected = current.flatMap(({ meetings, connectionId, timezone }) => meetings.map((meeting) => ({
    ...meeting, id: connectionId + ':' + meeting.id, timezone, followUps: [],
  })));
  for (const [itemId, clues] of candidates) {
    const possible = projected.filter((meeting) => clues.some(({ sender, subject }) =>
      meeting.participants.includes(sender) && normalizedSubject(meeting.subject) === subject));
    if (possible.length === 1) {
      possible[0].followUps.push({ id: itemId, title: workItems.get(itemId).title, reason: 'subject_and_sender' });
    }
  }
  return {
    sources: current.map(({ meetings, ...source }) => source),
    meetings: projected.sort((a, b) => a.startsAt.localeCompare(b.startsAt))
      .map(({ participants, ...meeting }) => meeting),
  };
}
