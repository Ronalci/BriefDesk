import { randomUUID } from 'node:crypto';
import { countBriefItems, queryBriefRows } from '../brief-query.mjs';
import {
  MANUAL_PRIORITY_VALUES,
  normalizeTier,
  PARTICIPANT_ROLES,
  resolveEffectiveTier,
} from '../../shared/contact-tiers.mjs';
import { withImmediateTransaction } from '../schema.mjs';
import { nowIso, safeParseJson } from './shared.mjs';

const PARTICIPANT_ROLE_SET = new Set(PARTICIPANT_ROLES);
const MANUAL_PRIORITY_SET = new Set(MANUAL_PRIORITY_VALUES);

export function createBriefsModule({ db, identity }) {
  const { resolvePersonId } = identity;

  function loadPinnedSourceState(workItemId) {
    const excludedOrMoved = new Set();
    const pinnedHere = new Set();
    const rows = db.prepare(
      `SELECT source_version_id, work_item_id, pin_mode FROM work_item_source_pin`,
    ).all();
    for (const row of rows) {
      if (row.pin_mode === 'excluded' || (row.pin_mode === 'pinned' && row.work_item_id !== workItemId)) {
        excludedOrMoved.add(row.source_version_id);
      } else if (row.pin_mode === 'pinned' && row.work_item_id === workItemId) {
        pinnedHere.add(row.source_version_id);
      }
    }
    return { excludedOrMoved, pinnedHere };
  }

  function listWorkItemParticipants(workItemId) {
    return db.prepare(
      `SELECT wip.person_id, wip.role, wip.origin, wip.is_removed, wip.updated_at,
              p.display_name, p.priority, p.tier, p.tier_source
       FROM work_item_participant wip
       JOIN person p ON p.id = wip.person_id
       WHERE wip.work_item_id = ? AND wip.is_removed = 0 AND p.merged_into IS NULL
       ORDER BY CASE wip.role
         WHEN 'primary' THEN 0
         WHEN 'decision_maker' THEN 1
         WHEN 'verifier' THEN 2
         WHEN 'assistant' THEN 3
         ELSE 4
       END, p.display_name ASC`,
    ).all(workItemId).map((row) => ({
      personId: row.person_id,
      displayName: row.display_name,
      tier: resolveEffectiveTier(row),
      role: row.role,
      origin: row.origin,
      updatedAt: row.updated_at,
    }));
  }

  function removeCitationFromCandidate(workItemRow, sourceVersionId) {
    const candidate = safeParseJson(workItemRow.candidate_json) || {};
    if (Array.isArray(candidate.citations)) {
      candidate.citations = candidate.citations.filter(
        (c) => (c?.sourceId || c?.sourceVersionId) !== sourceVersionId,
      );
    }
    return candidate;
  }

  function reconcileWorkItemAfterSourceRemovalTx(workItemId, sourceVersionId, timestamp) {
    const row = db.prepare('SELECT id, status, candidate_json, summary FROM work_item WHERE id = ?').get(workItemId);
    if (!row) return { remainingEvidenceCount: 0, archived: false };
    const remaining = db.prepare(
      'SELECT COUNT(*) AS c FROM evidence WHERE work_item_id = ?',
    ).get(workItemId)?.c || 0;
    const candidate = removeCitationFromCandidate(row, sourceVersionId);
    const shouldArchive = remaining === 0 && row.status !== 'completed' && row.status !== 'muted';
    const nextStatus = shouldArchive ? 'muted' : row.status;
    db.prepare(
      `UPDATE work_item SET status = ?, candidate_json = ?, updated_at = ? WHERE id = ?`,
    ).run(nextStatus, JSON.stringify(candidate), timestamp, workItemId);
    return { remainingEvidenceCount: remaining, archived: shouldArchive, status: nextStatus };
  }

  function upsertWorkItemTx({
    publishKey,
    personId,
    projectId = null,
    status,
    title,
    summary,
    candidate,
    review = null,
    identityLinkVersion = 1,
    citations = [],
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    const resolvedPersonId = personId ? resolvePersonId(personId) : null;
    const existing = db.prepare(
      'SELECT id, person_id, person_locked, project_id, project_locked, manual_priority FROM work_item WHERE publish_key = ?',
    ).get(publishKey);
    const id = existing ? existing.id : `wi_${randomUUID().slice(0, 12)}`;
    const { excludedOrMoved, pinnedHere } = loadPinnedSourceState(id);
    const effectivePersonId = existing?.person_locked ? existing.person_id : resolvedPersonId;
    const effectiveProjectId = existing?.project_locked ? existing.project_id : projectId;

    const existingPinnedEvidence = existing && pinnedHere.size > 0
      ? db.prepare(
          `SELECT source_version_id, quote, anchor_json FROM evidence WHERE work_item_id = ?`,
        ).all(id).filter((ev) => pinnedHere.has(ev.source_version_id))
      : [];

    const filteredCitations = (citations || []).filter((cite) => {
      const svId = cite.sourceVersionId || cite.sourceId;
      return svId && !excludedOrMoved.has(svId);
    });
    const seenIncomingSv = new Set(filteredCitations.map((c) => c.sourceVersionId || c.sourceId));
    const mergedCitations = [
      ...filteredCitations,
      ...existingPinnedEvidence
        .filter((ev) => !seenIncomingSv.has(ev.source_version_id))
        .map((ev) => ({
          sourceVersionId: ev.source_version_id,
          quote: ev.quote,
          anchor: safeParseJson(ev.anchor_json) || {},
        })),
    ];

    const safeCandidate = candidate && typeof candidate === 'object' ? { ...candidate } : {};
    if (Array.isArray(safeCandidate.citations)) {
      safeCandidate.citations = safeCandidate.citations.filter((c) => {
        const svId = c?.sourceId || c?.sourceVersionId;
        return !svId || !excludedOrMoved.has(svId);
      });
    }

    if (existing) {
      db.prepare(
        `UPDATE work_item
         SET person_id = ?, project_id = ?, status = ?, title = ?, summary = ?,
             candidate_json = ?, review_json = ?, identity_link_version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        effectivePersonId,
        effectiveProjectId,
        status,
        title,
        summary,
        JSON.stringify(safeCandidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        id,
      );
      db.prepare('DELETE FROM evidence WHERE work_item_id = ?').run(id);
    } else {
      db.prepare(
        `INSERT INTO work_item
         (id, publish_key, person_id, project_id, status, title, summary, candidate_json, review_json, identity_link_version, person_locked, project_locked, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      ).run(
        id,
        publishKey,
        effectivePersonId,
        effectiveProjectId,
        status,
        title,
        summary,
        JSON.stringify(safeCandidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        timestamp,
      );
    }

    for (const cite of mergedCitations) {
      db.prepare(
        `INSERT INTO evidence (id, work_item_id, source_version_id, quote, anchor_json)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        `ev_${randomUUID().slice(0, 12)}`,
        id,
        cite.sourceVersionId || cite.sourceId,
        cite.quote,
        JSON.stringify(cite.anchor || {}),
      );
    }

    return { id, publishKey, created: !existing, status, personId: effectivePersonId, projectId: effectiveProjectId };
  }

  function upsertWorkItem(params) {
    return withImmediateTransaction(db, () => upsertWorkItemTx(params));
  }

  function listBriefItems() {
    return queryBriefRows(db);
  }

  function queryBrief({
    groupBy = null,
    status = 'all',
    sort = 'priority',
    tier = null,
    q = '',
    limit = null,
    cursor = null,
    nowMs = Date.now(),
  } = {}) {
    const normalizedGroupBy = groupBy ? String(groupBy).trim().toLowerCase() : null;
    if (normalizedGroupBy && !['person', 'project', 'event', 'company'].includes(normalizedGroupBy)) {
      throw new Error('invalid_group_by');
    }
    const normalizedStatus = status ? String(status).trim().toLowerCase() : 'all';
    if (!['pending', 'completed', 'published', 'pending_verification', 'stale', 'muted', 'all'].includes(normalizedStatus)) {
      throw new Error('invalid_status_filter');
    }
    const normalizedSort = sort ? String(sort).trim().toLowerCase() : 'priority';
    if (!['priority', 'recent'].includes(normalizedSort)) {
      throw new Error('invalid_sort');
    }
    const normalizedTier = tier
      ? [...new Set((Array.isArray(tier) ? tier : String(tier).split(',')).map((t) => normalizeTier(t)).filter(Boolean))]
      : null;

    const keyword = String(q || '').trim().toLowerCase();
    let page = null;
    if (cursor !== null && cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        if (typeof decoded.updatedAt !== 'string' || typeof decoded.id !== 'string') throw new Error('invalid');
        if (decoded.score !== undefined && !Number.isFinite(Number(decoded.score))) throw new Error('invalid');
        page = decoded;
      } catch {
        throw new Error('invalid_cursor');
      }
    }

    let safeLimit = null;
    if (limit !== null && limit !== undefined) {
      const numericLimit = Number(limit);
      if (!Number.isInteger(numericLimit) || numericLimit < 1 || numericLimit > 500) {
        throw new Error('invalid_limit');
      }
      safeLimit = numericLimit;
    }
    const counts = countBriefItems(db, keyword);
    let items = queryBriefRows(db, {
      keyword,
      status: normalizedStatus,
      sort: normalizedSort,
      tier: normalizedTier,
      page,
      limit: safeLimit === null ? null : safeLimit + 1,
      nowMs,
    });
    let nextCursor = null;
    if (safeLimit !== null) {
      if (items.length > safeLimit) {
        const last = items[safeLimit - 1];
        const cursorPayload = {
          updatedAt: last.updated_at,
          id: last.id,
          ...(normalizedSort === 'priority' ? { score: last.priorityScore } : {}),
        };
        nextCursor = Buffer.from(JSON.stringify(cursorPayload)).toString('base64url');
        items = items.slice(0, safeLimit);
      }
    }

    let groups = null;
    if (normalizedGroupBy) {
      const groupMap = new Map();
      for (const item of items) {
        let key;
        let label;
        if (normalizedGroupBy === 'person') {
          key = item.person_id || 'unassigned';
          label = item.person_name || item.candidate?.person || '未归属联系人';
        } else if (normalizedGroupBy === 'project') {
          key = item.project_id || 'unclassified';
          label = item.project_name || item.candidate?.project || '未分类项目';
        } else if (normalizedGroupBy === 'company') {
          key = item.company_id || 'unaffiliated';
          label = item.company_name || '未关联公司';
        } else {
          key = item.event_id || item.id;
          label = item.event_title || item.title;
        }
        if (!groupMap.has(key)) {
          groupMap.set(key, { key, label, groupBy: normalizedGroupBy, count: 0, items: [] });
        }
        const grp = groupMap.get(key);
        grp.items.push(item);
        grp.count += 1;
      }
      groups = [...groupMap.values()];
    }

    return {
      items,
      groups,
      counts,
      groupBy: normalizedGroupBy,
      status: normalizedStatus,
      sort: normalizedSort,
      tier: normalizedTier,
      q: String(q || '').trim(),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  function updateWorkItemPeople({
    workItemId,
    primaryPersonId,
    unlockPerson = false,
    participants = null,
    manualPriority,
    decidedBy = 'user',
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const wi = db.prepare(
        'SELECT id, person_id, person_locked, manual_priority, title FROM work_item WHERE id = ?',
      ).get(workItemId);
      if (!wi) throw new Error('work_item_not_found');

      let nextPersonId = wi.person_id;
      let nextLocked = Number(wi.person_locked || 0);
      let nextManualPriority = wi.manual_priority;

      if (unlockPerson === true) {
        nextLocked = 0;
      }

      if (primaryPersonId !== undefined) {
        if (primaryPersonId === null || primaryPersonId === '') {
          nextPersonId = null;
          nextLocked = unlockPerson ? 0 : 1;
        } else {
          const resolved = resolvePersonId(primaryPersonId);
          if (!resolved) throw new Error('person_not_found');
          nextPersonId = resolved;
          nextLocked = unlockPerson ? 0 : 1;
        }
        if (wi.person_id && wi.person_id !== nextPersonId) {
          db.prepare(
            `UPDATE work_item_participant SET is_removed = 1, updated_at = ?
             WHERE work_item_id = ? AND person_id = ? AND role = 'primary'`,
          ).run(timestamp, workItemId, wi.person_id);
        }
        if (nextPersonId) {
          db.prepare(
            `INSERT INTO work_item_participant (work_item_id, person_id, role, origin, is_removed, created_at, updated_at)
             VALUES (?, ?, 'primary', 'user', 0, ?, ?)
             ON CONFLICT(work_item_id, person_id) DO UPDATE SET
               role = 'primary',
               origin = 'user',
               is_removed = 0,
               updated_at = excluded.updated_at`,
          ).run(workItemId, nextPersonId, timestamp, timestamp);
        }
      }

      if (Array.isArray(participants)) {
        for (const entry of participants) {
          if (!entry?.personId) continue;
          const resolvedPartId = resolvePersonId(entry.personId);
          if (!resolvedPartId) throw new Error('person_not_found');
          const role = entry.role ? String(entry.role).trim() : 'collaborator';
          if (!PARTICIPANT_ROLE_SET.has(role)) throw new Error('invalid_participant_role');
          const isRemoved = entry.remove ? 1 : 0;
          db.prepare(
            `INSERT INTO work_item_participant (work_item_id, person_id, role, origin, is_removed, created_at, updated_at)
             VALUES (?, ?, ?, 'user', ?, ?, ?)
             ON CONFLICT(work_item_id, person_id) DO UPDATE SET
               role = excluded.role,
               origin = 'user',
               is_removed = excluded.is_removed,
               updated_at = excluded.updated_at`,
          ).run(workItemId, resolvedPartId, role, isRemoved, timestamp, timestamp);

          if (!isRemoved && role === 'primary') {
            nextPersonId = resolvedPartId;
            nextLocked = 1;
          }
        }
      }

      if (manualPriority !== undefined) {
        if (manualPriority === null || manualPriority === '') {
          nextManualPriority = null;
        } else {
          const norm = String(manualPriority).trim().toLowerCase();
          if (!MANUAL_PRIORITY_SET.has(norm)) throw new Error('invalid_manual_priority');
          nextManualPriority = norm;
        }
      }

      db.prepare(
        `UPDATE work_item SET person_id = ?, person_locked = ?, manual_priority = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextPersonId, nextLocked, nextManualPriority, timestamp, workItemId);

      const updatedParticipants = listWorkItemParticipants(workItemId);
      const primaryPerson = nextPersonId
        ? db.prepare('SELECT id, display_name, priority, tier, tier_source FROM person WHERE id = ?').get(nextPersonId)
        : null;

      return {
        ok: true,
        workItemId,
        personId: nextPersonId,
        personName: primaryPerson?.display_name || null,
        personTier: primaryPerson ? resolveEffectiveTier(primaryPerson) : null,
        personLocked: Boolean(nextLocked),
        manualPriority: nextManualPriority,
        participants: updatedParticipants,
        decidedBy,
      };
    });
  }

  function resolveOrCreateProjectTx({ projectId, projectName = '' }) {
    const cleanName = String(projectName || '').trim().slice(0, 120);
    if (projectId !== undefined && projectId !== null && projectId !== '') {
      const row = db.prepare('SELECT id, name FROM project WHERE id = ?').get(projectId);
      if (!row) throw new Error('project_not_found');
      return { id: row.id, name: row.name, created: false };
    }
    if (cleanName) {
      const existing = db.prepare(
        'SELECT id, name FROM project WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1',
      ).get(cleanName);
      if (existing) return { id: existing.id, name: existing.name, created: false };
      const id = `proj_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO project (id, name, aliases_json, organization_id, created_at) VALUES (?, ?, '[]', NULL, ?)`,
      ).run(id, cleanName, nowIso());
      return { id, name: cleanName, created: true };
    }
    return { id: null, name: null, created: false };
  }

  function updateWorkItemProject({
    workItemId,
    projectId,
    projectName = '',
    lock,
    unlockProject = false,
    syncSources = true,
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const wi = db.prepare('SELECT * FROM work_item WHERE id = ?').get(workItemId);
      if (!wi) throw new Error('work_item_not_found');

      let nextProjectId = wi.project_id || null;
      let nextProjectName = nextProjectId
        ? db.prepare('SELECT name FROM project WHERE id = ?').get(nextProjectId)?.name || null
        : null;
      let nextLocked = Number(wi.project_locked || 0);
      let createdProject = false;

      if (unlockProject) {
        nextLocked = 0;
      }

      const hasProjectUpdate = projectId !== undefined || String(projectName || '').trim().length > 0;
      if (hasProjectUpdate) {
        const resolved = resolveOrCreateProjectTx({ projectId, projectName });
        nextProjectId = resolved.id;
        nextProjectName = resolved.name;
        createdProject = resolved.created;
        nextLocked = lock === false ? 0 : 1;
      } else if (lock !== undefined) {
        nextLocked = lock ? 1 : 0;
      }

      const candidate = safeParseJson(wi.candidate_json) || {};
      if (hasProjectUpdate) {
        candidate.project = nextProjectName || '未分类项目';
      }

      db.prepare(
        `UPDATE work_item
         SET project_id = ?, project_locked = ?, candidate_json = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextProjectId, nextLocked, JSON.stringify(candidate), timestamp, workItemId);

      let syncedSourceCount = 0;
      if (hasProjectUpdate && syncSources) {
        const svIds = db.prepare(
          'SELECT DISTINCT source_version_id FROM evidence WHERE work_item_id = ?',
        ).all(workItemId).map((r) => r.source_version_id);
        for (const svId of svIds) {
          db.prepare('UPDATE source_version SET project_id = ? WHERE id = ?').run(nextProjectId, svId);
          db.prepare('UPDATE event SET project_id = ? WHERE source_version_id = ?').run(nextProjectId, svId);
          syncedSourceCount += 1;
        }
      }

      return {
        ok: true,
        workItemId,
        projectId: nextProjectId,
        projectName: nextProjectName,
        projectLocked: Boolean(nextLocked),
        createdProject,
        syncedSourceCount,
      };
    });
  }

  function updateSourceProject({
    workItemId = null,
    sourceVersionId,
    projectId,
    projectName = '',
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const sv = db.prepare('SELECT id, project_id FROM source_version WHERE id = ?').get(sourceVersionId);
      if (!sv) throw new Error('source_version_not_found');
      if (workItemId) {
        const wi = db.prepare('SELECT id FROM work_item WHERE id = ?').get(workItemId);
        if (!wi) throw new Error('work_item_not_found');
      }
      const resolved = resolveOrCreateProjectTx({ projectId, projectName });
      db.prepare('UPDATE source_version SET project_id = ? WHERE id = ?').run(resolved.id, sourceVersionId);
      db.prepare('UPDATE event SET project_id = ? WHERE source_version_id = ?').run(resolved.id, sourceVersionId);
      if (workItemId) {
        db.prepare('UPDATE work_item SET updated_at = ? WHERE id = ?').run(timestamp, workItemId);
      }
      return {
        ok: true,
        sourceVersionId,
        workItemId,
        projectId: resolved.id,
        projectName: resolved.name,
        createdProject: resolved.created,
      };
    });
  }

  function splitSourceFromWorkItem({
    workItemId,
    sourceVersionId,
    title = '',
    personId,
    projectId,
    projectName = '',
    decidedBy = 'user',
    reason = '',
    nowMs = Date.now(),
  }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const origWi = db.prepare('SELECT * FROM work_item WHERE id = ?').get(workItemId);
      if (!origWi) throw new Error('work_item_not_found');

      const sv = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, p.id AS sender_person_id
         FROM source_version sv
         LEFT JOIN identity i ON i.id = sv.sender_identity_id
         LEFT JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         LEFT JOIN person p ON p.id = il.person_id AND p.merged_into IS NULL
         WHERE sv.id = ?`,
      ).get(sourceVersionId);
      if (!sv) throw new Error('source_version_not_found');

      const existingEvRows = db.prepare(
        `SELECT id, quote, anchor_json FROM evidence WHERE work_item_id = ? AND source_version_id = ?`,
      ).all(workItemId, sourceVersionId);
      if (existingEvRows.length === 0) throw new Error('source_not_in_work_item');

      let resolvedPersonId;
      let lockPerson = 0;
      if (personId !== undefined && personId !== null && personId !== '') {
        resolvedPersonId = resolvePersonId(personId);
        if (!resolvedPersonId) throw new Error('person_not_found');
        lockPerson = 1;
      } else {
        resolvedPersonId = sv.sender_person_id
          ? resolvePersonId(sv.sender_person_id)
          : origWi.person_id;
      }

      const personRow = resolvedPersonId
        ? db.prepare('SELECT id, display_name FROM person WHERE id = ?').get(resolvedPersonId)
        : null;
      const hasExplicitProject = projectId !== undefined || String(projectName || '').trim().length > 0;
      let resolvedProjectId;
      let projRow = null;
      if (hasExplicitProject) {
        const resolvedProj = resolveOrCreateProjectTx({ projectId, projectName });
        resolvedProjectId = resolvedProj.id;
        projRow = resolvedProj.id ? { id: resolvedProj.id, name: resolvedProj.name } : null;
      } else {
        resolvedProjectId = sv.project_id || origWi.project_id || null;
        projRow = resolvedProjectId
          ? db.prepare('SELECT id, name FROM project WHERE id = ?').get(resolvedProjectId)
          : null;
      }
      const lockProject = hasExplicitProject ? 1 : 0;

      const firstQuote = existingEvRows.find((e) => e.quote)?.quote || '';
      const cleanTitle = String(title || '').trim() || `拆分跟进 · ${personRow?.display_name || sv.sender_name || origWi.title}`;
      const summary = firstQuote
        ? `从「${origWi.title}」手动拆分的独立跟进：${firstQuote.slice(0, 120)}`
        : `从「${origWi.title}」手动拆分的独立跟进事项。`;

      const newId = `wi_${randomUUID().slice(0, 12)}`;
      const publishKey = `wi:split:${randomUUID().slice(0, 12)}`;
      const citations = existingEvRows.map((ev) => ({
        sourceId: sourceVersionId,
        version: sv.version || 1,
        quote: ev.quote,
      }));
      const newCandidate = {
        title: cleanTitle,
        summary,
        person: personRow?.display_name || sv.sender_name || '未归属联系人',
        project: projRow?.name || '未分类项目',
        customerDeadline: null,
        suggestedFollowupTime: null,
        replyStatus: null,
        hasExternalCommitment: false,
        conflictNotes: [],
        unknowns: [],
        recommendation: cleanTitle,
        strategy: '人工拆分自既有事项，请核对原文后补充推进策略。',
        nextStep: '核对拆分出的原文内容，确认跟进人与下一步计划。',
        riskTriggers: [],
        citations,
      };

      db.prepare(
        `INSERT INTO work_item
         (id, publish_key, person_id, project_id, status, title, summary, candidate_json, review_json, identity_link_version, person_locked, project_locked, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'published', ?, ?, ?, NULL, 1, ?, ?, ?, ?)`,
      ).run(
        newId,
        publishKey,
        resolvedPersonId,
        resolvedProjectId,
        cleanTitle,
        summary,
        JSON.stringify(newCandidate),
        lockPerson,
        lockProject,
        timestamp,
        timestamp,
      );

      if (hasExplicitProject) {
        db.prepare('UPDATE source_version SET project_id = ? WHERE id = ?').run(resolvedProjectId, sourceVersionId);
        db.prepare('UPDATE event SET project_id = ? WHERE source_version_id = ?').run(resolvedProjectId, sourceVersionId);
      }

      for (const ev of existingEvRows) {
        db.prepare(
          `INSERT INTO evidence (id, work_item_id, source_version_id, quote, anchor_json)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(`ev_${randomUUID().slice(0, 12)}`, newId, sourceVersionId, ev.quote, ev.anchor_json || '{}');
      }

      db.prepare(`DELETE FROM evidence WHERE work_item_id = ? AND source_version_id = ?`)
        .run(workItemId, sourceVersionId);

      db.prepare(
        `INSERT INTO work_item_source_pin (source_version_id, work_item_id, pin_mode, override_person_id, decided_by, reason, updated_at)
         VALUES (?, ?, 'pinned', ?, ?, ?, ?)
         ON CONFLICT(source_version_id) DO UPDATE SET
           work_item_id = excluded.work_item_id,
           pin_mode = 'pinned',
           override_person_id = COALESCE(excluded.override_person_id, work_item_source_pin.override_person_id),
           decided_by = excluded.decided_by,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      ).run(sourceVersionId, newId, lockPerson ? resolvedPersonId : null, decidedBy, String(reason || 'manual_split'), timestamp);

      if (resolvedPersonId) {
        db.prepare(
          `INSERT OR IGNORE INTO work_item_participant (work_item_id, person_id, role, origin, is_removed, created_at, updated_at)
           VALUES (?, ?, 'primary', 'user', 0, ?, ?)`,
        ).run(newId, resolvedPersonId, timestamp, timestamp);
      }

      const originalState = reconcileWorkItemAfterSourceRemovalTx(workItemId, sourceVersionId, timestamp);

      return {
        ok: true,
        sourceVersionId,
        originalWorkItemId: workItemId,
        originalWorkItem: originalState,
        newWorkItem: {
          id: newId,
          publishKey,
          title: cleanTitle,
          personId: resolvedPersonId,
          projectId: resolvedProjectId,
          status: 'published',
        },
      };
    });
  }

  function moveSourceBetweenWorkItems({
    sourceWorkItemId,
    sourceVersionId,
    targetWorkItemId = null,
    mode = 'move',
    overridePersonId,
    decidedBy = 'user',
    reason = '',
    nowMs = Date.now(),
  }) {
    const normMode = String(mode || 'move').trim().toLowerCase();
    if (!['move', 'exclude', 'reassign_person'].includes(normMode)) {
      throw new Error('invalid_move_mode');
    }
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const sv = db.prepare('SELECT id, version FROM source_version WHERE id = ?').get(sourceVersionId);
      if (!sv) throw new Error('source_version_not_found');

      let resolvedOverrideId;
      if (overridePersonId !== undefined) {
        if (overridePersonId === null || overridePersonId === '') {
          resolvedOverrideId = null;
        } else {
          resolvedOverrideId = resolvePersonId(overridePersonId);
          if (!resolvedOverrideId) throw new Error('person_not_found');
        }
      }

      if (normMode === 'reassign_person') {
        if (sourceWorkItemId) {
          const srcWi = db.prepare('SELECT id FROM work_item WHERE id = ?').get(sourceWorkItemId);
          if (!srcWi) throw new Error('work_item_not_found');
        }
        const existingPin = db.prepare(
          'SELECT * FROM work_item_source_pin WHERE source_version_id = ?',
        ).get(sourceVersionId);
        const keepWorkItemId = existingPin ? existingPin.work_item_id : (sourceWorkItemId || null);
        const keepMode = existingPin ? existingPin.pin_mode : 'pinned';
        db.prepare(
          `INSERT INTO work_item_source_pin (source_version_id, work_item_id, pin_mode, override_person_id, decided_by, reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_version_id) DO UPDATE SET
             override_person_id = excluded.override_person_id,
             decided_by = excluded.decided_by,
             reason = excluded.reason,
             updated_at = excluded.updated_at`,
        ).run(
          sourceVersionId,
          keepWorkItemId,
          keepMode,
          resolvedOverrideId ?? null,
          decidedBy,
          String(reason || 'manual_reassign_person'),
          timestamp,
        );
        return {
          ok: true,
          mode: normMode,
          sourceVersionId,
          workItemId: keepWorkItemId,
          overridePersonId: resolvedOverrideId ?? null,
        };
      }

      const origWi = db.prepare('SELECT * FROM work_item WHERE id = ?').get(sourceWorkItemId);
      if (!origWi) throw new Error('work_item_not_found');
      const existingEvRows = db.prepare(
        `SELECT id, quote, anchor_json FROM evidence WHERE work_item_id = ? AND source_version_id = ?`,
      ).all(sourceWorkItemId, sourceVersionId);
      if (existingEvRows.length === 0) throw new Error('source_not_in_work_item');

      if (normMode === 'exclude') {
        db.prepare(`DELETE FROM evidence WHERE work_item_id = ? AND source_version_id = ?`)
          .run(sourceWorkItemId, sourceVersionId);
        db.prepare(
          `INSERT INTO work_item_source_pin (source_version_id, work_item_id, pin_mode, override_person_id, decided_by, reason, updated_at)
           VALUES (?, NULL, 'excluded', ?, ?, ?, ?)
           ON CONFLICT(source_version_id) DO UPDATE SET
             work_item_id = NULL,
             pin_mode = 'excluded',
             override_person_id = CASE WHEN ? THEN excluded.override_person_id ELSE work_item_source_pin.override_person_id END,
             decided_by = excluded.decided_by,
             reason = excluded.reason,
             updated_at = excluded.updated_at`,
        ).run(
          sourceVersionId,
          resolvedOverrideId ?? null,
          decidedBy,
          String(reason || 'manual_exclude'),
          timestamp,
          overridePersonId !== undefined ? 1 : 0,
        );
        const originalState = reconcileWorkItemAfterSourceRemovalTx(sourceWorkItemId, sourceVersionId, timestamp);
        return {
          ok: true,
          mode: 'exclude',
          sourceVersionId,
          originalWorkItemId: sourceWorkItemId,
          originalWorkItem: originalState,
        };
      }

      // normMode === 'move'
      if (!targetWorkItemId) throw new Error('target_work_item_id_required');
      if (targetWorkItemId === sourceWorkItemId) throw new Error('same_work_item');
      const targetWi = db.prepare('SELECT * FROM work_item WHERE id = ?').get(targetWorkItemId);
      if (!targetWi) throw new Error('target_work_item_not_found');

      const alreadyInTarget = db.prepare(
        `SELECT COUNT(*) AS c FROM evidence WHERE work_item_id = ? AND source_version_id = ?`,
      ).get(targetWorkItemId, sourceVersionId)?.c || 0;
      if (alreadyInTarget === 0) {
        for (const ev of existingEvRows) {
          db.prepare(
            `INSERT INTO evidence (id, work_item_id, source_version_id, quote, anchor_json)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(`ev_${randomUUID().slice(0, 12)}`, targetWorkItemId, sourceVersionId, ev.quote, ev.anchor_json || '{}');
        }
      }

      const targetCand = safeParseJson(targetWi.candidate_json) || {};
      const nextCites = Array.isArray(targetCand.citations) ? [...targetCand.citations] : [];
      for (const ev of existingEvRows) {
        if (!nextCites.some((c) => (c?.sourceId || c?.sourceVersionId) === sourceVersionId && c?.quote === ev.quote)) {
          nextCites.push({ sourceId: sourceVersionId, version: sv.version || 1, quote: ev.quote });
        }
      }
      targetCand.citations = nextCites;
      db.prepare(`UPDATE work_item SET candidate_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(targetCand), timestamp, targetWorkItemId);

      db.prepare(`DELETE FROM evidence WHERE work_item_id = ? AND source_version_id = ?`)
        .run(sourceWorkItemId, sourceVersionId);

      db.prepare(
        `INSERT INTO work_item_source_pin (source_version_id, work_item_id, pin_mode, override_person_id, decided_by, reason, updated_at)
         VALUES (?, ?, 'pinned', ?, ?, ?, ?)
         ON CONFLICT(source_version_id) DO UPDATE SET
           work_item_id = excluded.work_item_id,
           pin_mode = 'pinned',
           override_person_id = CASE WHEN ? THEN excluded.override_person_id ELSE work_item_source_pin.override_person_id END,
           decided_by = excluded.decided_by,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      ).run(
        sourceVersionId,
        targetWorkItemId,
        resolvedOverrideId ?? null,
        decidedBy,
        String(reason || 'manual_move'),
        timestamp,
        overridePersonId !== undefined ? 1 : 0,
      );

      const originalState = reconcileWorkItemAfterSourceRemovalTx(sourceWorkItemId, sourceVersionId, timestamp);
      return {
        ok: true,
        mode: 'move',
        sourceVersionId,
        originalWorkItemId: sourceWorkItemId,
        originalWorkItem: originalState,
        targetWorkItemId,
      };
    });
  }

  function recordDecision({ workItemId, action, note = '', decidedBy = 'user', idempotencyKey, nowMs = Date.now() }) {
    if (!['proceed', 'verify', 'defer', 'close', 'mute'].includes(action)) {
      throw new Error('invalid_decision_action');
    }
    if (!idempotencyKey || !String(idempotencyKey).trim()) {
      throw new Error('idempotency_key_required');
    }
    const normalizedKey = String(idempotencyKey).trim();

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM decision WHERE idempotency_key = ?').get(normalizedKey);
      if (existing) {
        if (existing.work_item_id !== workItemId) {
          throw new Error('idempotency_key_conflict');
        }
        const wiRow = db.prepare('SELECT status FROM work_item WHERE id = ?').get(workItemId);
        return {
          created: false,
          idempotentReplay: true,
          decision: existing,
          workItemStatus: wiRow?.status || null,
        };
      }

      const wi = db.prepare('SELECT id, status FROM work_item WHERE id = ?').get(workItemId);
      if (!wi) throw new Error('work_item_not_found');

      const id = `dec_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO decision (id, work_item_id, action, note, decided_by, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, workItemId, action, note, decidedBy, normalizedKey, timestamp);

      let nextStatus = wi.status;
      if (action === 'close') {
        nextStatus = 'completed';
        db.prepare(`UPDATE work_item SET status = 'completed', updated_at = ? WHERE id = ?`).run(timestamp, workItemId);
      } else if (action === 'mute') {
        nextStatus = 'muted';
        db.prepare(`UPDATE work_item SET status = 'muted', updated_at = ? WHERE id = ?`).run(timestamp, workItemId);
      }

      const decision = db.prepare('SELECT * FROM decision WHERE id = ?').get(id);
      return {
        created: true,
        idempotentReplay: false,
        decision,
        workItemStatus: nextStatus,
      };
    });
  }

  return {
    upsertWorkItem,
    upsertWorkItemTx,
    listBriefItems,
    queryBrief,
    updateWorkItemPeople,
    updateWorkItemProject,
    updateSourceProject,
    splitSourceFromWorkItem,
    moveSourceBetweenWorkItems,
    recordDecision,
  };
}
