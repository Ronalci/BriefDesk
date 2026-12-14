import { randomUUID } from 'node:crypto';
import { countBriefItems, queryBriefRows } from '../brief-query.mjs';
import { withImmediateTransaction } from '../schema.mjs';
import { nowIso } from './shared.mjs';

export function createBriefsModule({ db, identity }) {
  const { resolvePersonId } = identity;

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
    const existing = db.prepare('SELECT id FROM work_item WHERE publish_key = ?').get(publishKey);
    const id = existing ? existing.id : `wi_${randomUUID().slice(0, 12)}`;

    if (existing) {
      db.prepare(
        `UPDATE work_item
         SET person_id = ?, project_id = ?, status = ?, title = ?, summary = ?,
             candidate_json = ?, review_json = ?, identity_link_version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        resolvedPersonId,
        projectId,
        status,
        title,
        summary,
        JSON.stringify(candidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        id,
      );
      db.prepare('DELETE FROM evidence WHERE work_item_id = ?').run(id);
    } else {
      db.prepare(
        `INSERT INTO work_item
         (id, publish_key, person_id, project_id, status, title, summary, candidate_json, review_json, identity_link_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        publishKey,
        resolvedPersonId,
        projectId,
        status,
        title,
        summary,
        JSON.stringify(candidate),
        review ? JSON.stringify(review) : null,
        identityLinkVersion,
        timestamp,
        timestamp,
      );
    }

    for (const cite of citations) {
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

    return { id, publishKey, created: !existing, status };
  }

  function upsertWorkItem(params) {
    return withImmediateTransaction(db, () => upsertWorkItemTx(params));
  }

  function listBriefItems() {
    return queryBriefRows(db);
  }

  function queryBrief({ groupBy = null, status = 'all', q = '', limit = null, cursor = null } = {}) {
    const normalizedGroupBy = groupBy ? String(groupBy).trim().toLowerCase() : null;
    if (normalizedGroupBy && !['person', 'project', 'event', 'company'].includes(normalizedGroupBy)) {
      throw new Error('invalid_group_by');
    }
    const normalizedStatus = status ? String(status).trim().toLowerCase() : 'all';
    if (!['pending', 'completed', 'published', 'pending_verification', 'stale', 'muted', 'all'].includes(normalizedStatus)) {
      throw new Error('invalid_status_filter');
    }
    const keyword = String(q || '').trim().toLowerCase();
    let page = null;
    if (cursor !== null && cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        if (typeof decoded.updatedAt !== 'string' || typeof decoded.id !== 'string') throw new Error('invalid');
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
      page,
      limit: safeLimit === null ? null : safeLimit + 1,
    });
    let nextCursor = null;
    if (safeLimit !== null) {
      if (items.length > safeLimit) {
        const last = items[safeLimit - 1];
        nextCursor = Buffer.from(JSON.stringify({ updatedAt: last.updated_at, id: last.id }))
          .toString('base64url');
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
      q: String(q || '').trim(),
      ...(nextCursor ? { nextCursor } : {}),
    };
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
    recordDecision,
  };
}
