import { PUBLIC_EMAIL_DOMAINS, PUBLIC_EMAIL_DOMAINS_LIST } from '../shared/identity-constants.mjs';
import {
  higherTier,
  normalizeTier,
  resolveEffectiveTier,
  TIER_SCORE,
} from '../shared/contact-tiers.mjs';
import { parseDeadlineInfo } from '../notify/scheduler.mjs';
import { prepareCached } from './schema.mjs';

const PUBLIC_EMAIL_DOMAINS_FOR_ORG = PUBLIC_EMAIL_DOMAINS_LIST;
const PUBLIC_EMAIL_DOMAIN_SET = PUBLIC_EMAIL_DOMAINS;

const BRIEF_COMPANY_SQL = `CASE WHEN pr_org.name IS NOT NULL AND pr_org.name <> ''
  THEN pr.organization_id || char(31) || pr_org.name
  ELSE pc.company END`;

const BRIEF_SEARCH_SQL = `instr(briefdesk_lower(
  coalesce(wi.title, '') || char(10) || coalesce(wi.summary, '') || char(10) ||
  coalesce(p.display_name, '') || char(10) || coalesce(pr.name, '') || char(10) ||
  coalesce(substr(${BRIEF_COMPANY_SQL}, instr(${BRIEF_COMPANY_SQL}, char(31)) + 1), '') || char(10) ||
  coalesce(json_extract(wi.candidate_json, '$.person'), '') || char(10) ||
  coalesce(json_extract(wi.candidate_json, '$.project'), '') || char(10) ||
  coalesce(json_extract(wi.candidate_json, '$.recommendation'), '') || char(10) ||
  coalesce(json_extract(wi.candidate_json, '$.nextStep'), '')
), ?) > 0`;

export function ensureBriefIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_work_item_brief_order
      ON work_item(updated_at DESC, id ASC);

    CREATE INDEX IF NOT EXISTS idx_work_item_brief_status
      ON work_item(status, updated_at DESC, id ASC);

    CREATE INDEX IF NOT EXISTS idx_evidence_work_item_source
      ON evidence(work_item_id, source_version_id);

    CREATE INDEX IF NOT EXISTS idx_event_source_version_occurred
      ON event(source_version_id, occurred_at DESC, id ASC);
  `);
}

function briefIdentityCte() {
  const placeholders = PUBLIC_EMAIL_DOMAINS_FOR_ORG.map(() => '?').join(',');
  return `
    active_person(source_id, id, merged_into) AS (
      SELECT id, id, merged_into FROM person
      UNION ALL
      SELECT ap.source_id, p.id, p.merged_into FROM person p
      JOIN active_person ap ON ap.merged_into = p.id
    ),
    resolved_person AS (
      SELECT DISTINCT source_id, id
      FROM active_person
      WHERE merged_into IS NULL
    ),
    resolved_email AS (
      SELECT rp.source_id AS person_id,
             (SELECT i.native_id
              FROM identity_link il JOIN identity i ON i.id = il.identity_id
              WHERE il.person_id = rp.id AND il.status IN ('auto', 'confirmed')
                AND i.channel = 'email'
              LIMIT 1) AS native_id
      FROM resolved_person rp
    ),
    person_company AS (
      SELECT rp.source_id AS person_id,
             COALESCE(
               (SELECT o.id || char(31) || o.name
                FROM affiliation a JOIN organization o ON o.id = a.organization_id
                WHERE a.person_id = rp.id AND o.name <> ''
                ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
                LIMIT 1),
               (SELECT 'company:' || lower(trim(ia.raw_value)) || char(31) || trim(ia.raw_value)
                FROM identity_link il JOIN identity_attr ia ON ia.identity_id = il.identity_id
                WHERE il.person_id = rp.id AND il.status IN ('auto', 'confirmed')
                  AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
                  AND trim(ia.raw_value) <> ''
                ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END,
                         ia.observed_at DESC
                LIMIT 1),
               (SELECT 'domain:' || lower(substr(re.native_id, instr(re.native_id, '@') + 1)) ||
                       char(31) || lower(substr(re.native_id, instr(re.native_id, '@') + 1))
                FROM resolved_email re
                WHERE re.person_id = rp.id AND instr(re.native_id, '@') > 0
                  AND length(substr(re.native_id, instr(re.native_id, '@') + 1)) > 0
                  AND lower(substr(re.native_id, instr(re.native_id, '@') + 1)) NOT IN (${placeholders})
                LIMIT 1)
             ) AS company
      FROM resolved_person rp
    )`;
}

const BRIEF_COMPANY_JOIN = `
  LEFT JOIN person_company pc ON pc.person_id = wi.person_id`;

const searchFnRegisteredDbs = new WeakSet();

export function registerSearchFunctions(db) {
  if (searchFnRegisteredDbs.has(db)) return;
  db.function('briefdesk_lower', { deterministic: true }, (value) => String(value).toLowerCase());
  searchFnRegisteredDbs.add(db);
}

function safeParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function resolvePersonId(db, personId) {
  let current = personId;
  const visited = new Set();
  const stmt = prepareCached(db, 'SELECT id, merged_into FROM person WHERE id = ?');
  while (current && !visited.has(current)) {
    visited.add(current);
    const row = stmt.get(current);
    if (!row) return null;
    if (!row.merged_into) return row.id;
    current = row.merged_into;
  }
  return current;
}

export function resolvePersonCompany(db, personId, projectOrgId = null) {
  if (projectOrgId) {
    const org = prepareCached(db, 'SELECT id, name FROM organization WHERE id = ?').get(projectOrgId);
    if (org?.name) return { id: org.id, name: org.name };
  }
  if (!personId) return null;
  const resolvedId = resolvePersonId(db, personId);
  if (!resolvedId) return null;

  const affiliation = prepareCached(
    db,
    `SELECT o.id, o.name
     FROM affiliation a
     JOIN organization o ON o.id = a.organization_id
     WHERE a.person_id = ? AND o.name <> ''
     ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
     LIMIT 1`,
  ).get(resolvedId);
  if (affiliation?.name) return { id: affiliation.id, name: affiliation.name };

  const attr = prepareCached(
    db,
    `SELECT ia.raw_value
     FROM identity_link il
     JOIN identity_attr ia ON ia.identity_id = il.identity_id
     WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
       AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
     ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END, ia.observed_at DESC
     LIMIT 1`,
  ).get(resolvedId);
  if (attr?.raw_value) {
    const name = attr.raw_value.trim();
    if (name) return { id: `company:${name.toLowerCase()}`, name };
  }

  const emailIdentity = prepareCached(
    db,
    `SELECT i.native_id
     FROM identity_link il
     JOIN identity i ON i.id = il.identity_id
     WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed') AND i.channel = 'email'
     LIMIT 1`,
  ).get(resolvedId);
  if (emailIdentity?.native_id?.includes('@')) {
    const domain = emailIdentity.native_id.split('@')[1].toLowerCase();
    if (domain && !PUBLIC_EMAIL_DOMAIN_SET.has(domain)) {
      return { id: `domain:${domain}`, name: domain };
    }
  }
  return null;
}

export function resolveActivePersonCompanies(db) {
  const rows = db.prepare(
    `WITH RECURSIVE ${briefIdentityCte()}
     SELECT p.id AS person_id, pc.company
     FROM person p
     JOIN person_company pc ON pc.person_id = p.id
     WHERE p.merged_into IS NULL`,
  ).all(...PUBLIC_EMAIL_DOMAINS_FOR_ORG);

  const companies = new Map();
  for (const row of rows) {
    if (!row.company) continue;
    const separator = row.company.indexOf('\x1f');
    if (separator <= 0 || separator === row.company.length - 1) continue;
    companies.set(row.person_id, {
      id: row.company.slice(0, separator),
      name: row.company.slice(separator + 1),
    });
  }
  return companies;
}

function hasTable(db, name) {
  return Boolean(
    prepareCached(db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name),
  );
}

function tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

function readSchemaCapabilities(db) {
  return {
    hasPersonTier: tableHasColumn(db, 'person', 'tier'),
    hasParticipants: hasTable(db, 'work_item_participant'),
    hasSourcePins: hasTable(db, 'work_item_source_pin'),
  };
}

const AWAITING_ME_RE = /待回复|未回复|待我|需回复|awaiting[_\s-]?(?:my|me|our|reply)|pending[_\s-]?reply|unanswered|needs[_\s-]?reply/i;
const AWAITING_THEM_RE = /已回复|等待对方|待对方|awaiting[_\s-]?(?:them|counterparty|client|response)|replied/i;

function computeItemUrgencyScore(row, candidate, latestEvidenceMs, nowMs) {
  let score = 0;
  const isDone = row.status === 'completed' || row.status === 'muted';
  if (isDone) return 0;

  const deadlineRaw = candidate.customerDeadline || candidate.suggestedFollowupTime || null;
  if (deadlineRaw) {
    const anchorMs = Number.isFinite(latestEvidenceMs)
      ? latestEvidenceMs
      : (Date.parse(row.created_at) || nowMs);
    try {
      const info = parseDeadlineInfo(deadlineRaw, anchorMs, 'Asia/Shanghai');
      if (info && Number.isFinite(info.deadlineMs)) {
        const deltaMs = info.deadlineMs - nowMs;
        if (deltaMs <= 24 * 3600_000) {
          score += 30;
        } else if (deltaMs <= 48 * 3600_000) {
          score += 20;
        } else if (deltaMs <= 7 * 86_400_000) {
          score += 10;
        }
      }
    } catch {
      // ignore unparseable deadline string
    }
  }

  const needsVerification =
    row.status === 'pending_verification' ||
    row.status === 'stale' ||
    (Array.isArray(candidate.riskTriggers) && candidate.riskTriggers.length > 0) ||
    (Array.isArray(candidate.conflictNotes) && candidate.conflictNotes.length > 0);
  if (needsVerification) score += 15;

  return score;
}

function computeBallInCourt(row, candidate, latestSenderInfo, nowMs) {
  if (row.status === 'completed' || row.status === 'muted') {
    return { status: 'resolved', score: 0 };
  }
  const replyHint = String(candidate.replyStatus || '').trim();
  if (latestSenderInfo) {
    if (!latestSenderInfo.isSelf) {
      if (replyHint && AWAITING_THEM_RE.test(replyHint) && !AWAITING_ME_RE.test(replyHint)) {
        const ageMs = nowMs - (latestSenderInfo.occurredMs || nowMs);
        return ageMs >= 3 * 86_400_000
          ? { status: 'awaiting_them_stale', score: 12 }
          : { status: 'awaiting_them', score: 4 };
      }
      return { status: 'awaiting_me', score: 20 };
    }
    const ageMs = nowMs - (latestSenderInfo.occurredMs || nowMs);
    return ageMs >= 3 * 86_400_000
      ? { status: 'awaiting_them_stale', score: 12 }
      : { status: 'awaiting_them', score: 4 };
  }
  if (replyHint) {
    if (AWAITING_ME_RE.test(replyHint)) return { status: 'awaiting_me', score: 20 };
    if (AWAITING_THEM_RE.test(replyHint)) return { status: 'awaiting_them', score: 4 };
  }
  return { status: 'unknown', score: 0 };
}

function computeBriefPriority(row, candidate, participants, latestSenderInfo, nowMs) {
  const isDone = row.status === 'completed' || row.status === 'muted';
  let effectiveTier = row.person_id ? resolveEffectiveTier({
    tier: row.person_tier,
    tier_source: row.person_tier_source,
    priority: row.person_priority,
  }) : null;

  for (const part of participants) {
    if (!part?.tier) continue;
    effectiveTier = effectiveTier ? higherTier(effectiveTier, part.tier) : part.tier;
  }

  const tierScore = effectiveTier ? (TIER_SCORE[effectiveTier] ?? 10) : 5;
  const urgencyScore = computeItemUrgencyScore(row, candidate, latestSenderInfo?.occurredMs ?? null, nowMs);
  const ball = computeBallInCourt(row, candidate, latestSenderInfo, nowMs);

  const updatedMs = Date.parse(row.updated_at);
  let recencyScore = 0;
  if (!isDone && Number.isFinite(updatedMs)) {
    const ageMs = Math.max(0, nowMs - updatedMs);
    if (ageMs <= 24 * 3600_000) recencyScore = 8;
    else if (ageMs <= 72 * 3600_000) recencyScore = 4;
  }

  const manualPriority = row.manual_priority === 'boost' || row.manual_priority === 'demote'
    ? row.manual_priority
    : null;
  const manualScore = isDone
    ? 0
    : manualPriority === 'boost'
      ? 30
      : manualPriority === 'demote'
        ? -25
        : 0;

  const total = isDone
    ? tierScore
    : tierScore + urgencyScore + ball.score + recencyScore + manualScore;

  return {
    personTier: row.person_id ? resolveEffectiveTier({
      tier: row.person_tier,
      tier_source: row.person_tier_source,
      priority: row.person_priority,
    }) : null,
    effectiveTier,
    ballInCourt: ball.status,
    manualPriority,
    priorityScore: total,
    priorityBreakdown: {
      tier: effectiveTier,
      tierScore,
      urgencyScore,
      ballScore: ball.score,
      recencyScore,
      manualScore,
      total,
    },
  };
}

function loadParticipantsByWorkItem(db, workItemIds, caps) {
  const map = new Map();
  if (!caps.hasParticipants || !workItemIds.length) return map;
  const placeholders = workItemIds.map(() => '?').join(',');
  const personTierCols = caps.hasPersonTier
    ? 'p.tier, p.tier_source, p.priority'
    : "'B' AS tier, 'system' AS tier_source, p.priority";
  const rows = db.prepare(
    `SELECT wip.work_item_id, wip.person_id, wip.role, wip.origin,
            p.display_name, ${personTierCols}
     FROM work_item_participant wip
     JOIN person p ON p.id = wip.person_id
     WHERE wip.work_item_id IN (${placeholders})
       AND wip.is_removed = 0
       AND p.merged_into IS NULL
     ORDER BY CASE wip.role
       WHEN 'primary' THEN 0
       WHEN 'decision_maker' THEN 1
       WHEN 'verifier' THEN 2
       WHEN 'assistant' THEN 3
       ELSE 4
     END, p.display_name ASC`,
  ).all(...workItemIds);
  for (const row of rows) {
    if (!map.has(row.work_item_id)) map.set(row.work_item_id, []);
    map.get(row.work_item_id).push({
      personId: row.person_id,
      displayName: row.display_name,
      tier: resolveEffectiveTier(row),
      role: row.role,
      origin: row.origin,
    });
  }
  return map;
}

function loadLatestSenderByWorkItem(db, workItemIds) {
  const map = new Map();
  if (!workItemIds.length) return map;
  const placeholders = workItemIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT work_item_id, occurred_at, is_self, person_id
     FROM (
       SELECT e.work_item_id, sv.occurred_at,
              COALESCE(p.is_self, 0) AS is_self,
              p.id AS person_id,
              row_number() OVER (
                PARTITION BY e.work_item_id
                ORDER BY sv.occurred_at DESC, sv.created_at DESC, sv.id ASC
              ) AS rn
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       LEFT JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
       LEFT JOIN person p ON p.id = il.person_id
       WHERE e.work_item_id IN (${placeholders})
         AND sv.retracted = 0
     )
     WHERE rn = 1`,
  ).all(...workItemIds);
  for (const row of rows) {
    const occurredMs = Date.parse(row.occurred_at);
    map.set(row.work_item_id, {
      occurredAt: row.occurred_at,
      occurredMs: Number.isFinite(occurredMs) ? occurredMs : null,
      isSelf: Boolean(row.is_self),
      personId: row.person_id || null,
    });
  }
  return map;
}

export function hydrateBriefRow(db, row, extra = {}) {
  const candidate = safeParseJson(row.candidate_json) || {};
  const review = row.review_json ? safeParseJson(row.review_json) : null;
  const company = Object.hasOwn(row, 'company_id') || Object.hasOwn(row, 'company_name')
    ? (row.company_id ? { id: row.company_id, name: row.company_name } : null)
    : resolvePersonCompany(db, row.person_id, row.project_org_id);
  const channels = row.channels_json ? (safeParseJson(row.channels_json) || []) : [];
  const participants = extra.participants || [];
  const nowMs = extra.nowMs ?? Date.now();
  const scoring = computeBriefPriority(row, candidate, participants, extra.latestSenderInfo || null, nowMs);
  const {
    latest_event_id,
    latest_event_title,
    channels_json,
    draft_id,
    draft_updated_at,
    person_tier,
    person_tier_source,
    person_priority,
    ...workItem
  } = row;

  return {
    ...workItem,
    person_tier: scoring.personTier,
    effectiveTier: scoring.effectiveTier,
    priorityScore: scoring.priorityScore,
    priorityBreakdown: scoring.priorityBreakdown,
    ballInCourt: scoring.ballInCourt,
    personLocked: Boolean(row.person_locked),
    manualPriority: scoring.manualPriority,
    participants,
    company_id: company?.id || null,
    company_name: company?.name || null,
    companyName: company?.name || null,
    event_id: row.latest_event_id || row.opportunity_id || row.id,
    event_title: row.latest_event_title || row.title,
    channels,
    hasDraft: Boolean(row.draft_id),
    draftUpdatedAt: row.draft_updated_at || null,
    candidate,
    review,
  };
}

function parseTierFilter(tier) {
  if (!tier) return null;
  const raw = Array.isArray(tier) ? tier : String(tier).split(',');
  const list = raw.map((t) => normalizeTier(t)).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

export function queryBriefRows(
  db,
  {
    keyword = '',
    status = 'all',
    sort = 'recent',
    tier = null,
    page = null,
    limit = null,
    nowMs = Date.now(),
  } = {},
) {
  const caps = readSchemaCapabilities(db);
  const tierFilterSet = parseTierFilter(tier);
  const usePrioritySort = sort === 'priority';
  const needFullSet = usePrioritySort || Boolean(tierFilterSet);
  const sqlLimit = needFullSet ? null : limit;
  const sqlPage = needFullSet ? null : page;

  const personMetaCols = caps.hasPersonTier
    ? 'p.tier AS person_tier, p.tier_source AS person_tier_source, p.priority AS person_priority,'
    : "'B' AS person_tier, 'system' AS person_tier_source, p.priority AS person_priority,";

  const filters = [];
  const pagination = sqlLimit === null ? '' : 'LIMIT ?';
  let rows;

  if (!keyword) {
    const params = [];
    if (status === 'pending') {
      filters.push(`wi.status IN ('published', 'pending_verification', 'stale')`);
    } else if (status !== 'all') {
      filters.push('wi.status = ?');
      params.push(status);
    }
    if (sqlPage) {
      filters.push('(wi.updated_at < ? OR (wi.updated_at = ? AND wi.id > ?))');
      params.push(sqlPage.updatedAt, sqlPage.updatedAt, sqlPage.id);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    if (sqlLimit !== null) params.push(sqlLimit);

    rows = db.prepare(
      `WITH filtered_work_item AS MATERIALIZED (
         SELECT wi.*
         FROM work_item wi
         ${where}
         ORDER BY wi.updated_at DESC, wi.id ASC
         ${pagination}
       ),
       latest_event AS (
         SELECT e.work_item_id, ev.id AS event_id, ev.title AS event_title,
                row_number() OVER (
                  PARTITION BY e.work_item_id ORDER BY ev.occurred_at DESC, ev.id ASC
                ) AS position
         FROM filtered_work_item wi
         JOIN evidence e ON e.work_item_id = wi.id
         JOIN event ev ON ev.source_version_id = e.source_version_id
       ),
       item_channels AS (
         SELECT work_item_id, json_group_array(channel) AS channels_json
         FROM (
           SELECT DISTINCT e.work_item_id, sv.channel
           FROM filtered_work_item wi
           JOIN evidence e ON e.work_item_id = wi.id
           JOIN source_version sv ON sv.id = e.source_version_id
         )
         GROUP BY work_item_id
       )
       SELECT wi.*, p.display_name AS person_name, ${personMetaCols}
              pr.name AS project_name,
              pr.organization_id AS project_org_id,
              pr_org.id AS project_org_resolved_id,
              pr_org.name AS project_org_resolved_name,
              le.event_id AS latest_event_id, le.event_title AS latest_event_title,
              ic.channels_json, wd.id AS draft_id, wd.updated_at AS draft_updated_at
       FROM filtered_work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       LEFT JOIN organization pr_org ON pr_org.id = pr.organization_id
       LEFT JOIN latest_event le ON le.work_item_id = wi.id AND le.position = 1
       LEFT JOIN item_channels ic ON ic.work_item_id = wi.id
       LEFT JOIN work_item_draft wd ON wd.work_item_id = wi.id
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    ).all(...params);

    const companyCache = new Map();
    rows = rows.map((row) => {
      const cacheKey = `${row.person_id || ''}:${row.project_org_id || ''}`;
      let company = companyCache.get(cacheKey);
      if (company === undefined) {
        company = resolvePersonCompany(db, row.person_id, row.project_org_id);
        companyCache.set(cacheKey, company);
      }
      const { project_org_resolved_id, project_org_resolved_name, ...cleanRow } = row;
      return {
        ...cleanRow,
        company_id: company?.id || null,
        company_name: company?.name || null,
      };
    });
  } else {
    registerSearchFunctions(db);
    const params = [...PUBLIC_EMAIL_DOMAINS_FOR_ORG];
    filters.push(BRIEF_SEARCH_SQL);
    params.push(keyword);
    if (status === 'pending') {
      filters.push(`wi.status IN ('published', 'pending_verification', 'stale')`);
    } else if (status !== 'all') {
      filters.push('wi.status = ?');
      params.push(status);
    }
    if (sqlPage) {
      filters.push('(wi.updated_at < ? OR (wi.updated_at = ? AND wi.id > ?))');
      params.push(sqlPage.updatedAt, sqlPage.updatedAt, sqlPage.id);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    if (sqlLimit !== null) params.push(sqlLimit);

    rows = db.prepare(
      `WITH RECURSIVE ${briefIdentityCte()},
       filtered_work_item AS MATERIALIZED (
         SELECT wi.*
         FROM work_item wi
         LEFT JOIN person p ON p.id = wi.person_id
         LEFT JOIN project pr ON pr.id = wi.project_id
         LEFT JOIN organization pr_org ON pr_org.id = pr.organization_id
         ${BRIEF_COMPANY_JOIN}
         ${where}
         ORDER BY wi.updated_at DESC, wi.id ASC
         ${pagination}
       ),
       latest_event AS (
         SELECT e.work_item_id, ev.id AS event_id, ev.title AS event_title,
                row_number() OVER (
                  PARTITION BY e.work_item_id ORDER BY ev.occurred_at DESC, ev.id ASC
                ) AS position
         FROM filtered_work_item wi
         JOIN evidence e ON e.work_item_id = wi.id
         JOIN event ev ON ev.source_version_id = e.source_version_id
       ),
       item_channels AS (
         SELECT work_item_id, json_group_array(channel) AS channels_json
         FROM (
           SELECT DISTINCT e.work_item_id, sv.channel
           FROM filtered_work_item wi
           JOIN evidence e ON e.work_item_id = wi.id
           JOIN source_version sv ON sv.id = e.source_version_id
         )
         GROUP BY work_item_id
       )
       SELECT wi.*, p.display_name AS person_name, ${personMetaCols}
              pr.name AS project_name,
              pr.organization_id AS project_org_id,
              substr(${BRIEF_COMPANY_SQL}, 1, instr(${BRIEF_COMPANY_SQL}, char(31)) - 1) AS company_id,
              substr(${BRIEF_COMPANY_SQL}, instr(${BRIEF_COMPANY_SQL}, char(31)) + 1) AS company_name,
              le.event_id AS latest_event_id, le.event_title AS latest_event_title,
              ic.channels_json, wd.id AS draft_id, wd.updated_at AS draft_updated_at
       FROM filtered_work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       LEFT JOIN organization pr_org ON pr_org.id = pr.organization_id
       ${BRIEF_COMPANY_JOIN}
       LEFT JOIN latest_event le ON le.work_item_id = wi.id AND le.position = 1
       LEFT JOIN item_channels ic ON ic.work_item_id = wi.id
       LEFT JOIN work_item_draft wd ON wd.work_item_id = wi.id
       ORDER BY wi.updated_at DESC, wi.id ASC
       `,
    ).all(...params);
  }

  const workItemIds = rows.map((row) => row.id);
  const participantsByWi = loadParticipantsByWorkItem(db, workItemIds, caps);
  const latestSenderByWi = loadLatestSenderByWorkItem(db, workItemIds);

  let hydrated = rows.map((row) => hydrateBriefRow(db, row, {
    participants: participantsByWi.get(row.id) || [],
    latestSenderInfo: latestSenderByWi.get(row.id) || null,
    nowMs,
  }));

  if (tierFilterSet) {
    hydrated = hydrated.filter((item) => item.effectiveTier && tierFilterSet.has(item.effectiveTier));
  }

  if (usePrioritySort) {
    hydrated.sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
      const cmpUpdated = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      if (cmpUpdated !== 0) return cmpUpdated;
      return String(a.id).localeCompare(String(b.id));
    });
  }

  if (needFullSet && page) {
    if (usePrioritySort && Number.isFinite(Number(page.score))) {
      const curScore = Number(page.score);
      hydrated = hydrated.filter((item) => (
        item.priorityScore < curScore ||
        (item.priorityScore === curScore && (
          String(item.updated_at || '') < page.updatedAt ||
          (String(item.updated_at || '') === page.updatedAt && String(item.id) > page.id)
        ))
      ));
    } else {
      hydrated = hydrated.filter((item) => (
        String(item.updated_at || '') < page.updatedAt ||
        (String(item.updated_at || '') === page.updatedAt && String(item.id) > page.id)
      ));
    }
  }

  if (needFullSet && limit !== null) {
    hydrated = hydrated.slice(0, limit);
  }

  return hydrated;
}

export function countBriefItems(db, keyword) {
  if (!keyword) {
    return db.prepare(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN wi.status IN ('published', 'pending_verification', 'stale') THEN 1 END) AS pending,
              COUNT(CASE WHEN wi.status = 'completed' THEN 1 END) AS completed,
              COUNT(CASE WHEN wi.status = 'published' THEN 1 END) AS published,
              COUNT(CASE WHEN wi.status = 'pending_verification' THEN 1 END) AS pending_verification,
              COUNT(CASE WHEN wi.status = 'stale' THEN 1 END) AS stale,
              COUNT(CASE WHEN wi.status = 'muted' THEN 1 END) AS muted
       FROM work_item wi`,
    ).get();
  }

  registerSearchFunctions(db);
  const params = [...PUBLIC_EMAIL_DOMAINS_FOR_ORG, keyword];
  return db.prepare(
    `WITH RECURSIVE ${briefIdentityCte()}
     SELECT COUNT(*) AS total,
            COUNT(CASE WHEN wi.status IN ('published', 'pending_verification', 'stale') THEN 1 END) AS pending,
            COUNT(CASE WHEN wi.status = 'completed' THEN 1 END) AS completed,
            COUNT(CASE WHEN wi.status = 'published' THEN 1 END) AS published,
            COUNT(CASE WHEN wi.status = 'pending_verification' THEN 1 END) AS pending_verification,
            COUNT(CASE WHEN wi.status = 'stale' THEN 1 END) AS stale,
            COUNT(CASE WHEN wi.status = 'muted' THEN 1 END) AS muted
     FROM work_item wi
     LEFT JOIN person p ON p.id = wi.person_id
     LEFT JOIN project pr ON pr.id = wi.project_id
     LEFT JOIN organization pr_org ON pr_org.id = pr.organization_id
     ${BRIEF_COMPANY_JOIN}
     WHERE ${BRIEF_SEARCH_SQL}`,
  ).get(...params);
}
