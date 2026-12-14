const PUBLIC_EMAIL_DOMAINS_FOR_ORG = Object.freeze([
  'gmail.com', 'googlemail.com', 'qq.com', 'foxmail.com', '163.com', '126.com',
  'yeah.net', 'sina.com', 'sohu.com', 'aliyun.com', 'outlook.com', 'hotmail.com',
  'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'yahoo.com',
  'proton.me', 'protonmail.com',
]);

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
    active_person(id, merged_into) AS (
      SELECT id, merged_into FROM person
      UNION ALL
      SELECT p.id, p.merged_into FROM person p
      JOIN active_person ap ON ap.merged_into = p.id
    ),
    resolved_person AS (
      SELECT DISTINCT person.id AS source_id, ap.id
      FROM person JOIN active_person ap ON ap.id = person.id
      WHERE ap.merged_into IS NULL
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

function registerSearchFunctions(db) {
  db.function('briefdesk_lower', { deterministic: true }, (value) => String(value).toLowerCase());
}

export function queryBriefRows(db, enrichRow, { keyword = '', status = 'all', page = null, limit = null } = {}) {
  registerSearchFunctions(db);
  const filters = [];
  const params = [...PUBLIC_EMAIL_DOMAINS_FOR_ORG];
  if (keyword) {
    filters.push(BRIEF_SEARCH_SQL);
    params.push(keyword);
  }
  if (status === 'pending') {
    filters.push(`wi.status IN ('published', 'pending_verification', 'stale')`);
  } else if (status !== 'all') {
    filters.push('wi.status = ?');
    params.push(status);
  }
  if (page) {
    filters.push('(wi.updated_at < ? OR (wi.updated_at = ? AND wi.id > ?))');
    params.push(page.updatedAt, page.updatedAt, page.id);
  }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const pagination = limit === null ? '' : 'LIMIT ?';
  if (limit !== null) params.push(limit);

  return db.prepare(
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
     SELECT wi.*, p.display_name AS person_name, pr.name AS project_name,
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
  ).all(...params).map(enrichRow);
}

export function countBriefItems(db, keyword) {
  registerSearchFunctions(db);
  const params = [...PUBLIC_EMAIL_DOMAINS_FOR_ORG];
  const where = keyword ? `WHERE ${BRIEF_SEARCH_SQL}` : '';
  if (keyword) params.push(keyword);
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
     ${where}`,
  ).get(...params);
}
