import { randomUUID } from 'node:crypto';
import {
  RELATION_TYPES,
  resolveEffectiveTier,
  tierRankOf,
} from '../../shared/contact-tiers.mjs';
import { withImmediateTransaction } from '../schema.mjs';
import { nowIso, orderedPair } from './shared.mjs';

const RELATION_TYPE_SET = new Set(RELATION_TYPES);
const RELATION_STATUS_SET = new Set(['confirmed', 'suggested', 'rejected']);

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false;
  }
}

function parseYmOrDate(val) {
  if (!val) return null;
  const s = String(val).trim();
  const m = s.match(/^(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : 1;
  const day = m[3] ? Number(m[3]) : 1;
  return Date.UTC(year, Math.max(0, month - 1), Math.max(1, day));
}

function formatPeriod(since, until) {
  if (!since && !until) return '';
  const fmt = (v) => String(v || '').slice(0, 7);
  return `${fmt(since) || '起始未知'} 至 ${until ? fmt(until) : '今'}`;
}

function checkPeriodOverlap(aSince, aUntil, bSince, bUntil) {
  const a0 = parseYmOrDate(aSince);
  const b0 = parseYmOrDate(bSince);
  if (a0 === null && b0 === null) return null;
  const farFuture = Date.UTC(2999, 11, 31);
  const sA = a0 ?? 0;
  const eA = aUntil ? (parseYmOrDate(aUntil) ?? farFuture) : farFuture;
  const sB = b0 ?? 0;
  const eB = bUntil ? (parseYmOrDate(bUntil) ?? farFuture) : farFuture;
  return sA <= eB && sB <= eA;
}

function loadPersonCompactMap(db, ids, hasPersonTier) {
  const map = new Map();
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (!uniqueIds.length) return map;
  const placeholders = uniqueIds.map(() => '?').join(',');
  const tierCols = hasPersonTier ? 'p.tier, p.tier_source,' : "'B' AS tier, 'system' AS tier_source,";
  const rows = db.prepare(
    `SELECT p.id, p.display_name, p.priority, ${tierCols}
            (SELECT a.title FROM affiliation a WHERE a.person_id = p.id ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC LIMIT 1) AS title,
            (SELECT o.name FROM affiliation a JOIN organization o ON o.id = a.organization_id WHERE a.person_id = p.id ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC LIMIT 1) AS company
     FROM person p
     WHERE p.id IN (${placeholders}) AND p.merged_into IS NULL`,
  ).all(...uniqueIds);
  for (const row of rows) {
    map.set(row.id, {
      personId: row.id,
      displayName: row.display_name,
      tier: resolveEffectiveTier(row),
      title: row.title || null,
      company: row.company || null,
    });
  }
  return map;
}

export function buildRelationGraphSafe(db, resolvedPersonId, company = null, hasRelTable = null, selfAffiliations = null) {
  const relExists = hasRelTable !== null ? hasRelTable : hasTable(db, 'person_relation');
  const hasPersonTier = hasColumn(db, 'person', 'tier');

  const managers = [];
  const directReports = [];
  const assistants = [];
  const assistsPeople = [];
  const introducedBy = [];
  const introducedPeople = [];
  const partners = [];
  const suggestedRelations = [];

  if (relExists) {
    const relRows = db.prepare(
      `SELECT id, from_person_id, to_person_id, relation_type, status, source,
              evidence_source_version_id, note, created_at, updated_at
       FROM person_relation
       WHERE (from_person_id = ? OR to_person_id = ?)
         AND status IN ('confirmed', 'suggested')
       ORDER BY status ASC, updated_at DESC`,
    ).all(resolvedPersonId, resolvedPersonId);

    const peerIds = [];
    for (const r of relRows) {
      peerIds.push(r.from_person_id === resolvedPersonId ? r.to_person_id : r.from_person_id);
    }

    // Look one extra hop upstream for introduced_by chains (second-degree path)
    const introducerIds = relRows
      .filter((r) => r.from_person_id === resolvedPersonId && r.relation_type === 'introduced_by' && r.status === 'confirmed')
      .map((r) => r.to_person_id);
    const secondHopRows = introducerIds.length
      ? db.prepare(
          `SELECT from_person_id, to_person_id FROM person_relation
           WHERE from_person_id IN (${introducerIds.map(() => '?').join(',')})
             AND relation_type = 'introduced_by' AND status = 'confirmed'`,
        ).all(...introducerIds)
      : [];
    const secondHopByIntroducer = new Map();
    for (const row of secondHopRows) {
      if (row.to_person_id === resolvedPersonId) continue;
      if (!secondHopByIntroducer.has(row.from_person_id)) {
        secondHopByIntroducer.set(row.from_person_id, row.to_person_id);
      }
      peerIds.push(row.to_person_id);
    }

    const personMap = loadPersonCompactMap(db, peerIds, hasPersonTier);
    const seenPartners = new Set();

    for (const r of relRows) {
      const isFromSelf = r.from_person_id === resolvedPersonId;
      const otherId = isFromSelf ? r.to_person_id : r.from_person_id;
      const peer = personMap.get(otherId);
      if (!peer) continue;
      const item = {
        relationId: r.id,
        relationType: r.relation_type,
        direction: isFromSelf ? 'outgoing' : 'incoming',
        ...peer,
        status: r.status,
        source: r.source,
        note: r.note || '',
        evidenceSourceVersionId: r.evidence_source_version_id || null,
        updatedAt: r.updated_at,
      };
      if (r.status === 'suggested') {
        suggestedRelations.push(item);
        continue;
      }
      if (r.relation_type === 'reports_to') {
        if (isFromSelf) managers.push(item);
        else directReports.push(item);
      } else if (r.relation_type === 'assistant_of') {
        if (isFromSelf) assistsPeople.push(item);
        else assistants.push(item);
      } else if (r.relation_type === 'introduced_by') {
        if (isFromSelf) {
          const upstreamId = secondHopByIntroducer.get(otherId);
          const upstream = upstreamId ? personMap.get(upstreamId) : null;
          introducedBy.push({
            ...item,
            introPath: upstream
              ? [{ personId: upstream.personId, displayName: upstream.displayName, tier: upstream.tier }]
              : [],
          });
        } else {
          introducedPeople.push(item);
        }
      } else if (r.relation_type === 'partner_with') {
        if (!seenPartners.has(otherId)) {
          seenPartners.add(otherId);
          partners.push(item);
        }
      }
    }
  }

  // Current colleagues & Alumni (former colleagues via shared affiliation)
  const myAffs = Array.isArray(selfAffiliations)
    ? selfAffiliations
    : db.prepare(
        `SELECT a.id, a.organization_id AS organizationId, o.name AS company, a.title,
                a.valid_from AS since, a.valid_to AS until,
                CASE WHEN a.valid_to IS NULL THEN 1 ELSE 0 END AS current
         FROM affiliation a JOIN organization o ON o.id = a.organization_id
         WHERE a.person_id = ?`,
      ).all(resolvedPersonId);

  const currentColleaguesMap = new Map();
  const alumniMap = new Map();

  const myOrgIds = [...new Set(myAffs.map((a) => a.organizationId).filter(Boolean))];
  if (myOrgIds.length > 0) {
    const placeholders = myOrgIds.map(() => '?').join(',');
    const tierCols = hasPersonTier ? 'p.tier, p.tier_source,' : "'B' AS tier, 'system' AS tier_source,";
    const orgPeers = db.prepare(
      `SELECT a.person_id, a.organization_id, o.name AS company, a.title, a.valid_from, a.valid_to,
              p.display_name, p.priority, ${tierCols}
              CASE WHEN a.valid_to IS NULL THEN 1 ELSE 0 END AS is_current
       FROM affiliation a
       JOIN organization o ON o.id = a.organization_id
       JOIN person p ON p.id = a.person_id
       WHERE a.organization_id IN (${placeholders})
         AND a.person_id != ?
         AND p.merged_into IS NULL`,
    ).all(...myOrgIds, resolvedPersonId);

    const myAffByOrg = new Map();
    for (const a of myAffs) {
      if (!myAffByOrg.has(a.organizationId)) myAffByOrg.set(a.organizationId, []);
      myAffByOrg.get(a.organizationId).push(a);
    }

    for (const op of orgPeers) {
      const mineList = myAffByOrg.get(op.organization_id) || [];
      const bothCurrent = mineList.some((m) => !m.until) && Boolean(op.is_current);
      const tier = resolveEffectiveTier(op);
      if (bothCurrent) {
        if (!currentColleaguesMap.has(op.person_id)) {
          currentColleaguesMap.set(op.person_id, {
            personId: op.person_id,
            displayName: op.display_name,
            tier,
            title: op.title || null,
            company: op.company,
            organizationId: op.organization_id,
          });
        }
      } else {
        const bestMine = mineList.find((m) => checkPeriodOverlap(m.since, m.until, op.valid_from, op.valid_to)) || mineList[0];
        const overlap = bestMine ? checkPeriodOverlap(bestMine.since, bestMine.until, op.valid_from, op.valid_to) : null;
        if (!alumniMap.has(op.person_id) && !currentColleaguesMap.has(op.person_id)) {
          alumniMap.set(op.person_id, {
            personId: op.person_id,
            displayName: op.display_name,
            tier,
            title: op.title || null,
            company: op.company,
            organizationId: op.organization_id,
            selfPeriod: bestMine ? formatPeriod(bestMine.since, bestMine.until) : '',
            peerPeriod: formatPeriod(op.valid_from, op.valid_to),
            overlap,
          });
        }
      }
    }
  }

  // Fallback same-company colleagues via email domain or identity_attr when no affiliation row exists
  if (company?.name) {
    const targetName = company.name.toLowerCase();
    const tierCols = hasPersonTier ? 'p.tier, p.tier_source,' : "'B' AS tier, 'system' AS tier_source,";
    const domainPeers = db.prepare(
      `SELECT DISTINCT p.id AS person_id, p.display_name, p.priority, ${tierCols}
              (SELECT a.title FROM affiliation a WHERE a.person_id = p.id ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.valid_from DESC LIMIT 1) AS title
       FROM person p
       WHERE p.merged_into IS NULL AND p.id != ?
         AND (
           EXISTS (
             SELECT 1 FROM identity_link il
             JOIN identity_attr ia ON ia.identity_id = il.identity_id
             WHERE il.person_id = p.id AND il.status IN ('auto', 'confirmed')
               AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org')
               AND lower(trim(ia.raw_value)) = ?
           )
           OR EXISTS (
             SELECT 1 FROM identity_link il
             JOIN identity i ON i.id = il.identity_id
             WHERE il.person_id = p.id AND il.status IN ('auto', 'confirmed')
               AND i.channel = 'email'
               AND instr(i.native_id, '@') > 0
               AND lower(substr(i.native_id, instr(i.native_id, '@') + 1)) = ?
           )
         )`,
    ).all(resolvedPersonId, targetName, targetName);
    for (const dp of domainPeers) {
      if (currentColleaguesMap.has(dp.person_id) || alumniMap.has(dp.person_id)) continue;
      currentColleaguesMap.set(dp.person_id, {
        personId: dp.person_id,
        displayName: dp.display_name,
        tier: resolveEffectiveTier(dp),
        title: dp.title || null,
        company: company.name,
        organizationId: company.id || null,
      });
    }
  }

  // Remove any person from alumni if they became a current colleague via another org
  for (const colId of currentColleaguesMap.keys()) {
    alumniMap.delete(colId);
  }

  // Project peers (shared projects via source_version / work_item / work_item_participant)
  const hasPartTable = hasTable(db, 'work_item_participant');
  const myProjects = db.prepare(
    `SELECT DISTINCT pr.id, pr.name
     FROM project pr
     WHERE pr.id IN (
       SELECT sv.project_id FROM source_version sv
       JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
       WHERE il.person_id = ? AND sv.retracted = 0 AND sv.project_id IS NOT NULL
       UNION
       SELECT wi.project_id FROM work_item wi
       WHERE wi.person_id = ? AND wi.project_id IS NOT NULL
       ${hasPartTable ? `UNION SELECT wi.project_id FROM work_item_participant wip JOIN work_item wi ON wi.id = wip.work_item_id WHERE wip.person_id = ? AND wip.is_removed = 0 AND wi.project_id IS NOT NULL` : ''}
     )`,
  ).all(...(hasPartTable ? [resolvedPersonId, resolvedPersonId, resolvedPersonId] : [resolvedPersonId, resolvedPersonId]));

  const projectPeersMap = new Map();
  if (myProjects.length > 0) {
    const projectIds = myProjects.map((p) => p.id);
    const projectNameMap = new Map(myProjects.map((p) => [p.id, p.name]));
    const placeholders = projectIds.map(() => '?').join(',');
    const tierCols = hasPersonTier ? 'p.tier, p.tier_source,' : "'B' AS tier, 'system' AS tier_source,";
    const peerRows = db.prepare(
      `SELECT DISTINCT p.id AS person_id, p.display_name, p.priority, ${tierCols} sv.project_id
       FROM source_version sv
       JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
       JOIN person p ON p.id = il.person_id
       WHERE sv.project_id IN (${placeholders}) AND sv.retracted = 0
         AND p.merged_into IS NULL AND p.id != ?
       UNION
       SELECT DISTINCT p.id AS person_id, p.display_name, p.priority, ${tierCols} wi.project_id
       FROM work_item wi
       JOIN person p ON p.id = wi.person_id
       WHERE wi.project_id IN (${placeholders})
         AND p.merged_into IS NULL AND p.id != ?
       ${hasPartTable ? `UNION
       SELECT DISTINCT p.id AS person_id, p.display_name, p.priority, ${tierCols} wi.project_id
       FROM work_item_participant wip
       JOIN work_item wi ON wi.id = wip.work_item_id
       JOIN person p ON p.id = wip.person_id
       WHERE wi.project_id IN (${placeholders}) AND wip.is_removed = 0
         AND p.merged_into IS NULL AND p.id != ?` : ''}`,
    ).all(
      ...(hasPartTable
        ? [...projectIds, resolvedPersonId, ...projectIds, resolvedPersonId, ...projectIds, resolvedPersonId]
        : [...projectIds, resolvedPersonId, ...projectIds, resolvedPersonId]),
    );
    for (const row of peerRows) {
      if (!projectPeersMap.has(row.person_id)) {
        projectPeersMap.set(row.person_id, {
          personId: row.person_id,
          displayName: row.display_name,
          tier: resolveEffectiveTier(row),
          sharedProjects: [],
        });
      }
      const entry = projectPeersMap.get(row.person_id);
      if (row.project_id && !entry.sharedProjects.some((sp) => sp.id === row.project_id)) {
        entry.sharedProjects.push({ id: row.project_id, name: projectNameMap.get(row.project_id) || row.project_id });
      }
    }
  }

  const sortByTier = (a, b) => (
    tierRankOf(a.tier) - tierRankOf(b.tier) ||
    String(a.displayName || '').localeCompare(String(b.displayName || ''))
  );

  return {
    managers: managers.sort(sortByTier),
    directReports: directReports.sort(sortByTier),
    assistants: assistants.sort(sortByTier),
    assistsPeople: assistsPeople.sort(sortByTier),
    introducedBy: introducedBy.sort(sortByTier),
    introducedPeople: introducedPeople.sort(sortByTier),
    partners: partners.sort(sortByTier),
    suggestedRelations,
    currentColleagues: [...currentColleaguesMap.values()].sort(sortByTier),
    alumni: [...alumniMap.values()].sort(sortByTier),
    projectPeers: [...projectPeersMap.values()].sort((a, b) => (
      b.sharedProjects.length - a.sharedProjects.length || sortByTier(a, b)
    )),
  };
}

export function createRelationsModule({ db, identity }) {
  const { resolvePersonId } = identity;

  function findOrCreateOrganizationTx({ organizationId = null, companyName = '', domain = null }) {
    if (organizationId) {
      const row = db.prepare('SELECT * FROM organization WHERE id = ?').get(organizationId);
      if (!row) throw new Error('organization_not_found');
      return row;
    }
    const cleanName = String(companyName || '').trim();
    if (!cleanName) throw new Error('company_name_required');
    const existing = db.prepare(
      'SELECT * FROM organization WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1',
    ).get(cleanName);
    if (existing) return existing;

    const id = `org_${randomUUID().slice(0, 12)}`;
    const domains = domain ? [String(domain).trim().toLowerCase()] : [];
    db.prepare(
      `INSERT INTO organization (id, name, domains_json, aliases_json)
       VALUES (?, ?, ?, '[]')`,
    ).run(id, cleanName, JSON.stringify(domains));
    return { id, name: cleanName, domains_json: JSON.stringify(domains), aliases_json: '[]' };
  }

  function updatePersonProfile({ personId, profile = {}, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');

      if (Object.hasOwn(profile, 'displayName') && String(profile.displayName || '').trim()) {
        db.prepare('UPDATE person SET display_name = ? WHERE id = ?')
          .run(String(profile.displayName).trim().slice(0, 120), resolvedId);
      }

      const existing = db.prepare('SELECT * FROM person_profile WHERE person_id = ?').get(resolvedId);
      const pick = (camelKey, colName) => {
        if (Object.hasOwn(profile, camelKey)) {
          const val = profile[camelKey];
          const trimmed = val === null || val === undefined ? '' : String(val).trim();
          return trimmed || null;
        }
        return existing ? existing[colName] : null;
      };

      const next = {
        job_title: pick('jobTitle', 'job_title'),
        company_name: pick('companyName', 'company_name'),
        department: pick('department', 'department'),
        email: pick('email', 'email'),
        phone: pick('phone', 'phone'),
        city: pick('city', 'city'),
        birth_month: pick('birthMonth', 'birth_month'),
        notes: pick('notes', 'notes'),
      };

      db.prepare(
        `INSERT INTO person_profile
         (person_id, job_title, company_name, department, email, phone, city, birth_month, notes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(person_id) DO UPDATE SET
           job_title = excluded.job_title,
           company_name = excluded.company_name,
           department = excluded.department,
           email = excluded.email,
           phone = excluded.phone,
           city = excluded.city,
           birth_month = excluded.birth_month,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
      ).run(
        resolvedId,
        next.job_title,
        next.company_name,
        next.department,
        next.email,
        next.phone,
        next.city,
        next.birth_month,
        next.notes,
        timestamp,
      );

      return {
        ok: true,
        personId: resolvedId,
        profile: {
          jobTitle: next.job_title,
          companyName: next.company_name,
          department: next.department,
          email: next.email,
          phone: next.phone,
          city: next.city,
          birthMonth: next.birth_month,
          notes: next.notes,
          updatedAt: timestamp,
        },
      };
    });
  }

  function listPersonAffiliations(personId) {
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;
    return db.prepare(
      `SELECT a.id, a.organization_id AS organizationId, o.name AS company, a.title,
              a.department, a.valid_from AS since, a.valid_to AS until,
              a.is_primary AS isPrimary, a.source,
              CASE WHEN a.valid_to IS NULL THEN 1 ELSE 0 END AS current
       FROM affiliation a JOIN organization o ON o.id = a.organization_id
       WHERE a.person_id = ?
       ORDER BY current DESC, a.is_primary DESC, a.valid_from DESC, o.name`,
    ).all(resolvedId).map((row) => ({ ...row, isPrimary: Boolean(row.isPrimary), current: Boolean(row.current) }));
  }

  function addAffiliation({
    personId,
    companyName = '',
    organizationId = null,
    title = null,
    department = null,
    validFrom = null,
    validTo = null,
    isPrimary = false,
    source = 'user',
  }) {
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const org = findOrCreateOrganizationTx({ organizationId, companyName });
      if (isPrimary) {
        db.prepare('UPDATE affiliation SET is_primary = 0 WHERE person_id = ?').run(resolvedId);
      }
      const id = `aff_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO affiliation (id, person_id, organization_id, title, department, valid_from, valid_to, is_primary, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        resolvedId,
        org.id,
        title ? String(title).trim() : null,
        department ? String(department).trim() : null,
        validFrom ? String(validFrom).trim() : null,
        validTo ? String(validTo).trim() : null,
        isPrimary ? 1 : 0,
        source || 'user',
      );
      return {
        ok: true,
        affiliation: {
          id,
          personId: resolvedId,
          organizationId: org.id,
          company: org.name,
          title: title ? String(title).trim() : null,
          department: department ? String(department).trim() : null,
          since: validFrom ? String(validFrom).trim() : null,
          until: validTo ? String(validTo).trim() : null,
          isPrimary: Boolean(isPrimary),
          current: !validTo,
          source: source || 'user',
        },
        affiliations: listPersonAffiliations(resolvedId),
      };
    });
  }

  function updateAffiliation({
    personId,
    affiliationId,
    companyName,
    organizationId,
    title,
    department,
    validFrom,
    validTo,
    isPrimary,
  }) {
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const existing = db.prepare(
        'SELECT * FROM affiliation WHERE id = ? AND person_id = ?',
      ).get(affiliationId, resolvedId);
      if (!existing) throw new Error('affiliation_not_found');

      let nextOrgId = existing.organization_id;
      if (organizationId !== undefined || (companyName !== undefined && String(companyName || '').trim())) {
        const org = findOrCreateOrganizationTx({ organizationId: organizationId || null, companyName });
        nextOrgId = org.id;
      }

      const nextTitle = title !== undefined ? (String(title || '').trim() || null) : existing.title;
      const nextDept = department !== undefined ? (String(department || '').trim() || null) : existing.department;
      const nextFrom = validFrom !== undefined ? (String(validFrom || '').trim() || null) : existing.valid_from;
      const nextTo = validTo !== undefined ? (String(validTo || '').trim() || null) : existing.valid_to;
      const nextPrimary = isPrimary !== undefined ? (isPrimary ? 1 : 0) : existing.is_primary;
      if (nextPrimary === 1) {
        db.prepare('UPDATE affiliation SET is_primary = 0 WHERE person_id = ?').run(resolvedId);
      }

      db.prepare(
        `UPDATE affiliation
         SET organization_id = ?, title = ?, department = ?, valid_from = ?, valid_to = ?, is_primary = ?, source = 'user'
         WHERE id = ? AND person_id = ?`,
      ).run(nextOrgId, nextTitle, nextDept, nextFrom, nextTo, nextPrimary, affiliationId, resolvedId);

      return {
        ok: true,
        affiliations: listPersonAffiliations(resolvedId),
      };
    });
  }

  function deleteAffiliation({ personId, affiliationId }) {
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const res = db.prepare('DELETE FROM affiliation WHERE id = ? AND person_id = ?')
        .run(affiliationId, resolvedId);
      if (res.changes === 0) throw new Error('affiliation_not_found');
      return { ok: true, deleted: true, affiliations: listPersonAffiliations(resolvedId) };
    });
  }

  function getPersonRelations(personId) {
    const resolvedId = resolvePersonId(personId);
    if (!resolvedId) return null;
    return buildRelationGraphSafe(db, resolvedId);
  }

  function upsertPersonRelation({
    fromPersonId,
    toPersonId,
    relationType,
    status = 'confirmed',
    source = 'user',
    evidenceSourceVersionId = null,
    note = '',
    nowMs = Date.now(),
  }) {
    const normType = String(relationType || '').trim().toLowerCase();
    if (!RELATION_TYPE_SET.has(normType)) throw new Error('invalid_relation_type');
    const normStatus = String(status || 'confirmed').trim().toLowerCase();
    if (!RELATION_STATUS_SET.has(normStatus)) throw new Error('invalid_relation_status');

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const fromId = resolvePersonId(fromPersonId);
      const toId = resolvePersonId(toPersonId);
      if (!fromId || !toId) throw new Error('person_not_found');
      if (fromId === toId) throw new Error('self_relation_not_allowed');

      const [storeFrom, storeTo] = normType === 'partner_with'
        ? orderedPair(fromId, toId)
        : [fromId, toId];

      const existing = db.prepare(
        `SELECT id FROM person_relation WHERE from_person_id = ? AND to_person_id = ? AND relation_type = ?`,
      ).get(storeFrom, storeTo, normType);

      const id = existing ? existing.id : `prel_${randomUUID().slice(0, 12)}`;
      const cleanNote = String(note || '').trim().slice(0, 300);

      if (existing) {
        db.prepare(
          `UPDATE person_relation
           SET status = ?, source = ?, note = ?, evidence_source_version_id = COALESCE(?, evidence_source_version_id), updated_at = ?
           WHERE id = ?`,
        ).run(normStatus, source === 'rule' ? 'rule' : 'user', cleanNote, evidenceSourceVersionId || null, timestamp, id);
      } else {
        db.prepare(
          `INSERT INTO person_relation
           (id, from_person_id, to_person_id, relation_type, status, source, evidence_source_version_id, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, storeFrom, storeTo, normType, normStatus, source === 'rule' ? 'rule' : 'user', evidenceSourceVersionId || null, cleanNote, timestamp, timestamp);
      }

      return {
        ok: true,
        relation: {
          id,
          fromPersonId: storeFrom,
          toPersonId: storeTo,
          relationType: normType,
          status: normStatus,
          source: source === 'rule' ? 'rule' : 'user',
          note: cleanNote,
          evidenceSourceVersionId: evidenceSourceVersionId || null,
          updatedAt: timestamp,
        },
        relationGraph: buildRelationGraphSafe(db, fromId),
      };
    });
  }

  function updatePersonRelationStatus({ relationId, status, note, nowMs = Date.now() }) {
    const normStatus = String(status || '').trim().toLowerCase();
    if (!RELATION_STATUS_SET.has(normStatus)) throw new Error('invalid_relation_status');
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM person_relation WHERE id = ?').get(relationId);
      if (!existing) throw new Error('relation_not_found');
      const nextNote = note !== undefined ? String(note || '').trim().slice(0, 300) : existing.note;
      db.prepare(
        `UPDATE person_relation SET status = ?, source = 'user', note = ?, updated_at = ? WHERE id = ?`,
      ).run(normStatus, nextNote, timestamp, relationId);
      return {
        ok: true,
        relationId,
        status: normStatus,
        relationGraph: buildRelationGraphSafe(db, existing.from_person_id),
      };
    });
  }

  function deletePersonRelation({ personId = null, relationId }) {
    return withImmediateTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM person_relation WHERE id = ?').get(relationId);
      if (!existing) throw new Error('relation_not_found');
      if (personId) {
        const resolvedId = resolvePersonId(personId);
        if (resolvedId && existing.from_person_id !== resolvedId && existing.to_person_id !== resolvedId) {
          throw new Error('relation_not_found');
        }
      }
      db.prepare('DELETE FROM person_relation WHERE id = ?').run(relationId);
      return { ok: true, deleted: true, relationId };
    });
  }

  function listOrganizations() {
    return db.prepare(
      `SELECT o.id, o.name, o.domains_json,
              (SELECT COUNT(DISTINCT a.person_id) FROM affiliation a
               JOIN person p ON p.id = a.person_id AND p.merged_into IS NULL
               WHERE a.organization_id = o.id) AS people_count
       FROM organization o
       ORDER BY lower(trim(o.name)) ASC, o.id ASC`,
    ).all().map((row) => {
      let domains = [];
      try {
        const parsed = JSON.parse(row.domains_json || '[]');
        if (Array.isArray(parsed)) domains = parsed;
      } catch {
        domains = [];
      }
      return {
        id: row.id,
        name: row.name,
        domains,
        peopleCount: Number(row.people_count || 0),
      };
    });
  }

  function listProjects() {
    return db.prepare(
      `SELECT pr.id, pr.name, pr.organization_id, o.name AS organization_name,
              (SELECT COUNT(*) FROM work_item wi
               WHERE wi.project_id = pr.id AND wi.status IN ('published', 'pending_verification', 'stale')) AS open_work_item_count
       FROM project pr
       LEFT JOIN organization o ON o.id = pr.organization_id
       ORDER BY lower(trim(pr.name)) ASC, pr.id ASC`,
    ).all().map((row) => ({
      id: row.id,
      name: row.name,
      organizationId: row.organization_id || null,
      organizationName: row.organization_name || null,
      openWorkItemCount: Number(row.open_work_item_count || 0),
    }));
  }

  function findOrCreateProjectTx({ projectId = null, projectName = '', organizationId = null, organizationName = '' }) {
    if (projectId) {
      const byId = db.prepare('SELECT id, name, organization_id FROM project WHERE id = ?').get(projectId);
      if (!byId) throw new Error('project_not_found');
      return {
        project: { id: byId.id, name: byId.name, organizationId: byId.organization_id || null },
        created: false,
      };
    }
    const cleanName = String(projectName || '').trim().slice(0, 120);
    if (!cleanName) throw new Error('project_name_required');
    const existing = db.prepare(
      'SELECT id, name, organization_id FROM project WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1',
    ).get(cleanName);
    if (existing) {
      return {
        project: { id: existing.id, name: existing.name, organizationId: existing.organization_id || null },
        created: false,
      };
    }
    let resolvedOrgId = null;
    if (organizationId || String(organizationName || '').trim()) {
      const org = findOrCreateOrganizationTx({ organizationId, companyName: organizationName });
      resolvedOrgId = org.id;
    }
    const id = `proj_${randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO project (id, name, aliases_json, organization_id, created_at) VALUES (?, ?, '[]', ?, ?)`,
    ).run(id, cleanName, resolvedOrgId, nowIso());
    return {
      project: { id, name: cleanName, organizationId: resolvedOrgId },
      created: true,
    };
  }

  function createProject({ name, organizationId = null, organizationName = '' }) {
    return withImmediateTransaction(db, () => {
      const res = findOrCreateProjectTx({ projectName: name, organizationId, organizationName });
      return { ok: true, ...res };
    });
  }

  function linkPersonProject({ personId, projectId = null, projectName = '', role = '', decidedBy = 'user', nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const { project, created } = findOrCreateProjectTx({ projectId, projectName });
      const cleanRole = String(role || '').trim().slice(0, 80);
      db.prepare(
        `INSERT INTO person_project (person_id, project_id, status, role, decided_by, created_at, updated_at)
         VALUES (?, ?, 'manual', ?, ?, ?, ?)
         ON CONFLICT(person_id, project_id) DO UPDATE SET
           status = 'manual',
           role = CASE WHEN excluded.role != '' THEN excluded.role ELSE person_project.role END,
           decided_by = excluded.decided_by,
           updated_at = excluded.updated_at`,
      ).run(resolvedId, project.id, cleanRole, decidedBy, timestamp, timestamp);
      return {
        ok: true,
        personId: resolvedId,
        createdProject: created,
        project: { ...project, source: 'manual', role: cleanRole },
      };
    });
  }

  function unlinkPersonProject({ personId, projectId, decidedBy = 'user', nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      if (!projectId) throw new Error('project_id_required');
      const proj = db.prepare('SELECT id FROM project WHERE id = ?').get(projectId);
      if (!proj) throw new Error('project_not_found');

      const hasDerivedFromWi = Boolean(db.prepare(
        `SELECT 1 FROM work_item WHERE person_id = ? AND project_id = ? LIMIT 1`,
      ).get(resolvedId, projectId));
      const hasDerivedFromSv = hasDerivedFromWi || Boolean(db.prepare(
        `SELECT 1 FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         WHERE il.person_id = ? AND sv.project_id = ? AND sv.retracted = 0
         LIMIT 1`,
      ).get(resolvedId, projectId));

      if (hasDerivedFromSv) {
        db.prepare(
          `INSERT INTO person_project (person_id, project_id, status, role, decided_by, created_at, updated_at)
           VALUES (?, ?, 'excluded', '', ?, ?, ?)
           ON CONFLICT(person_id, project_id) DO UPDATE SET
             status = 'excluded',
             decided_by = excluded.decided_by,
             updated_at = excluded.updated_at`,
        ).run(resolvedId, projectId, decidedBy, timestamp, timestamp);
        return { ok: true, personId: resolvedId, projectId, mode: 'excluded' };
      }

      db.prepare('DELETE FROM person_project WHERE person_id = ? AND project_id = ?').run(resolvedId, projectId);
      return { ok: true, personId: resolvedId, projectId, mode: 'removed' };
    });
  }

  return {
    updatePersonProfile,
    listPersonAffiliations,
    addAffiliation,
    updateAffiliation,
    deleteAffiliation,
    getPersonRelations,
    upsertPersonRelation,
    updatePersonRelationStatus,
    deletePersonRelation,
    listOrganizations,
    listProjects,
    createProject,
    linkPersonProject,
    unlinkPersonProject,
  };
}
