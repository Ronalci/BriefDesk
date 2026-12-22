import { randomUUID } from 'node:crypto';
import { normalizeEmail } from '../../identity/matcher.mjs';
import {
  higherTier,
  normalizeTier,
  resolveEffectiveTier,
  tierRankOf,
  tierToPriority,
} from '../../shared/contact-tiers.mjs';
import { BOT_EMAIL_PREFIXES, SHARED_EMAIL_PREFIXES } from '../../shared/identity-constants.mjs';
import { resolvePersonId as resolvePersonIdInDb } from '../brief-query.mjs';
import { prepareCached, withImmediateTransaction } from '../schema.mjs';
import { orderedPair, nowIso, safeParseJson } from './shared.mjs';

export function normalizeNativeId(channel, nativeId) {
  const raw = String(nativeId || '').trim();
  if (channel !== 'email') return raw;
  return normalizeEmail(raw) || raw.toLowerCase();
}

export function classifyInitialKind({ channel, nativeId, senderType, kind }) {
  if (kind && ['person', 'shared', 'bot', 'unknown'].includes(kind)) return kind;
  if (senderType === 'app' || senderType === 'bot') return 'bot'; // R6
  if (channel === 'email') {
    const local = normalizeNativeId('email', nativeId).split('@')[0];
    if (BOT_EMAIL_PREFIXES.has(local)) return 'bot'; // R6
    if (SHARED_EMAIL_PREFIXES.has(local)) return 'shared'; // R5
  }
  return 'person';
}

export function createIdentityModule({ db }) {
  function resolvePersonId(personId) {
    return resolvePersonIdInDb(db, personId);
  }

  function getActivePersonForIdentity(identityId) {
    const link = prepareCached(
      db,
      `SELECT person_id, status, version FROM identity_link
       WHERE identity_id = ? AND status IN ('auto', 'confirmed')`,
    ).get(identityId);
    if (!link) return null;
    return { ...link, person_id: resolvePersonId(link.person_id) };
  }

  function hasCannotConstraintBetweenSets(idsA, idsB) {
    const stmt = prepareCached(
      db,
      `SELECT 1 FROM link_constraint WHERE identity_a = ? AND identity_b = ? AND type = 'cannot'`,
    );
    for (const a of idsA) {
      for (const b of idsB) {
        if (a === b) continue;
        const [x, y] = orderedPair(a, b);
        if (stmt.get(x, y)) return { conflict: true, pair: [x, y] };
      }
    }
    return { conflict: false };
  }

  function ensureIdentityTx({
    channel,
    tenantKey = '',
    nativeId,
    displayName = '',
    senderType = 'user',
    kind,
    occurredAt,
    attrs = [],
    incrementCount = true,
  }) {
    const normNative = normalizeNativeId(channel, nativeId);
    const existing = prepareCached(
      db,
      `SELECT * FROM identity WHERE channel = ? AND tenant_key = ? AND native_id = ?`,
    ).get(channel, tenantKey, normNative);

    let identityId;
    let resolvedKind;
    if (existing) {
      identityId = existing.id;
      resolvedKind = existing.kind;
      prepareCached(
        db,
        `UPDATE identity
         SET display_name = COALESCE(NULLIF(?, ''), display_name),
             last_seen_at = CASE WHEN last_seen_at IS NULL OR ? > last_seen_at THEN ? ELSE last_seen_at END,
             message_count = message_count + ?
         WHERE id = ?`,
      ).run(displayName, occurredAt, occurredAt, incrementCount ? 1 : 0, identityId);
    } else {
      identityId = `id_${randomUUID().slice(0, 12)}`;
      resolvedKind = classifyInitialKind({ channel, nativeId: normNative, senderType, kind });
      prepareCached(
        db,
        `INSERT INTO identity (id, channel, tenant_key, native_id, kind, display_name, first_seen_at, last_seen_at, message_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(identityId, channel, tenantKey, normNative, resolvedKind, displayName || normNative, occurredAt, occurredAt);
    }

    if (attrs.length > 0) {
      const insertAttrStmt = prepareCached(
        db,
        `INSERT OR IGNORE INTO identity_attr
         (id, identity_id, type, norm_value, raw_value, authority, source, evidence_version, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const attr of attrs) {
        const normVal = String(attr.normValue ?? attr.rawValue ?? '').trim().toLowerCase();
        if (!normVal) continue;
        insertAttrStmt.run(
          `attr_${randomUUID().slice(0, 12)}`,
          identityId,
          attr.type,
          normVal,
          String(attr.rawValue ?? normVal),
          attr.authority || 'observed',
          attr.source || channel,
          attr.evidenceVersion ?? 1,
          occurredAt,
        );
      }
    }

    // Bots and shared mailboxes do not get linked to a person (R5/R6)
    if (resolvedKind === 'bot' || resolvedKind === 'shared') {
      return { identityId, personId: null, kind: resolvedKind };
    }

    const active = getActivePersonForIdentity(identityId);
    if (active) {
      return { identityId, personId: active.person_id, kind: resolvedKind };
    }

    // Authoritative Rule R1/R2: auto-link only via authoritative union_id/user_id or directory email
    let autoMatchedPersonId = null;
    let autoMethod = null;
    for (const attr of attrs) {
      if (attr.authority !== 'authoritative') continue;
      const normVal = String(attr.normValue ?? attr.rawValue ?? '').trim().toLowerCase();
      if (attr.type === 'union_id' || attr.type === 'user_id') {
        const peer = db.prepare(
          `SELECT il.person_id, i.id AS peer_identity_id
           FROM identity_attr ia
           JOIN identity i ON i.id = ia.identity_id
           JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
           WHERE ia.type = ? AND ia.norm_value = ? AND ia.authority = 'authoritative'
             AND i.tenant_key = ? AND i.id != ?
           LIMIT 1`,
        ).get(attr.type, normVal, tenantKey, identityId);
        if (peer) {
          const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
          if (!check.conflict) {
            autoMatchedPersonId = resolvePersonId(peer.person_id);
            autoMethod = 'R1';
            break;
          }
        }
      }
      if (attr.type === 'email') {
        const peer = db.prepare(
          `SELECT il.person_id, i.id AS peer_identity_id
           FROM identity i
           JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
           WHERE i.channel = 'email' AND i.native_id = ? AND i.id != ?
           LIMIT 1`,
        ).get(normalizeNativeId('email', normVal), identityId);
        if (peer) {
          const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
          if (!check.conflict) {
            autoMatchedPersonId = resolvePersonId(peer.person_id);
            autoMethod = 'R2';
            break;
          }
        }
      }
    }

    // Symmetric R2: if email identity arrives after directory-verified Feishu/WeCom identity
    if (!autoMatchedPersonId && channel === 'email') {
      const peer = db.prepare(
        `SELECT il.person_id, i.id AS peer_identity_id
         FROM identity_attr ia
         JOIN identity i ON i.id = ia.identity_id
         JOIN identity_link il ON il.identity_id = i.id AND il.status IN ('auto', 'confirmed')
         WHERE ia.type = 'email' AND ia.norm_value = ? AND ia.authority = 'authoritative'
           AND i.id != ?
         LIMIT 1`,
      ).get(normNative, identityId);
      if (peer) {
        const check = hasCannotConstraintBetweenSets([identityId], [peer.peer_identity_id]);
        if (!check.conflict) {
          autoMatchedPersonId = resolvePersonId(peer.person_id);
          autoMethod = 'R2';
        }
      }
    }

    if (autoMatchedPersonId) {
      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
         VALUES (?, ?, 'auto', ?, 1.0, ?, 'system', ?, 1)`,
      ).run(identityId, autoMatchedPersonId, autoMethod, JSON.stringify({ rule: autoMethod }), occurredAt);
      return { identityId, personId: autoMatchedPersonId, kind: resolvedKind };
    }

    // Create a standalone person for this unlinked identity
    const personId = `per_${randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO person (id, display_name, is_self, priority, tier, tier_source, created_at)
       VALUES (?, ?, 0, 'normal', 'B', 'system', ?)`,
    ).run(personId, displayName || normNative, occurredAt);

    db.prepare(
      `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
       VALUES (?, ?, 'auto', 'init', 1.0, '{}', 'system', ?, 1)`,
    ).run(identityId, personId, occurredAt);

    return { identityId, personId, kind: resolvedKind };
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

    const attrs = identities.length
      ? db.prepare(
          `SELECT * FROM identity_attr WHERE identity_id IN (${identities.map(() => '?').join(',')})`,
        ).all(...identities.map((i) => i.id))
      : [];

    let profile = null;
    try {
      const profileRow = db.prepare('SELECT * FROM person_profile WHERE person_id = ?').get(resolvedId);
      if (profileRow) {
        profile = {
          jobTitle: profileRow.job_title || null,
          companyName: profileRow.company_name || null,
          department: profileRow.department || null,
          email: profileRow.email || null,
          phone: profileRow.phone || null,
          city: profileRow.city || null,
          birthMonth: profileRow.birth_month || null,
          notes: profileRow.notes || null,
          updatedAt: profileRow.updated_at || null,
        };
      }
    } catch {
      profile = null;
    }

    const effectiveTier = resolveEffectiveTier(person);

    return {
      ...person,
      tier: effectiveTier,
      tierSource: person.tier_source || 'system',
      profile,
      redirectedFrom: resolvedId !== personId ? personId : null,
      identities,
      attrs,
    };
  }

  function suggestIdentityLink({ identityId, personId, method = 'score', score = 0.8, evidence = {} }) {
    return withImmediateTransaction(db, () => {
      const resolvedPersonId = resolvePersonId(personId);
      if (!resolvedPersonId) throw new Error('person_not_found');

      const ident = db.prepare(`SELECT id, kind FROM identity WHERE id = ?`).get(identityId);
      if (!ident) throw new Error('identity_not_found');
      if (ident.kind === 'bot' || ident.kind === 'shared') {
        return { created: false, blockedByKind: true, kind: ident.kind };
      }

      const activeForIdent = getActivePersonForIdentity(identityId);
      if (activeForIdent && activeForIdent.person_id === resolvedPersonId) {
        return { created: false, alreadyLinked: true, status: activeForIdent.status };
      }

      const personIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(resolvedPersonId).map((r) => r.identity_id);

      const check = hasCannotConstraintBetweenSets([identityId], personIdentities);
      if (check.conflict) {
        return { created: false, blockedByConstraint: true };
      }

      const existing = db.prepare(
        `SELECT status FROM identity_link WHERE identity_id = ? AND person_id = ?`,
      ).get(identityId, resolvedPersonId);
      if (existing) {
        if (existing.status === 'suggested') {
          db.prepare(
            `UPDATE identity_link SET method = ?, score = ?, evidence = ?
             WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`,
          ).run(method, score, JSON.stringify(evidence), identityId, resolvedPersonId);
          return { created: false, updated: true, identityId, personId: resolvedPersonId, status: 'suggested' };
        }
        return { created: false, status: existing.status };
      }

      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, version)
         VALUES (?, ?, 'suggested', ?, ?, ?, 1)`,
      ).run(identityId, resolvedPersonId, method, score, JSON.stringify(evidence));
      return { created: true, identityId, personId: resolvedPersonId, status: 'suggested' };
    });
  }

  function listIdentitySuggestions({ limit = null, weeklyCap = null } = {}) {
    const rows = db.prepare(
      `SELECT il.identity_id, il.person_id, il.status, il.method, il.score, il.evidence,
              i.channel, i.native_id, i.display_name AS identity_name, i.message_count AS identity_message_count,
              p.display_name AS person_name, p.priority, p.tier, p.tier_source, p.is_self,
              cand_link.person_id AS candidate_person_id,
              cand_p.priority AS candidate_priority,
              cand_p.tier AS candidate_tier,
              cand_p.tier_source AS candidate_tier_source,
              cand_p.is_self AS candidate_is_self,
              (
                SELECT COUNT(*) FROM work_item wi
                WHERE wi.status IN ('published', 'pending_verification')
                  AND wi.person_id IN (il.person_id, COALESCE(cand_link.person_id, ''))
              ) AS open_work_item_count,
              (
                SELECT COALESCE(SUM(i2.message_count), 0)
                FROM identity_link il2
                JOIN identity i2 ON i2.id = il2.identity_id
                WHERE il2.person_id = il.person_id AND il2.status IN ('auto', 'confirmed')
              ) AS target_message_count
       FROM identity_link il
       JOIN identity i ON i.id = il.identity_id
       JOIN person p ON p.id = il.person_id
       LEFT JOIN identity_link cand_link ON cand_link.identity_id = il.identity_id AND cand_link.status IN ('auto', 'confirmed')
       LEFT JOIN person cand_p ON cand_p.id = cand_link.person_id
       WHERE il.status = 'suggested'
         AND p.merged_into IS NULL
         AND i.kind NOT IN ('bot', 'shared')`,
    ).all().map((row) => {
      const evidence = safeParseJson(row.evidence) || {};
      const rules = Array.isArray(evidence.rules) ? evidence.rules : [];
      const personTier = resolveEffectiveTier({
        tier: row.tier,
        tier_source: row.tier_source,
        priority: row.priority,
      });
      const candidateTier = row.candidate_person_id
        ? resolveEffectiveTier({
            tier: row.candidate_tier,
            tier_source: row.candidate_tier_source,
            priority: row.candidate_priority,
          })
        : 'C';
      const highestTier = higherTier(personTier, candidateTier);
      const prioritySortRank = (row.is_self || row.candidate_is_self || highestTier === 'S')
        ? 2
        : highestTier === 'A'
          ? 1
          : 0;
      const totalMessages = (row.identity_message_count || 0) + (row.target_message_count || 0);
      return {
        identity_id: row.identity_id,
        person_id: row.person_id,
        candidate_person_id: row.candidate_person_id || evidence.candidatePersonId || null,
        status: row.status,
        method: row.method,
        score: row.score,
        channel: row.channel,
        native_id: row.native_id,
        identity_name: row.identity_name,
        person_name: row.person_name,
        priority: row.priority,
        tier: personTier,
        is_self: Boolean(row.is_self),
        openWorkItemCount: row.open_work_item_count || 0,
        messageCount: totalMessages,
        breakdown: Array.isArray(evidence.breakdown) ? evidence.breakdown : [],
        recallReasons: Array.isArray(evidence.recallReasons) ? evidence.recallReasons : [],
        rules,
        evidence,
        _sortPriority: prioritySortRank,
        _sortOpenWi: (row.open_work_item_count || 0) > 0 ? 1 : 0,
        _sortRuleBoost: rules.includes('R7') ? 2 : rules.includes('R8') ? 1 : 0,
        _sortMessages: totalMessages,
      };
    });

    rows.sort((a, b) => {
      if (b._sortPriority !== a._sortPriority) return b._sortPriority - a._sortPriority;
      if (b._sortOpenWi !== a._sortOpenWi) return b._sortOpenWi - a._sortOpenWi;
      if (b._sortRuleBoost !== a._sortRuleBoost) return b._sortRuleBoost - a._sortRuleBoost;
      if (b._sortMessages !== a._sortMessages) return b._sortMessages - a._sortMessages;
      return (b.score || 0) - (a.score || 0);
    });

    const cleaned = rows.map(({ _sortPriority, _sortOpenWi, _sortRuleBoost, _sortMessages, ...rest }) => rest);
    const effectiveLimit = limit ?? weeklyCap;
    if (effectiveLimit != null && effectiveLimit !== Infinity) {
      return cleaned.slice(0, Math.max(0, Number(effectiveLimit)));
    }
    return cleaned;
  }

  function mergePeople({ targetPersonId, sourcePersonId, decidedBy = 'user', reason = '', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      const targetId = resolvePersonId(targetPersonId);
      const sourceId = resolvePersonId(sourcePersonId);
      if (!targetId || !sourceId) throw new Error('person_not_found');
      if (targetId === sourceId) return { ok: true, targetPersonId: targetId, merged: false };

      const targetIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(targetId).map((r) => r.identity_id);
      const sourceIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(sourceId).map((r) => r.identity_id);

      const check = hasCannotConstraintBetweenSets(targetIdentities, sourceIdentities);
      if (check.conflict) {
        return { ok: false, error: 'identity_conflict', conflictPair: check.pair };
      }

      // Move active links from sourceId to targetId
      for (const identId of sourceIdentities) {
        db.prepare(`DELETE FROM identity_link WHERE identity_id = ? AND person_id = ?`).run(identId, sourceId);
        db.prepare(
          `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
           VALUES (?, ?, 'confirmed', 'user', 1.0, ?, ?, ?, 1)
           ON CONFLICT(identity_id, person_id) DO UPDATE SET
             status = 'confirmed',
             method = 'user',
             decided_by = excluded.decided_by,
             decided_at = excluded.decided_at,
             version = identity_link.version + 1`,
        ).run(identId, targetId, JSON.stringify({ mergedFrom: sourceId, reason }), decidedBy, timestamp);
      }

      // Remove any dangling suggested links pointing to sourceId or between merged identities
      db.prepare(`DELETE FROM identity_link WHERE person_id = ? AND status = 'suggested'`).run(sourceId);
      for (const identId of targetIdentities) {
        db.prepare(`DELETE FROM identity_link WHERE identity_id = ? AND person_id = ? AND status = 'suggested'`)
          .run(identId, targetId);
      }

      // Preserve highest effective tier across merged people & sync legacy priority
      const targetRow = db.prepare('SELECT priority, tier, tier_source FROM person WHERE id = ?').get(targetId);
      const sourceRow = db.prepare('SELECT priority, tier, tier_source FROM person WHERE id = ?').get(sourceId);
      const mergedTier = higherTier(resolveEffectiveTier(targetRow), resolveEffectiveTier(sourceRow));
      const mergedTierSource =
        targetRow?.tier_source === 'user' || sourceRow?.tier_source === 'user' ? 'user' : 'system';
      db.prepare(`UPDATE person SET tier = ?, tier_source = ?, priority = ? WHERE id = ?`)
        .run(mergedTier, mergedTierSource, tierToPriority(mergedTier), targetId);

      // Migrate person_profile (target fields win when non-empty)
      const targetProf = db.prepare('SELECT * FROM person_profile WHERE person_id = ?').get(targetId);
      const sourceProf = db.prepare('SELECT * FROM person_profile WHERE person_id = ?').get(sourceId);
      if (sourceProf && !targetProf) {
        db.prepare(`UPDATE person_profile SET person_id = ? WHERE person_id = ?`).run(targetId, sourceId);
      } else if (sourceProf && targetProf) {
        db.prepare(
          `UPDATE person_profile SET
             job_title = COALESCE(NULLIF(job_title, ''), ?),
             company_name = COALESCE(NULLIF(company_name, ''), ?),
             department = COALESCE(NULLIF(department, ''), ?),
             email = COALESCE(NULLIF(email, ''), ?),
             phone = COALESCE(NULLIF(phone, ''), ?),
             city = COALESCE(NULLIF(city, ''), ?),
             birth_month = COALESCE(NULLIF(birth_month, ''), ?),
             notes = COALESCE(NULLIF(notes, ''), ?),
             updated_at = ?
           WHERE person_id = ?`,
        ).run(
          sourceProf.job_title,
          sourceProf.company_name,
          sourceProf.department,
          sourceProf.email,
          sourceProf.phone,
          sourceProf.city,
          sourceProf.birth_month,
          sourceProf.notes,
          timestamp,
          targetId,
        );
        db.prepare('DELETE FROM person_profile WHERE person_id = ?').run(sourceId);
      }

      // Migrate affiliations & avoid duplicate identical org+title+valid_from rows
      db.prepare(`UPDATE affiliation SET person_id = ? WHERE person_id = ?`).run(targetId, sourceId);

      // Migrate work_item_participant without PK collisions
      const srcParts = db.prepare('SELECT * FROM work_item_participant WHERE person_id = ?').all(sourceId);
      for (const sp of srcParts) {
        const existingPart = db.prepare(
          'SELECT * FROM work_item_participant WHERE work_item_id = ? AND person_id = ?',
        ).get(sp.work_item_id, targetId);
        if (!existingPart) {
          db.prepare(
            'UPDATE work_item_participant SET person_id = ? WHERE work_item_id = ? AND person_id = ?',
          ).run(targetId, sp.work_item_id, sourceId);
        } else {
          db.prepare('DELETE FROM work_item_participant WHERE work_item_id = ? AND person_id = ?')
            .run(sp.work_item_id, sourceId);
        }
      }

      // Migrate source pin person overrides
      db.prepare('UPDATE work_item_source_pin SET override_person_id = ? WHERE override_person_id = ?')
        .run(targetId, sourceId);

      // Migrate person_project links (manual wins over excluded on collision)
      const hasPersonProject = Boolean(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'person_project'").get(),
      );
      if (hasPersonProject) {
        const srcProjLinks = db.prepare('SELECT * FROM person_project WHERE person_id = ?').all(sourceId);
        for (const sp of srcProjLinks) {
          const existingLink = db.prepare(
            'SELECT * FROM person_project WHERE person_id = ? AND project_id = ?',
          ).get(targetId, sp.project_id);
          if (!existingLink) {
            db.prepare(
              'UPDATE person_project SET person_id = ?, updated_at = ? WHERE person_id = ? AND project_id = ?',
            ).run(targetId, timestamp, sourceId, sp.project_id);
          } else {
            if (sp.status === 'manual' && existingLink.status !== 'manual') {
              db.prepare(
                `UPDATE person_project SET status = 'manual', updated_at = ? WHERE person_id = ? AND project_id = ?`,
              ).run(timestamp, targetId, sp.project_id);
            }
            db.prepare('DELETE FROM person_project WHERE person_id = ? AND project_id = ?')
              .run(sourceId, sp.project_id);
          }
        }
      }

      // Migrate person_relation edges (remove self-loops and collisions)
      const srcRels = db.prepare(
        'SELECT * FROM person_relation WHERE from_person_id = ? OR to_person_id = ?',
      ).all(sourceId, sourceId);
      for (const rel of srcRels) {
        const newFrom = rel.from_person_id === sourceId ? targetId : rel.from_person_id;
        const newTo = rel.to_person_id === sourceId ? targetId : rel.to_person_id;
        if (newFrom === newTo) {
          db.prepare('DELETE FROM person_relation WHERE id = ?').run(rel.id);
          continue;
        }
        const dupRel = db.prepare(
          'SELECT id FROM person_relation WHERE from_person_id = ? AND to_person_id = ? AND relation_type = ? AND id != ?',
        ).get(newFrom, newTo, rel.relation_type, rel.id);
        if (dupRel) {
          db.prepare('DELETE FROM person_relation WHERE id = ?').run(rel.id);
        } else {
          db.prepare('UPDATE person_relation SET from_person_id = ?, to_person_id = ?, updated_at = ? WHERE id = ?')
            .run(newFrom, newTo, timestamp, rel.id);
        }
      }

      // Path compression: redirect sourceId and any person previously merged into sourceId directly to targetId
      db.prepare(`UPDATE person SET merged_into = ? WHERE id = ? OR merged_into = ?`).run(targetId, sourceId, sourceId);

      // Re-point open work items & mark stale so downstream re-summarizes across combined channels
      db.prepare(`UPDATE work_item SET person_id = ?, status = 'stale', updated_at = ? WHERE person_id = ?`)
        .run(targetId, timestamp, sourceId);

      const eventPayload = { targetPersonId: targetId, sourcePersonId: sourceId, movedIdentities: sourceIdentities, reason };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'merge', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);

      return { ok: true, merged: true, ...eventPayload };
    });
  }

  function splitIdentityFromPerson({ personId, identityId, decidedBy = 'user', reason = '', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      const resolvedPersonId = resolvePersonId(personId);
      if (!resolvedPersonId) throw new Error('person_not_found');

      const activeLink = db.prepare(
        `SELECT * FROM identity_link WHERE identity_id = ? AND person_id = ? AND status IN ('auto', 'confirmed')`,
      ).get(identityId, resolvedPersonId);
      if (!activeLink) throw new Error('identity_link_not_active');

      const remainingIdentities = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed') AND identity_id != ?`,
      ).all(resolvedPersonId, identityId).map((r) => r.identity_id);

      const ident = db.prepare('SELECT * FROM identity WHERE id = ?').get(identityId);

      // Mark old link rejected
      db.prepare(
        `UPDATE identity_link
         SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
         WHERE identity_id = ? AND person_id = ?`,
      ).run(decidedBy, timestamp, identityId, resolvedPersonId);

      // Add permanent 'cannot' constraints against remaining identities of the old person
      for (const otherId of remainingIdentities) {
        const [a, b] = orderedPair(identityId, otherId);
        db.prepare(
          `INSERT OR IGNORE INTO link_constraint (identity_a, identity_b, type, source, reason, created_at)
           VALUES (?, ?, 'cannot', ?, ?, ?)`,
        ).run(a, b, decidedBy, reason || 'user_split', timestamp);
      }

      // Create new person for split identity
      const newPersonId = `per_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO person (id, display_name, is_self, priority, tier, tier_source, created_at)
         VALUES (?, ?, 0, 'normal', 'B', 'system', ?)`,
      ).run(newPersonId, ident.display_name || ident.native_id, timestamp);

      db.prepare(
        `INSERT INTO identity_link (identity_id, person_id, status, method, score, evidence, decided_by, decided_at, version)
         VALUES (?, ?, 'confirmed', 'user', 1.0, ?, ?, ?, 1)`,
      ).run(identityId, newPersonId, JSON.stringify({ splitFrom: resolvedPersonId, reason }), decidedBy, timestamp);

      // Invalidate dependent work_items (acceptance case #2 in 跨渠道身份识别方案 §8)
      const staleRes = db.prepare(
        `UPDATE work_item SET status = 'stale', updated_at = ?
         WHERE person_id = ? AND status IN ('published', 'pending_verification')`,
      ).run(timestamp, resolvedPersonId);

      const eventPayload = {
        originalPersonId: resolvedPersonId,
        newPersonId,
        identityId,
        invalidatedWorkItems: staleRes.changes,
        cannotConstraintsAdded: remainingIdentities.length,
      };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'split', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);

      return { ok: true, ...eventPayload };
    });
  }

  function decideIdentitySuggestion({ identityId, personId = null, decision, decidedBy = 'user', idempotencyKey = null, nowMs = Date.now() }) {
    const timestamp = nowIso(nowMs);
    if (decision === 'skip') return { ok: true, decision: 'skip' };
    if (!['same', 'different'].includes(decision)) {
      throw new Error('invalid_decision');
    }

    if (idempotencyKey) {
      const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
      if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
    }

    let resolvedTargetPersonId = personId ? resolvePersonId(personId) : null;
    if (!resolvedTargetPersonId) {
      const suggestionsForIdent = db.prepare(
        `SELECT il.person_id FROM identity_link il
         JOIN person p ON p.id = il.person_id
         WHERE il.identity_id = ? AND il.status = 'suggested' AND p.merged_into IS NULL`,
      ).all(identityId);
      if (suggestionsForIdent.length === 1) {
        resolvedTargetPersonId = resolvePersonId(suggestionsForIdent[0].person_id);
      } else {
        throw new Error('person_not_found');
      }
    }

    if (decision === 'same') {
      const current = getActivePersonForIdentity(identityId);
      if (current && current.person_id !== resolvedTargetPersonId) {
        return mergePeople({
          targetPersonId: resolvedTargetPersonId,
          sourcePersonId: current.person_id,
          decidedBy,
          reason: 'suggestion_confirmed',
          idempotencyKey,
          nowMs,
        });
      }
      return withImmediateTransaction(db, () => {
        if (idempotencyKey) {
          const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
          if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
        }
        db.prepare(
          `UPDATE identity_link SET status = 'confirmed', decided_by = ?, decided_at = ?, version = version + 1
           WHERE identity_id = ? AND person_id = ?`,
        ).run(decidedBy, timestamp, identityId, resolvedTargetPersonId);
        const eventPayload = { decision: 'same', personId: resolvedTargetPersonId, identityId };
        db.prepare(
          `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
           VALUES (?, 'confirm', ?, ?, ?, ?)`,
        ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);
        return { ok: true, ...eventPayload };
      });
    }

    return withImmediateTransaction(db, () => {
      if (idempotencyKey) {
        const dup = db.prepare('SELECT payload_json FROM identity_event WHERE idempotency_key = ?').get(idempotencyKey);
        if (dup) return { ok: true, idempotentReplay: true, ...JSON.parse(dup.payload_json) };
      }

      db.prepare(
        `UPDATE identity_link SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
         WHERE identity_id = ? AND person_id = ?`,
      ).run(decidedBy, timestamp, identityId, resolvedTargetPersonId);

      const peerIds = db.prepare(
        `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
      ).all(resolvedTargetPersonId).map((r) => r.identity_id);

      const candidateActive = getActivePersonForIdentity(identityId);
      const candidateSet = candidateActive
        ? db.prepare(
            `SELECT identity_id FROM identity_link WHERE person_id = ? AND status IN ('auto', 'confirmed')`,
          ).all(candidateActive.person_id).map((r) => r.identity_id)
        : [identityId];

      for (const cid of candidateSet) {
        for (const peerId of peerIds) {
          if (cid === peerId) continue;
          const [a, b] = orderedPair(cid, peerId);
          db.prepare(
            `INSERT OR IGNORE INTO link_constraint (identity_a, identity_b, type, source, reason, created_at)
             VALUES (?, ?, 'cannot', ?, 'suggestion_rejected', ?)`,
          ).run(a, b, decidedBy, timestamp);
        }
      }

      const eventPayload = { decision: 'different', identityId, personId: resolvedTargetPersonId };
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, idempotency_key, created_at)
         VALUES (?, 'reject', ?, ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify(eventPayload), idempotencyKey, timestamp);
      return { ok: true, ...eventPayload };
    });
  }

  function setPersonSelf(arg1, arg2) {
    const opts =
      typeof arg1 === 'string'
        ? { personId: arg1, isSelf: arg2 !== undefined ? Boolean(arg2) : true }
        : { ...(arg1 || {}) };
    const { personId, isSelf = true, decidedBy = 'user', nowMs = Date.now() } = opts;
    if (!personId) throw new Error('person_not_found');

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const flag = isSelf ? 1 : 0;
      db.prepare(`UPDATE person SET is_self = ? WHERE id = ?`).run(flag, resolvedId);
      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, 'confirm', ?, ?, ?)`,
      ).run(
        `iev_${randomUUID().slice(0, 12)}`,
        decidedBy,
        JSON.stringify({ action: 'set_self', personId: resolvedId, isSelf: Boolean(flag) }),
        timestamp,
      );
      return {
        ok: true,
        personId: resolvedId,
        isSelf: Boolean(flag),
        person: getPerson(resolvedId),
      };
    });
  }

  function setPersonTier({ personId, tier, decidedBy = 'user', nowMs = Date.now() }) {
    const normTier = normalizeTier(tier);
    if (!normTier) throw new Error('invalid_tier');
    if (!personId) throw new Error('person_not_found');

    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const resolvedId = resolvePersonId(personId);
      if (!resolvedId) throw new Error('person_not_found');
      const prev = db.prepare('SELECT id, display_name, priority, tier, tier_source FROM person WHERE id = ?').get(resolvedId);
      const prevTier = resolveEffectiveTier(prev);
      const nextPriority = tierToPriority(normTier);

      db.prepare(`UPDATE person SET tier = ?, tier_source = 'user', priority = ? WHERE id = ?`)
        .run(normTier, nextPriority, resolvedId);

      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, 'tier_change', ?, ?, ?)`,
      ).run(
        `iev_${randomUUID().slice(0, 12)}`,
        decidedBy,
        JSON.stringify({ action: 'set_tier', personId: resolvedId, fromTier: prevTier, toTier: normTier }),
        timestamp,
      );

      return {
        ok: true,
        personId: resolvedId,
        displayName: prev?.display_name || resolvedId,
        fromTier: prevTier,
        tier: normTier,
        priority: nextPriority,
        person: getPerson(resolvedId),
      };
    });
  }

  function listPeople({ limit = 100, includeMerged = false, tier = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const tierFilterSet = tier
      ? new Set((Array.isArray(tier) ? tier : String(tier).split(',')).map((t) => normalizeTier(t)).filter(Boolean))
      : null;
    const personSelectSql = `
      SELECT p.*,
             COALESCE(
               (SELECT pp.company_name FROM person_profile pp WHERE pp.person_id = p.id AND pp.company_name IS NOT NULL AND trim(pp.company_name) <> '' LIMIT 1),
               (SELECT o.name FROM affiliation a JOIN organization o ON o.id = a.organization_id WHERE a.person_id = p.id AND o.name <> '' ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.is_primary DESC, a.valid_from DESC LIMIT 1),
               (SELECT trim(ia.raw_value) FROM identity_link il JOIN identity_attr ia ON ia.identity_id = il.identity_id WHERE il.person_id = p.id AND il.status IN ('auto', 'confirmed') AND ia.type IN ('company', 'corp_name', 'remark_corp_name', 'organization', 'org') AND trim(ia.raw_value) <> '' ORDER BY CASE ia.authority WHEN 'authoritative' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END, ia.observed_at DESC LIMIT 1)
             ) AS _company,
             COALESCE(
               (SELECT pp.job_title FROM person_profile pp WHERE pp.person_id = p.id AND pp.job_title IS NOT NULL AND trim(pp.job_title) <> '' LIMIT 1),
               (SELECT a.title FROM affiliation a WHERE a.person_id = p.id AND a.title IS NOT NULL AND trim(a.title) <> '' ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.is_primary DESC, a.valid_from DESC LIMIT 1)
             ) AS _job_title,
             COALESCE(
               (SELECT pp.department FROM person_profile pp WHERE pp.person_id = p.id AND pp.department IS NOT NULL AND trim(pp.department) <> '' LIMIT 1),
               (SELECT a.department FROM affiliation a WHERE a.person_id = p.id AND a.department IS NOT NULL AND trim(a.department) <> '' ORDER BY CASE WHEN a.valid_to IS NULL THEN 0 ELSE 1 END, a.is_primary DESC, a.valid_from DESC LIMIT 1)
             ) AS _department
      FROM person p
    `;
    const peopleRows = includeMerged
      ? db.prepare(`${personSelectSql} ORDER BY p.is_self DESC, p.created_at ASC`).all()
      : db.prepare(`${personSelectSql} WHERE p.merged_into IS NULL ORDER BY p.is_self DESC, p.created_at ASC`).all();

    const peopleById = new Map(peopleRows.map((p) => [p.id, p]));
    function resolveMergedTarget(personId) {
      let current = personId;
      const visited = new Set();
      while (current && !visited.has(current)) {
        visited.add(current);
        const node = peopleById.get(current);
        if (!node) return null;
        if (!node.merged_into) return node.id;
        current = node.merged_into;
      }
      return current;
    }

    const preparedPeople = peopleRows.map((p) => ({
      p,
      targetId: p.merged_into ? resolveMergedTarget(p.id) : p.id,
    }));

    const identitiesByPerson = new Map();
    const identityRows = db.prepare(
      `SELECT il.person_id AS target_person_id, i.*, il.status AS link_status,
              il.method AS link_method, il.version AS link_version
       FROM identity_link il
       JOIN person p ON p.id = il.person_id
       JOIN identity i ON i.id = il.identity_id
       WHERE p.merged_into IS NULL AND il.status IN ('auto', 'confirmed')
       ORDER BY il.person_id, i.channel, i.native_id`,
    ).all();
    for (const row of identityRows) {
      const targetId = row.target_person_id;
      delete row.target_person_id;
      if (!identitiesByPerson.has(targetId)) identitiesByPerson.set(targetId, []);
      identitiesByPerson.get(targetId).push(row);
    }

    const statsByPerson = new Map();
    const statRows = db.prepare(
      `SELECT il.person_id AS target_person_id, COUNT(sv.id) AS active_count,
              MAX(sv.occurred_at) AS last_at
       FROM identity_link il
       JOIN person p ON p.id = il.person_id
       JOIN source_version sv ON sv.sender_identity_id = il.identity_id
       WHERE p.merged_into IS NULL AND il.status IN ('auto', 'confirmed') AND sv.retracted = 0
       GROUP BY il.person_id`,
    ).all();
    for (const row of statRows) statsByPerson.set(row.target_person_id, row);

    const ranked = preparedPeople
      .map(({ p, targetId }) => {
        const identities = identitiesByPerson.get(targetId) || [];
        const sourceStats = statsByPerson.get(targetId) || { active_count: 0, last_at: null };
        const identMsgSum = identities.reduce((sum, identity) => sum + (identity.message_count || 0), 0);
        const effectiveTier = resolveEffectiveTier(p);
        return {
          p,
          effectiveTier,
          targetId,
          identities,
          sourceStats,
          messageCount: Math.max(sourceStats.active_count || 0, identMsgSum),
        };
      })
      .filter((entry) => !tierFilterSet || tierFilterSet.size === 0 || tierFilterSet.has(entry.effectiveTier));

    ranked.sort((a, b) => {
      const aSelf = Boolean(a.p.is_self);
      const bSelf = Boolean(b.p.is_self);
      if (aSelf !== bSelf) return aSelf ? -1 : 1;
      const pa = tierRankOf(a.effectiveTier);
      const pb = tierRankOf(b.effectiveTier);
      if (pa !== pb) return pa - pb;
      if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount;
      return String(a.p.created_at || '').localeCompare(String(b.p.created_at || ''));
    });

    const selected = ranked.slice(0, safeLimit);
    const selectedPersonIds = selected.map(({ p }) => p.id);
    const identityTargetIds = new Map();
    for (const { targetId, identities } of selected) {
      if (!targetId) continue;
      for (const identity of identities) {
        if (!identityTargetIds.has(identity.id)) identityTargetIds.set(identity.id, targetId);
      }
    }
    const selectedIdentityIds = [...identityTargetIds.keys()];
    const sourceProjectsByPerson = new Map();
    const workItemProjectsByPerson = new Map();
    const workItemsByPerson = new Map();
    const pendingSuggestionsByPerson = new Map();

    if (selectedIdentityIds.length > 0) {
      const projectRows = db.prepare(
        `SELECT DISTINCT sv.sender_identity_id, pr.id, pr.name
         FROM source_version sv
         JOIN project pr ON pr.id = sv.project_id
         WHERE sv.sender_identity_id IN (${selectedIdentityIds.map(() => '?').join(',')})
           AND sv.retracted = 0
         ORDER BY pr.id, pr.name, sv.sender_identity_id`,
      ).all(...selectedIdentityIds);
      for (const row of projectRows) {
        const identityId = row.sender_identity_id;
        delete row.sender_identity_id;
        const targetId = identityTargetIds.get(identityId);
        if (!sourceProjectsByPerson.has(targetId)) {
          sourceProjectsByPerson.set(targetId, []);
        }
        sourceProjectsByPerson.get(targetId).push(row);
      }
    }

    const excludedProjectsByPerson = new Map();
    if (selectedPersonIds.length > 0) {
      const placeholders = selectedPersonIds.map(() => '?').join(',');
      let wiProjectRows;
      try {
        wiProjectRows = db.prepare(
          `SELECT DISTINCT wi.person_id, pr.id, pr.name, 'derived' AS link_status
           FROM work_item wi
           JOIN project pr ON pr.id = wi.project_id
           WHERE wi.person_id IN (${placeholders})
           UNION ALL
           SELECT pp.person_id, pr.id, pr.name, pp.status AS link_status
           FROM person_project pp
           JOIN project pr ON pr.id = pp.project_id
           WHERE pp.person_id IN (${placeholders})
           ORDER BY 1, 2, 3`,
        ).all(...selectedPersonIds, ...selectedPersonIds);
      } catch (err) {
        if (!String(err?.message || '').includes('no such table')) throw err;
        wiProjectRows = db.prepare(
          `SELECT DISTINCT wi.person_id, pr.id, pr.name, 'derived' AS link_status
           FROM work_item wi
           JOIN project pr ON pr.id = wi.project_id
           WHERE wi.person_id IN (${placeholders})
           ORDER BY wi.person_id, pr.id, pr.name`,
        ).all(...selectedPersonIds);
      }
      for (const row of wiProjectRows) {
        const personId = row.person_id;
        const linkStatus = row.link_status;
        delete row.person_id;
        delete row.link_status;
        if (linkStatus === 'excluded') {
          if (!excludedProjectsByPerson.has(personId)) excludedProjectsByPerson.set(personId, new Set());
          excludedProjectsByPerson.get(personId).add(row.id);
          continue;
        }
        if (!workItemProjectsByPerson.has(personId)) {
          workItemProjectsByPerson.set(personId, []);
        }
        workItemProjectsByPerson.get(personId).push({ ...row, source: linkStatus });
      }

      const workItemRows = db.prepare(
        `SELECT id, person_id, publish_key, project_id, status, title, updated_at
         FROM work_item
         WHERE person_id IN (${placeholders})
         ORDER BY updated_at DESC`,
      ).all(...selectedPersonIds);
      for (const row of workItemRows) {
        const personId = row.person_id;
        delete row.person_id;
        if (!workItemsByPerson.has(personId)) workItemsByPerson.set(personId, []);
        workItemsByPerson.get(personId).push(row);
      }

      const suggestionRows = db.prepare(
        `SELECT person_id, COUNT(*) AS c
         FROM identity_link
         WHERE person_id IN (${placeholders}) AND status = 'suggested'
         GROUP BY person_id`,
      ).all(...selectedPersonIds);
      for (const row of suggestionRows) pendingSuggestionsByPerson.set(row.person_id, row.c);
    }

    return selected.map(({ p, effectiveTier, targetId, identities, sourceStats, messageCount }) => {
      const projects = sourceProjectsByPerson.get(targetId) || [];
      const wiProjects = workItemProjectsByPerson.get(p.id) || [];
      const excludedSet = excludedProjectsByPerson.get(p.id);
      const projectMap = new Map([...projects, ...wiProjects].map((pr) => [pr.id, pr]));
      if (excludedSet) {
        for (const exId of excludedSet) projectMap.delete(exId);
      }
      const workItems = workItemsByPerson.get(p.id) || [];
      const openWorkItemCount = workItems.filter(
        (w) => w.status === 'published' || w.status === 'pending_verification',
      ).length;
      const { _company, _job_title, _department, ...cleanP } = p;
      return {
        ...cleanP,
        company: _company || null,
        jobTitle: _job_title || null,
        department: _department || null,
        tier: effectiveTier,
        tierSource: p.tier_source || 'system',
        isSelf: Boolean(p.is_self),
        identityCount: identities.length,
        messageCount,
        channels: [...new Set(identities.map((i) => i.channel))],
        lastSeenAt: sourceStats.last_at || identities.map((i) => i.last_seen_at).filter(Boolean).sort().pop() || null,
        projects: [...projectMap.values()],
        workItemCount: workItems.length,
        openWorkItemCount,
        latestWorkItem: workItems[0] || null,
        recentWorkItems: workItems.slice(0, 5),
        pendingSuggestionsCount: pendingSuggestionsByPerson.get(p.id) || 0,
        identities,
      };
    });
  }

  function setIdentityKind({ identityId, kind, decidedBy = 'user', nowMs = Date.now() }) {
    if (!['person', 'shared', 'bot'].includes(kind)) throw new Error('invalid_kind');
    const timestamp = nowIso(nowMs);
    return withImmediateTransaction(db, () => {
      const ident = db.prepare('SELECT id, kind FROM identity WHERE id = ?').get(identityId);
      if (!ident) throw new Error('identity_not_found');
      db.prepare('UPDATE identity SET kind = ? WHERE id = ?').run(kind, identityId);

      if (kind === 'shared' || kind === 'bot') {
        db.prepare(
          `UPDATE identity_link SET status = 'rejected', decided_by = ?, decided_at = ?, version = version + 1
           WHERE identity_id = ? AND status IN ('auto', 'confirmed', 'suggested')`,
        ).run(decidedBy, timestamp, identityId);
      }

      db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, 'kind_change', ?, ?, ?)`,
      ).run(`iev_${randomUUID().slice(0, 12)}`, decidedBy, JSON.stringify({ identityId, from: ident.kind, to: kind }), timestamp);

      return { ok: true, identityId, kind };
    });
  }

  return {
    resolvePersonId,
    ensureIdentityTx,
    getPerson,
    suggestIdentityLink,
    listIdentitySuggestions,
    mergePeople,
    splitIdentityFromPerson,
    decideIdentitySuggestion,
    setPersonSelf,
    setPersonTier,
    listPeople,
    setIdentityKind,
  };
}
