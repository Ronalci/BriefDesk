import { readEvidenceFile } from '../db/vault.mjs';
import { verifyCitationsAndPermissions } from '../pipeline/checks.mjs';
import { validateSchema } from '../pipeline/schemas.mjs';
import { constantTimeEqual, hashSecret, verifySessionToken } from '../server/auth.mjs';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'];
const TOKEN_KEY = 'briefdesk/sessionToken';
const SCOPE_KEY = 'briefdesk/allowedSourceIds';
const VISIBLE_CONNECTION_STATUSES = ['active', 'paused', 'error'];
const PENDING_STATUSES = ['published', 'pending_verification', 'stale'];
const ITEM_STATUSES = [...PENDING_STATUSES, 'completed', 'muted'];
const GROUP_FIELDS = new Map([
  ['person', ['personId', 'personName', '未归属联系人']],
  ['project', ['projectId', 'projectName', '未分类项目']],
  ['company', ['companyId', 'companyName', '未关联公司']],
  ['event', ['eventId', 'eventTitle', '跟进事项']],
]);

const ID_SCHEMA = { type: 'string', minLength: 1 };
const SOURCE_IDS_SCHEMA = {
  type: 'array',
  items: ID_SCHEMA,
  description: 'Only include these source version IDs. An empty list grants no source visibility.',
};

function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { ...properties, allowedSourceIds: SOURCE_IDS_SCHEMA },
      required,
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  };
}

const TOOLS = [
  tool('briefdesk_list_brief', 'List BriefDesk work items visible to this session.', {
    status: { type: 'string', enum: ['all', 'pending', ...ITEM_STATUSES] },
    groupBy: { type: 'string', enum: [...GROUP_FIELDS.keys()] },
    q: { type: 'string', description: 'Case-insensitive search of visible work item text.' },
  }),
  tool('briefdesk_get_work_item_evidence', 'Get work item details and authorized original citations.', {
    workItemId: ID_SCHEMA,
  }, ['workItemId']),
  tool('briefdesk_get_person_timeline', 'Get a customer’s visible identities and newest-first timeline.', {
    personId: ID_SCHEMA,
  }, ['personId']),
  tool('briefdesk_get_sync_status', 'Get coverage and gaps for authorized source connections.'),
];
const TOOL_SCHEMAS = new Map(TOOLS.map(({ name, inputSchema }) => [name, inputSchema]));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validSourceIds(ids) {
  return ids === undefined || validateSchema(ids, SOURCE_IDS_SCHEMA).length === 0;
}

function narrowSources(current, requested) {
  if (requested === undefined) return current;
  return new Set(current ? requested.filter((id) => current.has(id)) : requested);
}

function originalLink(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
}

function projectCitation(entry) {
  // A saved quote can be unverified or outlive its archived source file.
  const { sourceVersionId, version, originalText, quote } = entry;
  let verifiedQuote = null;
  if (typeof originalText === 'string' && typeof quote === 'string' && /[^\s“”"'‘’]/u.test(quote)) {
    const check = verifyCitationsAndPermissions(
      { citations: [{ sourceId: sourceVersionId, version, quote }] },
      [{ id: sourceVersionId, version, text: originalText }],
      [sourceVersionId],
    );
    if (check.ok) verifiedQuote = quote;
  }
  return {
    id: entry.id,
    sourceVersionId,
    version,
    channel: entry.channel,
    sourceName: entry.sourceName,
    occurredAt: entry.occurredAt,
    availability: entry.availability,
    quote: verifiedQuote,
    subject: typeof entry.metadata?.subject === 'string' ? entry.metadata.subject : null,
    externalUrl: originalLink(entry.metadata?.externalUrl || entry.metadata?.url),
  };
}

function projectTimelineEntry(row) {
  return {
    sourceVersionId: row.sourceVersionId,
    channel: row.channel,
    sourceName: row.sourceName,
    occurredAt: row.occurredAt,
    subject: typeof row.subject === 'string' ? row.subject : null,
    summary: row.summary,
    externalUrl: originalLink(row.externalUrl),
    availability: row.availability,
    hasUnparsedAttachments: row.hasUnparsedAttachments,
  };
}

function groupItems(items, groupBy) {
  if (!groupBy) return null;
  const [idField, nameField, fallback] = GROUP_FIELDS.get(groupBy);
  const groups = new Map();
  for (const item of items) {
    const groupId = item[idField];
    const key = groupId || (groupBy === 'event' ? item.id : null);
    if (!groups.has(key)) {
      groups.set(key, { key, label: item[nameField] || groupId || fallback, itemIds: [] });
    }
    groups.get(key).itemIds.push(item.id);
  }
  return [...groups.values()];
}

const PUBLIC_EMAIL_DOMAINS_FOR_ORG = new Set([
  'gmail.com', 'googlemail.com', 'qq.com', 'foxmail.com', '163.com', '126.com',
  'yeah.net', 'sina.com', 'sohu.com', 'aliyun.com', 'outlook.com', 'hotmail.com',
  'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'yahoo.com',
  'proton.me', 'protonmail.com',
]);

function safeParseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

/**
 * Create a strictly read-only store facade backed by a DatabaseSync opened with
 * `{ readOnly: true }`. Executes ONLY SELECT queries — zero DDL, zero PRAGMA
 * journal_mode mutations, and zero writes to schema_meta or device_session.
 */
export function createReadOnlyStore({ db, vaultDir }) {
  if (!db) throw new Error('db is required');

  function resolvePersonId(personId) {
    let current = personId;
    const visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      const row = db.prepare('SELECT id, merged_into FROM person WHERE id = ?').get(current);
      if (!row) return null;
      if (!row.merged_into) return row.id;
      current = row.merged_into;
    }
    return current;
  }

  function resolvePersonCompany(personId, projectOrgId = null) {
    if (projectOrgId) {
      const org = db.prepare('SELECT id, name FROM organization WHERE id = ?').get(projectOrgId);
      if (org?.name) return { id: org.id, name: org.name };
    }
    if (!personId) return null;
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;

    const aff = db.prepare(
      `SELECT o.id, o.name
       FROM affiliation a
       JOIN organization o ON o.id = a.organization_id
       WHERE a.person_id = ?
       ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
       LIMIT 1`,
    ).get(resolvedId);
    if (aff?.name) return { id: aff.id, name: aff.name };

    const attr = db.prepare(
      `SELECT ia.raw_value
       FROM identity_link il
       JOIN identity_attr ia ON ia.identity_id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
         AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
       ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END, ia.observed_at DESC
       LIMIT 1`,
    ).get(resolvedId);
    if (attr?.raw_value) {
      return { id: `company:${attr.raw_value.trim().toLowerCase()}`, name: attr.raw_value.trim() };
    }

    const emailIdent = db.prepare(
      `SELECT i.native_id
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed') AND i.channel = 'email'
       LIMIT 1`,
    ).get(resolvedId);
    if (emailIdent?.native_id?.includes('@')) {
      const domain = emailIdent.native_id.split('@')[1].toLowerCase();
      if (domain && !PUBLIC_EMAIL_DOMAINS_FOR_ORG.has(domain)) {
        return { id: `domain:${domain}`, name: domain };
      }
    }
    return null;
  }

  function enrichBriefRow(row) {
    const candidate = safeParseJson(row.candidate_json) || {};
    const review = row.review_json ? safeParseJson(row.review_json) : null;
    const company = resolvePersonCompany(row.person_id, row.project_org_id);
    const evRow = db.prepare(
      `SELECT ev.id AS event_id, ev.title AS event_title
       FROM evidence e
       JOIN event ev ON ev.source_version_id = e.source_version_id
       WHERE e.work_item_id = ?
       ORDER BY ev.occurred_at DESC
       LIMIT 1`,
    ).get(row.id);

    return {
      ...row,
      company_id: company?.id || null,
      company_name: company?.name || null,
      companyName: company?.name || null,
      event_id: evRow?.event_id || row.opportunity_id || row.id,
      event_title: evRow?.event_title || row.title,
      candidate,
      review,
    };
  }

  function queryBrief() {
    const items = db.prepare(
      `SELECT wi.*, p.display_name AS person_name, pr.name AS project_name, pr.organization_id AS project_org_id
       FROM work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    ).all().map(enrichBriefRow);
    return { items };
  }

  async function getWorkItemWithEvidence(workItemId) {
    const item = db.prepare(
      `SELECT wi.*, p.display_name AS person_name, pr.name AS project_name, pr.organization_id AS project_org_id
       FROM work_item wi
       LEFT JOIN person p ON p.id = wi.person_id
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.id = ?`,
    ).get(workItemId);
    if (!item) return null;

    const evidenceRows = db.prepare(
      `SELECT e.id, e.quote, e.anchor_json,
              sv.id AS source_version_id, sv.connection_id, sv.channel, sv.native_id, sv.version,
              sv.content_hash, sv.file_path, sv.occurred_at, sv.retracted, sv.allowed_scope,
              c.display_name AS connection_name, c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       WHERE e.work_item_id = ?`,
    ).all(workItemId);

    const hydratedEvidence = [];
    for (const row of evidenceRows) {
      const isUnauthorized = row.connection_status === 'revoked' || row.allowed_scope === 'revoked';
      if (isUnauthorized) {
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: false,
          availability: 'unauthorized',
          quote: null,
          originalText: null,
          sender: null,
          metadata: {},
        });
        continue;
      }

      try {
        const original = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: true,
          availability: 'available',
          quote: row.quote,
          originalText: original.text,
          sender: original.sender,
          metadata: original.metadata || {},
        });
      } catch {
        hydratedEvidence.push({
          id: row.id,
          sourceVersionId: row.source_version_id,
          channel: row.channel,
          nativeId: row.native_id,
          version: row.version,
          occurredAt: row.occurred_at,
          sourceName: row.connection_name || row.connection_id,
          retracted: Boolean(row.retracted),
          authorized: true,
          availability: 'missing',
          quote: row.quote,
          originalText: null,
          sender: null,
          metadata: {},
        });
      }
    }

    const company = resolvePersonCompany(item.person_id, item.project_org_id);
    return {
      ...item,
      company_id: company?.id || null,
      companyName: company?.name || null,
      candidate: safeParseJson(item.candidate_json) || {},
      review: item.review_json ? safeParseJson(item.review_json) : null,
      evidence: hydratedEvidence,
    };
  }

  function getPerson(personId) {
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;
    const person = db.prepare('SELECT * FROM person WHERE id = ?').get(resolvedId);
    const identities = db.prepare(
      `SELECT i.*, il.status AS link_status, il.method AS link_method, il.score AS link_score, il.version AS link_version
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       WHERE il.person_id = ? AND il.status IN ('auto', 'confirmed')
       ORDER BY i.channel, i.native_id`,
    ).all(resolvedId);
    return { ...person, identities };
  }

  async function getPersonTimeline(personId) {
    const basePerson = getPerson(personId);
    if (!basePerson) return null;
    const identIds = basePerson.identities.map((i) => i.id);

    const sourceRows = identIds.length
      ? db.prepare(
          `SELECT sv.*, c.display_name AS connection_name, c.status AS connection_status,
                  smc.has_unparsed_attachments
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
           WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')})
             AND sv.retracted = 0`,
        ).all(...identIds)
      : [];

    const timeline = [];
    for (const row of sourceRows) {
      const isUnauthorized = row.connection_status === 'revoked' || row.allowed_scope === 'revoked';
      let availability = 'available';
      let summary = null;
      let subject = null;
      let externalUrl = null;

      if (isUnauthorized) {
        availability = 'unauthorized';
      } else {
        try {
          const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          const cleanText = String(raw?.text || '').replace(/\s+/g, ' ').trim();
          summary = cleanText.length > 160 ? `${cleanText.slice(0, 160)}...` : cleanText;
          subject = raw?.metadata?.subject || null;
          externalUrl = raw?.metadata?.externalUrl || raw?.metadata?.url || null;
        } catch {
          availability = 'missing';
        }
      }

      timeline.push({
        id: row.id,
        sourceVersionId: row.id,
        channel: row.channel,
        sourceName: row.connection_name || row.connection_id,
        occurredAt: row.occurred_at,
        createdAt: row.created_at,
        authorized: !isUnauthorized,
        availability,
        externalUrl: !isUnauthorized && availability === 'available' ? externalUrl : null,
        subject,
        summary,
        hasUnparsedAttachments: Boolean(row.has_unparsed_attachments),
      });
    }

    timeline.sort((a, b) => {
      const ta = Date.parse(a.occurredAt);
      const tb = Date.parse(b.occurredAt);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      const cmpOcc = String(b.occurredAt || '').localeCompare(String(a.occurredAt || ''));
      if (cmpOcc !== 0) return cmpOcc;
      const cmpCreated = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      if (cmpCreated !== 0) return cmpCreated;
      return String(a.id).localeCompare(String(b.id));
    });

    return { person: basePerson, timeline };
  }

  function listConnections() {
    const connections = db.prepare('SELECT * FROM connection ORDER BY created_at ASC, id ASC').all();
    return connections.map((conn) => {
      const cursors = db.prepare(
        'SELECT coverage_status FROM sync_cursor WHERE connection_id = ?',
      ).all(conn.id);

      let coverageStatus = 'pending';
      if (conn.status === 'revoked') {
        coverageStatus = 'gap';
      } else if (cursors.length > 0) {
        if (cursors.some((c) => c.coverage_status === 'gap')) coverageStatus = 'gap';
        else if (cursors.some((c) => c.coverage_status === 'partial')) coverageStatus = 'partial';
        else coverageStatus = 'complete';
      }

      return {
        id: conn.id,
        channel: conn.channel,
        displayName: conn.display_name,
        status: conn.status,
        coverageStatus,
        lastSyncedAt: conn.last_synced_at,
      };
    });
  }

  function verifySessionTokenReadOnly(arg1, arg2 = {}) {
    const opts = typeof arg1 === 'string' ? { ...arg2, token: arg1 } : { ...(arg1 || {}) };
    const rawToken = typeof opts.token === 'string' ? opts.token.trim() : '';
    if (!rawToken) {
      return { valid: false, ok: false, error: 'session_revoked_or_invalid', session: null };
    }
    const tokenHash = hashSecret(rawToken);
    const row = db.prepare(
      `SELECT id, device_name, platform, status, created_at, last_seen_at, revoked_at
       FROM device_session WHERE token_hash = ?`,
    ).get(tokenHash);
    if (!row || row.status !== 'active') {
      return {
        valid: false,
        ok: false,
        error: 'session_revoked_or_invalid',
        session: row
          ? {
              id: row.id,
              deviceName: row.device_name,
              platform: row.platform,
              status: row.status,
              createdAt: row.created_at,
              lastSeenAt: row.last_seen_at || null,
              revokedAt: row.revoked_at || null,
            }
          : null,
      };
    }
    return {
      valid: true,
      ok: true,
      session: {
        id: row.id,
        deviceName: row.device_name,
        platform: row.platform,
        status: row.status,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at || null,
        revokedAt: row.revoked_at || null,
      },
    };
  }

  return {
    db,
    vaultDir,
    queryBrief,
    getWorkItemWithEvidence,
    getPersonTimeline,
    listConnections,
    verifySessionToken: verifySessionTokenReadOnly,
    close: () => db.close(),
  };
}

function createReadTools(store) {
  // The UI views include data from multiple scopes. These queries supply the
  // current authorization and provenance needed to project them for MCP.
  const sourceById = store.db.prepare(`
    SELECT sv.connection_id, sv.sender_identity_id, sv.file_path, sv.content_hash,
           sv.allowed_scope, sv.retracted, c.status AS connection_status,
           latest.retracted AS latest_retracted, latest.allowed_scope AS latest_allowed_scope
    FROM source_version sv JOIN connection c ON c.id = sv.connection_id
    JOIN source_version latest ON latest.id = (
      SELECT id FROM source_version
      WHERE connection_id = sv.connection_id AND native_id = sv.native_id
      ORDER BY version DESC LIMIT 1
    )
    WHERE sv.id = ?
  `);
  const evidenceByItem = store.db.prepare('SELECT id, source_version_id FROM evidence WHERE work_item_id = ?');
  const runsByItem = store.db.prepare(`
    SELECT id, publish_key, evidence_versions_json, allowed_source_ids_json, candidate_json, created_at
    FROM judgment_run
    WHERE work_item_id = ?
    ORDER BY created_at DESC, rowid DESC
  `);
  const latestStatusDecisionByItem = store.db.prepare(`
    SELECT action, created_at FROM decision
    WHERE work_item_id = ? AND action IN ('close', 'mute')
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `);
  const sourcesByPerson = store.db.prepare(`
    SELECT sv.id FROM identity_link il
    JOIN source_version sv ON sv.sender_identity_id = il.identity_id
    WHERE il.person_id = ?
  `);

  function visibleSource(id, allowedSourceIds) {
    if (typeof id !== 'string' || (allowedSourceIds && !allowedSourceIds.has(id))) return null;
    const source = sourceById.get(id);
    if (!source || source.retracted || source.latest_retracted ||
        source.allowed_scope !== 'default' || source.latest_allowed_scope !== 'default' ||
        !VISIBLE_CONNECTION_STATUSES.includes(source.connection_status)) {
      return null;
    }
    return source;
  }

  function projectItem(item, evidence, sourceFor) {
    const ids = evidence.map((entry) => entry.source_version_id);
    const visibleIds = ids.filter(sourceFor);
    if (visibleIds.length === 0) return null;

    // Card text is derived from the entire judgment input, including sources
    // absent from the final citations. Avoid guessing which sentences are safe.
    const safeDetails = visibleIds.length === ids.length && hasVisibleInputs(item, evidence, sourceFor);
    const summary = {
      id: item.id,
      status: item.status,
      updatedAt: item.updated_at,
      title: safeDetails ? item.title : null,
      summary: safeDetails ? item.summary : null,
      detailsRestricted: !safeDetails,
    };
    if (!safeDetails) return summary;

    // Directory labels incorporate identity attributes across source scopes.
    const profileSources = item.person_id ? sourcesByPerson.all(item.person_id) : [];
    const safeProfile = profileSources.length > 0 && profileSources.every(({ id }) => sourceFor(id));
    const safeCompany = item.project_org_id || safeProfile;
    return {
      ...summary,
      personId: item.person_id,
      personName: safeProfile ? item.person_name : null,
      projectId: item.project_id,
      projectName: item.project_name,
      companyId: safeCompany ? (item.company_id ?? null) : null,
      companyName: safeCompany ? item.companyName : null,
      eventId: item.event_id ?? null,
      eventTitle: item.event_title ?? null,
      recommendation: typeof item.candidate?.recommendation === 'string' ? item.candidate.recommendation : null,
      strategy: typeof item.candidate?.strategy === 'string' ? item.candidate.strategy : null,
      nextStep: typeof item.candidate?.nextStep === 'string' ? item.candidate.nextStep : null,
    };
  }

  function hasVisibleInputs(item, evidence, sourceFor) {
    const citations = item.candidate?.citations ?? [];
    if (!Array.isArray(citations) || !citations.every((citation) => sourceFor(citation?.sourceId))) return false;

    const runs = runsByItem.all(item.id);
    if (runs.length === 0) return false;

    const run = runs[0];
    if (typeof item.publish_key === 'string' && item.publish_key.length > 0 && run.publish_key !== item.publish_key) {
      return false;
    }

    const runMs = Date.parse(run.created_at);
    const updatedMs = Date.parse(item.updated_at);
    if (!Number.isFinite(runMs) || !Number.isFinite(updatedMs)) return false;

    let runCandidate = null;
    if (run.candidate_json !== null && run.candidate_json !== undefined) {
      try {
        runCandidate = JSON.parse(run.candidate_json);
      } catch {
        return false;
      }
      if (!isObject(runCandidate)) return false;
      if (typeof runCandidate.title === 'string' && runCandidate.title !== item.title) return false;
      if (typeof runCandidate.summary === 'string' && runCandidate.summary !== item.summary) return false;
      if (typeof runCandidate.recommendation === 'string' && runCandidate.recommendation !== item.candidate?.recommendation) {
        return false;
      }
      if (typeof runCandidate.strategy === 'string' && runCandidate.strategy !== item.candidate?.strategy) {
        return false;
      }
      if (typeof runCandidate.nextStep === 'string' && runCandidate.nextStep !== item.candidate?.nextStep) {
        return false;
      }
      const runCitations = runCandidate.citations ?? [];
      if (!Array.isArray(runCitations) || !runCitations.every((citation) => sourceFor(citation?.sourceId))) {
        return false;
      }
      if (citations.length > 0 || runCitations.length > 0) {
        const itemCiteIds = citations.map((c) => c?.sourceId).sort();
        const runCiteIds = runCitations.map((c) => c?.sourceId).sort();
        if (itemCiteIds.length !== runCiteIds.length || itemCiteIds.some((id, idx) => id !== runCiteIds[idx])) {
          return false;
        }
      }
    }

    // Bind judgment_run strictly to the work item's current revision:
    // if work_item.updated_at advanced after judgment_run.created_at, only allow
    // a status-only close/mute decision recorded at updated_at when candidate matches.
    if (updatedMs > runMs) {
      const statusDecision = latestStatusDecisionByItem.get(item.id);
      const isStatusOnlyDecision = Boolean(
        statusDecision &&
        statusDecision.created_at === item.updated_at &&
        runCandidate !== null,
      );
      if (!isStatusOnlyDecision) return false;
    }

    try {
      const evidenceVersions = JSON.parse(run.evidence_versions_json);
      const allowedSourceIds = JSON.parse(run.allowed_source_ids_json);
      if (!Array.isArray(evidenceVersions) || !Array.isArray(allowedSourceIds)) return false;
      if (evidenceVersions.length === 0 || allowedSourceIds.length === 0) return false;

      const runSourceIds = new Set([
        ...evidenceVersions.map((entry) => entry?.id).filter((id) => typeof id === 'string'),
        ...allowedSourceIds.filter((id) => typeof id === 'string'),
      ]);

      // Every current evidence row and candidate citation must be accounted for in this judgment_run.
      for (const ev of evidence) {
        if (!runSourceIds.has(ev.source_version_id)) return false;
      }
      for (const citation of citations) {
        if (!runSourceIds.has(citation?.sourceId)) return false;
      }

      return evidenceVersions.every((entry) => sourceFor(entry?.id)) &&
        allowedSourceIds.every(sourceFor);
    } catch {
      return false;
    }
  }

  function listBrief({ status = 'all', groupBy = null, q = '' }, sourceFor) {
    const keyword = q.trim().toLowerCase();
    const matching = store.queryBrief().items
      .map((item) => projectItem(item, evidenceByItem.all(item.id), sourceFor))
      .filter((item) => item && [
        item.title, item.summary, item.personName, item.projectName,
        item.companyName, item.recommendation, item.nextStep,
      ].join('\n').toLowerCase().includes(keyword));

    const counts = Object.fromEntries(ITEM_STATUSES.map((state) => [state, 0]));
    for (const item of matching) {
      if (Object.hasOwn(counts, item.status)) counts[item.status] += 1;
    }
    counts.total = matching.length;
    counts.pending = PENDING_STATUSES.reduce((total, state) => total + counts[state], 0);

    const items = matching.filter((item) => status === 'all' || item.status === status ||
      (status === 'pending' && PENDING_STATUSES.includes(item.status)));
    return { items, groups: groupItems(items, groupBy), counts, status, groupBy };
  }

  async function getWorkItemEvidence({ workItemId }, sourceFor) {
    if (!evidenceByItem.all(workItemId).some(({ source_version_id }) => sourceFor(source_version_id))) return null;
    const detail = await store.getWorkItemWithEvidence(workItemId);
    if (!detail) return null;
    const currentEvidence = evidenceByItem.all(workItemId);
    const currentIds = new Set(currentEvidence.map(({ id }) => id));
    const evidence = detail.evidence
      .filter((entry) => entry.authorized && !entry.retracted && currentIds.has(entry.id) && sourceFor(entry.sourceVersionId))
      .map(projectCitation);
    if (evidence.length === 0) return null;
    const item = projectItem(detail, currentEvidence, sourceFor);
    return item ? { item: { ...item, evidence } } : null;
  }

  async function getPersonTimeline({ personId }, sourceFor) {
    const detail = await store.getPersonTimeline(personId);
    if (!detail) return null;

    const nameReads = new Map();
    const entries = [];
    for (const entry of detail.timeline) {
      const { sourceVersionId } = entry;
      const source = sourceFor(sourceVersionId);
      if (!entry.authorized || !source) continue;
      const identityId = source.sender_identity_id;
      entries.push({ entry, identityId });
      if (entry.availability === 'available' && !nameReads.has(identityId)) {
        // The latest name in the identity table may come from a hidden source.
        const name = readEvidenceFile(store.vaultDir, source.file_path, source.content_hash)
          .then(({ sender }) => ({
            identityId,
            sourceVersionId,
            displayName: typeof sender?.displayName === 'string' ? sender.displayName : null,
          }))
          .catch(() => null);
        nameReads.set(identityId, name);
      }
    }

    const names = await Promise.all(nameReads.values());
    const liveEntries = entries.filter(({ entry }) => sourceFor(entry.sourceVersionId));
    if (liveEntries.length === 0) return null;
    const liveIds = new Set(liveEntries.map(({ identityId }) => identityId));
    const liveNames = new Map(names
      .filter((entry) => entry && sourceFor(entry.sourceVersionId))
      .map(({ identityId, displayName }) => [identityId, displayName]));
    const identities = detail.person.identities
      .filter(({ id }) => liveIds.has(id))
      .map(({ id, channel, native_id: nativeId }) => ({ id, channel, nativeId, displayName: liveNames.get(id) || nativeId }));

    return {
      person: { id: detail.person.id, displayName: identities[0]?.displayName ?? null, identities },
      timeline: liveEntries.map(({ entry }) => projectTimelineEntry(entry)),
    };
  }

  function getSyncStatus(allowedSourceIds, sourceFor) {
    const connectionIds = allowedSourceIds && new Set([...allowedSourceIds]
      .map((id) => sourceFor(id)?.connection_id).filter(Boolean));
    const connections = store.listConnections()
      .filter(({ id, status }) => VISIBLE_CONNECTION_STATUSES.includes(status) && (!connectionIds || connectionIds.has(id)))
      .map(({ id, channel, displayName, status, coverageStatus, lastSyncedAt }) => (
        { id, channel, displayName, status, coverageStatus, lastSyncedAt }
      ));
    const gaps = connections.filter(({ coverageStatus }) => coverageStatus !== 'complete')
      .map(({ id, coverageStatus }) => ({ connectionId: id, coverageStatus }));
    return { connections, gaps };
  }

  const handlers = new Map([
    ['briefdesk_list_brief', listBrief],
    ['briefdesk_get_work_item_evidence', getWorkItemEvidence],
    ['briefdesk_get_person_timeline', getPersonTimeline],
    ['briefdesk_get_sync_status', (_args, sourceFor, allowedIds) => getSyncStatus(allowedIds, sourceFor)],
  ]);

  return (name, args, allowedIds) => handlers.get(name)(args, (id) => visibleSource(id, allowedIds), allowedIds);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolResult(data, errorMessage) {
  if (data === null) return { content: [{ type: 'text', text: errorMessage }], isError: true };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

/** Create one MCP session. Use a separate server for each transport connection. */
export function createMcpServer({ store, sessionToken, allowedSourceIds } = {}) {
  if (!validSourceIds(allowedSourceIds)) throw new TypeError('allowedSourceIds must be an array of source version IDs');
  const instanceScope = narrowSources(null, allowedSourceIds);
  const readTool = createReadTools(store);
  let session = null;

  function authorized(token, suppliedToken) {
    if (suppliedToken !== undefined && !constantTimeEqual(token, suppliedToken)) return false;
    return verifySessionToken(store, { token, touchLastSeen: false }).valid === true;
  }

  async function handleRequest(request) {
    const rawId = request?.id;
    const isId = typeof rawId === 'string' || Number.isInteger(rawId);
    const id = isId ? rawId : null;
    if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return rpcError(id, -32600, 'Invalid Request');
    }
    if (!Object.hasOwn(request, 'id')) return null;
    if (!isId) return rpcError(null, -32600, 'Invalid Request');

    const { method, params = {} } = request;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const unauthorized = () => rpcError(id, -32001, 'session_revoked_or_invalid');
    if (!isObject(params) || (params._meta !== undefined && !isObject(params._meta))) {
      return rpcError(id, -32602, 'Invalid params');
    }

    try {
      const suppliedToken = params._meta?.[TOKEN_KEY];
      if (method === 'ping') {
        return session && !authorized(session.token, suppliedToken) ? unauthorized() : reply({});
      }
      if (method === 'initialize') {
        const token = sessionToken ?? suppliedToken;
        if (!authorized(token, suppliedToken)) return unauthorized();
        if (session) return rpcError(id, -32002, 'MCP session already initialized');
        const requestedIds = params._meta?.[SCOPE_KEY];
        if (typeof params.protocolVersion !== 'string' || !validSourceIds(requestedIds)) {
          return rpcError(id, -32602, 'Invalid initialization params');
        }
        session = { token, allowedIds: narrowSources(instanceScope, requestedIds) };
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'briefdesk', version: '0.1.0' },
        });
      }

      if (method !== 'tools/list' && method !== 'tools/call') return rpcError(id, -32601, 'Method not found');
      if (!session || !authorized(session.token, suppliedToken)) return unauthorized();
      if (method === 'tools/list') return reply({ tools: TOOLS });

      const { name, arguments: args = {} } = params;
      const schema = TOOL_SCHEMAS.get(name);
      if (!schema) return rpcError(id, -32602, 'Unknown tool');
      if (validateSchema(args, schema).length || Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key))) {
        return rpcError(id, -32602, 'Invalid tool arguments');
      }

      const data = await readTool(name, args, narrowSources(session.allowedIds, args.allowedSourceIds));
      // Vault reads can yield while another process revokes the session.
      if (!authorized(session.token, suppliedToken)) return unauthorized();
      const errorMessage = name === 'briefdesk_get_work_item_evidence' ? 'work_item_not_found' : 'person_not_found';
      return reply(toolResult(data, errorMessage));
    } catch {
      return rpcError(id, -32603, 'Internal error');
    }
  }

  return { handleRequest };
}
