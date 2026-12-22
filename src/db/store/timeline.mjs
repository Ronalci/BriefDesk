import {
  higherTier,
  resolveEffectiveTier,
  TIER_SCORE,
} from '../../shared/contact-tiers.mjs';
import {
  hydrateBriefRow,
  resolveActivePersonCompanies,
  resolvePersonCompany as resolvePersonCompanyInDb,
} from '../brief-query.mjs';
import { buildRelationGraphSafe } from './relations.mjs';
import { readEvidenceFile } from '../vault.mjs';
import {
  conversationNameFromEvidence,
  formatConnectionLabel,
  organizationNameFromScope,
} from '../../connection-display.mjs';
import {
  EVIDENCE_READ_CONCURRENCY,
  isSourceUnauthorized,
  mapWithConcurrency,
  safeParseJson,
  sanitizeExternalUrl,
  timelineSenderNames,
} from './shared.mjs';

export function createTimelineModule({ db, vaultDir, identity, drafts }) {
  const { getPerson, resolvePersonId } = identity;
  const { getWorkItemDraft } = drafts;

  function parseScopeCached(scopeCache, connectionId, rawScope) {
    if (!rawScope) return {};
    if (typeof rawScope === 'object') return rawScope;
    const key = connectionId || rawScope;
    let parsed = scopeCache.get(key);
    if (parsed === undefined) {
      parsed = safeParseJson(rawScope) || {};
      scopeCache.set(key, parsed);
    }
    return parsed;
  }

  function connectionLabel(row, scopeCache = null) {
    const scope = scopeCache
      ? parseScopeCached(scopeCache, row.connection_id, row.connection_scope_json)
      : row.connection_scope_json;
    return formatConnectionLabel(row.connection_name || row.display_name, organizationNameFromScope(scope))
      || row.connection_id;
  }

  function resolvePersonCompany(personId, projectOrgId = null) {
    return resolvePersonCompanyInDb(db, personId, projectOrgId);
  }

  async function getPersonTimeline(personId) {
    const basePerson = getPerson(personId);
    if (!basePerson) return null;
    const resolvedId = basePerson.id;
    const identIds = basePerson.identities.map((i) => i.id);

    const hasPinTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_item_source_pin'").get(),
    );
    const hasPartTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_item_participant'").get(),
    );
    const hasRelTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'person_relation'").get(),
    );

    const sourceRowMap = new Map();
    if (identIds.length) {
      const ownRows = db.prepare(
        `SELECT sv.*, c.display_name AS connection_name, c.scope_json AS connection_scope_json,
                c.status AS connection_status,
                pr.name AS project_name, pr.organization_id AS project_org_id,
                smc.has_unparsed_attachments, smc.attachments_json,
                0 AS _via_override
         FROM source_version sv
         JOIN connection c ON c.id = sv.connection_id
         LEFT JOIN project pr ON pr.id = sv.project_id
         LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
         WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')})
           AND sv.retracted = 0`,
      ).all(...identIds);
      for (const row of ownRows) sourceRowMap.set(row.id, row);
    }
    if (hasPinTable) {
      const overrideRows = db.prepare(
        `SELECT sv.*, c.display_name AS connection_name, c.scope_json AS connection_scope_json,
                c.status AS connection_status,
                pr.name AS project_name, pr.organization_id AS project_org_id,
                smc.has_unparsed_attachments, smc.attachments_json,
                1 AS _via_override
         FROM work_item_source_pin wisp
         JOIN source_version sv ON sv.id = wisp.source_version_id
         JOIN connection c ON c.id = sv.connection_id
         LEFT JOIN project pr ON pr.id = sv.project_id
         LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
         WHERE wisp.override_person_id = ?
           AND sv.retracted = 0`,
      ).all(resolvedId);
      for (const row of overrideRows) {
        if (!sourceRowMap.has(row.id)) sourceRowMap.set(row.id, row);
      }
    }
    const sourceRows = [...sourceRowMap.values()];
    const allSourceIds = sourceRows.map((row) => row.id);

    const pinBySvId = new Map();
    if (hasPinTable && allSourceIds.length > 0) {
      const pinRows = db.prepare(
        `SELECT source_version_id, work_item_id, pin_mode, override_person_id, reason
         FROM work_item_source_pin
         WHERE source_version_id IN (${allSourceIds.map(() => '?').join(',')})`,
      ).all(...allSourceIds);
      for (const pr of pinRows) pinBySvId.set(pr.source_version_id, pr);
    }

    const workItemLinksBySv = new Map();
    if (allSourceIds.length > 0) {
      const evLinks = db.prepare(
        `SELECT DISTINCT e.source_version_id, wi.id, wi.title, wi.status, wi.updated_at
         FROM evidence e
         JOIN work_item wi ON wi.id = e.work_item_id
         WHERE e.source_version_id IN (${allSourceIds.map(() => '?').join(',')})`,
      ).all(...allSourceIds);
      for (const link of evLinks) {
        if (!workItemLinksBySv.has(link.source_version_id)) {
          workItemLinksBySv.set(link.source_version_id, []);
        }
        workItemLinksBySv.get(link.source_version_id).push({
          id: link.id,
          title: link.title,
          status: link.status,
          updatedAt: link.updated_at,
        });
      }
    }

    const sourceReads = await mapWithConcurrency(
      sourceRows,
      EVIDENCE_READ_CONCURRENCY,
      async (row) => {
        const isUnauthorized = isSourceUnauthorized(row);
        if (isUnauthorized) return { status: 'unauthorized' };
        try {
          const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          return { status: 'available', raw };
        } catch {
          return { status: 'missing' };
        }
      },
    );

    const scopeCache = new Map();
    const sourceNotices = [];
    const seenNotices = new Set();
    const timeline = [];

    for (let index = 0; index < sourceRows.length; index += 1) {
      const row = sourceRows[index];
      const read = sourceReads[index];
      const isUnauthorized = read.status === 'unauthorized';
      const availability = read.status;
      let availabilityNotice = null;
      let summary = null;
      let subject = null;
      let externalUrl = null;
      let senderDisplayName = null;
      let conversationName = null;
      const parsedScope = parseScopeCached(scopeCache, row.connection_id, row.connection_scope_json);
      const sourceLabel = connectionLabel(row, scopeCache);

      if (isUnauthorized) {
        availabilityNotice = `来源「${sourceLabel}」未授权或已被撤权，原文已隐藏。`;
        const noticeKey = `unauth:${row.connection_id}`;
        if (!seenNotices.has(noticeKey)) {
          seenNotices.add(noticeKey);
          sourceNotices.push({
            type: 'unauthorized',
            connectionId: row.connection_id,
            sourceName: sourceLabel,
            message: availabilityNotice,
          });
        }
      } else if (availability === 'missing') {
        availabilityNotice = '原文文件缺失或完整性校验失败，暂无法查看原文。';
        const noticeKey = `missing:${row.id}`;
        if (!seenNotices.has(noticeKey)) {
          seenNotices.add(noticeKey);
          sourceNotices.push({
            type: 'missing_source',
            sourceVersionId: row.id,
            connectionId: row.connection_id,
            sourceName: sourceLabel,
            message: availabilityNotice,
          });
        }
      } else {
        const raw = read.raw;
        const cleanText = String(raw?.text || '').replace(/\s+/g, ' ').trim();
        summary = cleanText.length > 160 ? `${cleanText.slice(0, 160)}...` : cleanText;
        subject = raw?.metadata?.subject || null;
        externalUrl = sanitizeExternalUrl(raw?.metadata?.externalUrl || raw?.metadata?.url || null);
        senderDisplayName = raw?.sender?.displayName;
        conversationName = conversationNameFromEvidence({
          channel: row.channel,
          metadata: raw?.metadata,
          senderName: senderDisplayName,
          scope: parsedScope,
        });
        if (raw?.metadata?.linkExpired) {
          availabilityNotice = '外部原文链接已失效，仅保留本地归档原文。';
        }
      }

      const hasUnparsedAttachments = Boolean(row.has_unparsed_attachments);
      const pinInfo = pinBySvId.get(row.id) || null;
      const entry = {
        id: row.id,
        sourceVersionId: row.id,
        senderIdentityId: row.sender_identity_id,
        channel: row.channel,
        nativeId: row.native_id,
        version: row.version,
        occurredAt: row.occurred_at,
        createdAt: row.created_at,
        sourceName: sourceLabel,
        conversationName,
        connectionId: row.connection_id,
        connectionStatus: row.connection_status,
        projectId: row.project_id || null,
        projectName: row.project_name || null,
        authorized: !isUnauthorized,
        availability,
        availabilityNotice,
        canOpenOriginal: !isUnauthorized && availability === 'available',
        externalUrl: !isUnauthorized && availability === 'available' ? externalUrl : null,
        subject,
        summary,
        hasUnparsedAttachments,
        attachmentNotice: hasUnparsedAttachments ? '包含未解析附件，请在原渠道查看完整附件。' : null,
        pinMode: pinInfo?.pin_mode || null,
        pinnedWorkItemId: pinInfo?.work_item_id || null,
        overridePersonId: pinInfo?.override_person_id || null,
        isOverriddenToPerson: Boolean(row._via_override),
        relatedWorkItems: workItemLinksBySv.get(row.id) || [],
      };
      if (availability === 'available') {
        timelineSenderNames.set(entry, senderDisplayName);
      }
      timeline.push(entry);
    }

    // Strict reverse-chronological order with precomputed numeric timestamps
    const sortTs = new Map();
    for (const entry of timeline) {
      sortTs.set(entry, Date.parse(entry.occurredAt));
    }
    timeline.sort((a, b) => {
      const ta = sortTs.get(a);
      const tb = sortTs.get(b);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      const cmpOcc = String(b.occurredAt || '').localeCompare(String(a.occurredAt || ''));
      if (cmpOcc !== 0) return cmpOcc;
      const cmpCreated = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      if (cmpCreated !== 0) return cmpCreated;
      return String(a.id).localeCompare(String(b.id));
    });

    // Surface connection coverage gaps (partial / gap cursors or revoked connections)
    const connIds = [...new Set(sourceRows.map((r) => r.connection_id))];
    if (connIds.length > 0) {
      const gapCursors = db.prepare(
        `SELECT sc.connection_id, sc.scope_key, sc.coverage_status, c.display_name,
                c.scope_json AS connection_scope_json
         FROM sync_cursor sc
         JOIN connection c ON c.id = sc.connection_id
         WHERE sc.connection_id IN (${connIds.map(() => '?').join(',')})
           AND sc.coverage_status IN ('partial', 'gap')`,
      ).all(...connIds);
      for (const gc of gapCursors) {
        const sourceLabel = connectionLabel(gc);
        const key = `gap:${gc.connection_id}:${gc.scope_key}`;
        if (!seenNotices.has(key)) {
          seenNotices.add(key);
          const scopeLabels = {
            external_chats: '外部群聊',
            project_groups: '项目群聊',
            public_feeds: '公开信源',
            INBOX: '收件箱',
            Inbox: '收件箱',
            Sent: '已发送',
            SentItems: '已发送',
            SENT: '已发送',
          };
          const coverageLabels = {
            partial: '部分覆盖',
            gap: '存在缺口',
          };
          const scopeLabel = scopeLabels[gc.scope_key] || gc.scope_key;
          const covLabel = coverageLabels[gc.coverage_status] || gc.coverage_status;
          sourceNotices.push({
            type: 'coverage_gap',
            connectionId: gc.connection_id,
            scopeKey: gc.scope_key,
            coverageStatus: gc.coverage_status,
            sourceName: sourceLabel,
            message: `来源「${sourceLabel} · ${scopeLabel}」同步${covLabel}，可能存在缺失记录。`,
          });
        }
      }
    }

    const employmentCompanyObj = resolvePersonCompany(resolvedId);
    const workItemRows = hasPartTable
      ? db.prepare(
          `SELECT wi.*, pr.name AS project_name, pr.organization_id AS project_org_id,
                  CASE WHEN wi.person_id = ? THEN 'primary' ELSE wip.role END AS participant_role
           FROM work_item wi
           LEFT JOIN project pr ON pr.id = wi.project_id
           LEFT JOIN work_item_participant wip
             ON wip.work_item_id = wi.id AND wip.person_id = ? AND wip.is_removed = 0
           WHERE wi.person_id = ? OR wip.person_id = ?
           ORDER BY wi.updated_at DESC, wi.id ASC`,
        ).all(resolvedId, resolvedId, resolvedId, resolvedId)
      : db.prepare(
          `SELECT wi.*, pr.name AS project_name, pr.organization_id AS project_org_id,
                  'primary' AS participant_role
           FROM work_item wi
           LEFT JOIN project pr ON pr.id = wi.project_id
           WHERE wi.person_id = ?
           ORDER BY wi.updated_at DESC, wi.id ASC`,
        ).all(resolvedId);
    const orgCompanyCache = new Map();
    const workItems = workItemRows.map((row) => {
      let wiCompany = employmentCompanyObj;
      if (!wiCompany && row.project_org_id) {
        if (!orgCompanyCache.has(row.project_org_id)) {
          orgCompanyCache.set(row.project_org_id, resolvePersonCompany(resolvedId, row.project_org_id));
        }
        wiCompany = orgCompanyCache.get(row.project_org_id);
      }
      const { participant_role, ...cleanRow } = row;
      return {
        ...hydrateBriefRow(db, {
          ...cleanRow,
          company_id: wiCompany?.id || null,
          company_name: wiCompany?.name || null,
        }),
        participantRole: participant_role || 'primary',
      };
    });

    const projectMap = new Map();
    for (const row of sourceRows) {
      if (row.project_id && row.project_name) {
        projectMap.set(row.project_id, {
          id: row.project_id,
          name: row.project_name,
          organizationId: row.project_org_id || null,
          source: 'derived',
        });
      }
    }
    for (const wi of workItems) {
      if (wi.project_id && wi.project_name) {
        projectMap.set(wi.project_id, {
          id: wi.project_id,
          name: wi.project_name,
          organizationId: wi.project_org_id || null,
          source: 'derived',
        });
      }
    }
    const hasPersonProjectTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'person_project'").get(),
    );
    if (hasPersonProjectTable) {
      const ppRows = db.prepare(
        `SELECT pp.project_id, pp.status, pp.role, pr.name AS project_name, pr.organization_id AS project_org_id
         FROM person_project pp
         JOIN project pr ON pr.id = pp.project_id
         WHERE pp.person_id = ?`,
      ).all(resolvedId);
      for (const pp of ppRows) {
        if (pp.status === 'excluded') {
          projectMap.delete(pp.project_id);
        } else if (pp.status === 'manual') {
          projectMap.set(pp.project_id, {
            id: pp.project_id,
            name: pp.project_name,
            organizationId: pp.project_org_id || null,
            source: 'manual',
            role: pp.role || '',
          });
        }
      }
    }
    const projects = [...projectMap.values()];

    // Related people sharing any project or organization/company
    const projectIds = projects.map((p) => p.id);
    const company = employmentCompanyObj || (projects[0]?.organizationId ? resolvePersonCompany(resolvedId, projects[0].organizationId) : null);
    const relatedMap = new Map();

    if (projectIds.length > 0) {
      const svPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, sv.project_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN person p ON p.id = il.person_id
         WHERE sv.project_id IN (SELECT value FROM json_each(?))
           AND sv.retracted = 0
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(JSON.stringify(projectIds), resolvedId);
      const wiPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, wi.project_id
         FROM work_item wi
         JOIN person p ON p.id = wi.person_id
         WHERE wi.project_id IN (SELECT value FROM json_each(?))
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(JSON.stringify(projectIds), resolvedId);
      const manualPeers = hasPersonProjectTable
        ? db.prepare(
            `SELECT DISTINCT p.id, p.display_name, p.priority, pp.project_id
             FROM person_project pp
             JOIN person p ON p.id = pp.person_id
             WHERE pp.project_id IN (SELECT value FROM json_each(?))
               AND pp.status = 'manual'
               AND p.merged_into IS NULL
               AND p.id != ?`,
          ).all(JSON.stringify(projectIds), resolvedId)
        : [];

      for (const peer of [...svPeers, ...wiPeers, ...manualPeers]) {
        if (!relatedMap.has(peer.id)) {
          relatedMap.set(peer.id, {
            id: peer.id,
            displayName: peer.display_name,
            priority: peer.priority,
            relation: 'shared_project',
            sharedProjectIds: [],
          });
        }
        const entry = relatedMap.get(peer.id);
        if (peer.project_id && !entry.sharedProjectIds.includes(peer.project_id)) {
          entry.sharedProjectIds.push(peer.project_id);
        }
      }
    }

    if (company?.name) {
      const targetCompanyName = company.name.toLowerCase();
      const candidatePeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority
         FROM person p
         WHERE p.merged_into IS NULL AND p.id != ?
           AND (
             EXISTS (
               SELECT 1 FROM affiliation a
               JOIN organization o ON o.id = a.organization_id
               WHERE a.person_id = p.id AND lower(trim(o.name)) = ?
             )
             OR EXISTS (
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
      ).all(resolvedId, targetCompanyName, targetCompanyName, targetCompanyName);

      for (const other of candidatePeers) {
        if (relatedMap.has(other.id)) continue;
        const otherCompany = resolvePersonCompany(other.id);
        if (otherCompany?.name && otherCompany.name.toLowerCase() === targetCompanyName) {
          relatedMap.set(other.id, {
            id: other.id,
            displayName: other.display_name,
            priority: other.priority,
            relation: 'same_company',
            sharedProjectIds: [],
          });
        }
      }
    }

    const relatedPeople = [...relatedMap.values()];
    const employmentCompany = employmentCompanyObj?.name || null;
    const hasAffExtended = db.prepare(`PRAGMA table_info(affiliation)`).all().some((col) => col.name === 'department');
    const affiliations = hasAffExtended
      ? db.prepare(
          `SELECT a.id, a.organization_id AS organizationId, o.name AS company, a.title,
                  a.department, a.valid_from AS since, a.valid_to AS until,
                  a.is_primary AS isPrimary, a.source,
                  CASE WHEN a.valid_to IS NULL THEN 1 ELSE 0 END AS current
           FROM affiliation a JOIN organization o ON o.id = a.organization_id
           WHERE a.person_id = ? ORDER BY current DESC, a.is_primary DESC, a.valid_from DESC, o.name`,
        ).all(resolvedId).map((row) => ({ ...row, isPrimary: Boolean(row.isPrimary), current: Boolean(row.current) }))
      : db.prepare(
          `SELECT a.id, a.organization_id AS organizationId, o.name AS company, a.title,
                  a.valid_from AS since, a.valid_to AS until,
                  CASE WHEN a.valid_to IS NULL THEN 1 ELSE 0 END AS current
           FROM affiliation a JOIN organization o ON o.id = a.organization_id
           WHERE a.person_id = ? ORDER BY current DESC, a.valid_from DESC, o.name`,
        ).all(resolvedId);

    // Structured LinkedIn-style relationship card (org chain, intro chain, colleagues & alumni)
    const relationGraph = buildRelationGraphSafe(db, resolvedId, company, hasRelTable, affiliations);

    return {
      person: {
        ...basePerson,
        company: company?.name || null,
        companyId: company?.id || null,
        employmentCompany,
        affiliations,
        relationGraph,
        timeline,
        projects,
        workItems,
        relatedPeople,
        sourceNotices,
      },
      timeline,
      projects,
      workItems,
      relatedPeople,
      relationGraph,
      sourceNotices,
    };
  }

  async function getWorkItemWithEvidence(workItemId) {
    const hasPersonTier = db.prepare(`PRAGMA table_info(person)`).all().some((c) => c.name === 'tier');
    const hasPinTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_item_source_pin'").get(),
    );
    const hasPartTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_item_participant'").get(),
    );
    const tierCols = hasPersonTier
      ? 'p.tier AS person_tier, p.tier_source AS person_tier_source, p.priority AS person_priority,'
      : "'B' AS person_tier, 'system' AS person_tier_source, p.priority AS person_priority,";

    const item = db.prepare(
      `SELECT wi.*, p.display_name AS person_name, ${tierCols}
              pr.name AS project_name, pr.organization_id AS project_org_id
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
              sv.sender_identity_id, sv.project_id AS sv_project_id, pr_sv.name AS sv_project_name,
              c.display_name AS connection_name, c.scope_json AS connection_scope_json,
              c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       LEFT JOIN project pr_sv ON pr_sv.id = sv.project_id
       WHERE e.work_item_id = ?`,
    ).all(workItemId);

    const pinMap = new Map();
    if (hasPinTable && evidenceRows.length > 0) {
      const svIds = [...new Set(evidenceRows.map((r) => r.source_version_id))];
      const pinRows = db.prepare(
        `SELECT wisp.source_version_id, wisp.work_item_id, wisp.pin_mode, wisp.override_person_id,
                wisp.reason, op.display_name AS override_person_name
         FROM work_item_source_pin wisp
         LEFT JOIN person op ON op.id = wisp.override_person_id
         WHERE wisp.source_version_id IN (${svIds.map(() => '?').join(',')})`,
      ).all(...svIds);
      for (const pr of pinRows) pinMap.set(pr.source_version_id, pr);
    }

    const hydratedEvidence = await mapWithConcurrency(
      evidenceRows,
      EVIDENCE_READ_CONCURRENCY,
      async (row) => {
        const sourceLabel = connectionLabel(row);
        const isUnauthorized = isSourceUnauthorized(row);
        const pin = pinMap.get(row.source_version_id) || null;
        const pinMeta = {
          projectId: row.sv_project_id || null,
          projectName: row.sv_project_name || null,
          pinMode: pin?.pin_mode || null,
          pinnedWorkItemId: pin?.work_item_id || null,
          overridePersonId: pin?.override_person_id || null,
          overridePersonName: pin?.override_person_name || null,
        };
        if (isUnauthorized) {
          return {
            id: row.id,
            sourceVersionId: row.source_version_id,
            connectionId: row.connection_id,
            channel: row.channel,
            nativeId: row.native_id,
            version: row.version,
            occurredAt: row.occurred_at,
            sourceName: sourceLabel,
            conversationName: null,
            retracted: Boolean(row.retracted),
            authorized: false,
            availability: 'unauthorized',
            availabilityNotice: `来源「${sourceLabel}」未授权或已被撤权，受限原文已隐藏。`,
            quote: null,
            originalText: null,
            sender: null,
            metadata: {},
            ...pinMeta,
          };
        }

        try {
          const original = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          return {
            id: row.id,
            sourceVersionId: row.source_version_id,
            connectionId: row.connection_id,
            channel: row.channel,
            nativeId: row.native_id,
            version: row.version,
            occurredAt: row.occurred_at,
            sourceName: sourceLabel,
            conversationName: conversationNameFromEvidence({
              channel: row.channel,
              metadata: original.metadata,
              senderName: original.sender?.displayName,
              scope: row.connection_scope_json,
            }),
            retracted: Boolean(row.retracted),
            authorized: true,
            availability: 'available',
            availabilityNotice: null,
            quote: row.quote,
            originalText: original.text,
            sender: original.sender,
            metadata: original.metadata || {},
            ...pinMeta,
          };
        } catch {
          return {
            id: row.id,
            sourceVersionId: row.source_version_id,
            connectionId: row.connection_id,
            channel: row.channel,
            nativeId: row.native_id,
            version: row.version,
            occurredAt: row.occurred_at,
            sourceName: sourceLabel,
            conversationName: null,
            retracted: Boolean(row.retracted),
            authorized: true,
            availability: 'missing',
            availabilityNotice: '原文文件缺失或校验失败，保留已提取引文。',
            quote: row.quote,
            originalText: null,
            sender: null,
            metadata: {},
            ...pinMeta,
          };
        }
      },
    );

    const decisions = db.prepare(
      `SELECT * FROM decision WHERE work_item_id = ? ORDER BY created_at DESC`,
    ).all(workItemId);

    const participants = hasPartTable
      ? db.prepare(
          `SELECT wip.person_id, wip.role, wip.origin,
                  p.display_name, ${hasPersonTier ? 'p.tier, p.tier_source,' : "'B' AS tier, 'system' AS tier_source,"}
                  p.priority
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
        }))
      : [];

    const draftInfo = getWorkItemDraft(workItemId);
    const company = resolvePersonCompany(item.person_id, item.project_org_id);
    const primaryTier = item.person_id ? resolveEffectiveTier({
      tier: item.person_tier,
      tier_source: item.person_tier_source,
      priority: item.person_priority,
    }) : null;
    let effectiveTier = primaryTier;
    for (const part of participants) {
      if (part?.tier) effectiveTier = effectiveTier ? higherTier(effectiveTier, part.tier) : part.tier;
    }
    const {
      person_tier,
      person_tier_source,
      person_priority,
      ...cleanItem
    } = item;

    return {
      ...cleanItem,
      person_tier: primaryTier,
      effectiveTier,
      personLocked: Boolean(item.person_locked),
      projectLocked: Boolean(item.project_locked),
      manualPriority: item.manual_priority || null,
      participants,
      companyName: company?.name || null,
      candidate: JSON.parse(item.candidate_json),
      review: item.review_json ? JSON.parse(item.review_json) : null,
      evidence: hydratedEvidence,
      decisions,
      draft: draftInfo?.draft || null,
      currentSourceVersionsKey: draftInfo?.currentSourceVersionsKey || '',
      priorityScoreHint: effectiveTier ? (TIER_SCORE[effectiveTier] ?? 10) : 5,
    };
  }

  async function loadSourceVersionsForPersonOrIds({ personId = null, sourceVersionIds = [], workItemId = null }) {
    const hasPinTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_item_source_pin'").get(),
    );
    let rows = [];
    if (personId) {
      const resolved = resolvePersonId(personId);
      const map = new Map();
      const ownRows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN identity i ON i.id = sv.sender_identity_id
         WHERE il.person_id = ? AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(resolved);
      for (const r of ownRows) map.set(r.id, r);
      if (hasPinTable) {
        const overrideRows = db.prepare(
          `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
           FROM work_item_source_pin wisp
           JOIN source_version sv ON sv.id = wisp.source_version_id
           LEFT JOIN identity i ON i.id = sv.sender_identity_id
           WHERE wisp.override_person_id = ? AND sv.retracted = 0
           ORDER BY sv.occurred_at ASC`,
        ).all(resolved);
        for (const r of overrideRows) map.set(r.id, r);
        if (workItemId) {
          const pinnedRows = db.prepare(
            `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
             FROM work_item_source_pin wisp
             JOIN source_version sv ON sv.id = wisp.source_version_id
             LEFT JOIN identity i ON i.id = sv.sender_identity_id
             WHERE wisp.work_item_id = ? AND wisp.pin_mode = 'pinned' AND sv.retracted = 0
             ORDER BY sv.occurred_at ASC`,
          ).all(workItemId);
          for (const r of pinnedRows) map.set(r.id, r);
        }
        const pinRows = db.prepare(`SELECT source_version_id, work_item_id, pin_mode FROM work_item_source_pin`).all();
        for (const pr of pinRows) {
          if (pr.pin_mode === 'excluded' || (pr.pin_mode === 'pinned' && pr.work_item_id !== workItemId)) {
            map.delete(pr.source_version_id);
          }
        }
      }
      rows = [...map.values()].sort((a, b) => String(a.occurred_at || '').localeCompare(String(b.occurred_at || '')));
    } else if (sourceVersionIds.length) {
      rows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         LEFT JOIN identity i ON i.id = sv.sender_identity_id
         WHERE sv.id IN (${sourceVersionIds.map(() => '?').join(',')}) AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(...sourceVersionIds);
      if (hasPinTable) {
        const pinRows = db.prepare(
          `SELECT source_version_id, work_item_id, pin_mode FROM work_item_source_pin
           WHERE source_version_id IN (${sourceVersionIds.map(() => '?').join(',')})`,
        ).all(...sourceVersionIds);
        const blocked = new Set(
          pinRows
            .filter((pr) => pr.pin_mode === 'excluded' || (workItemId && pr.pin_mode === 'pinned' && pr.work_item_id !== workItemId))
            .map((pr) => pr.source_version_id),
        );
        if (blocked.size > 0) {
          rows = rows.filter((r) => !blocked.has(r.id));
        }
      }
    }

    return mapWithConcurrency(rows, EVIDENCE_READ_CONCURRENCY, async (row) => {
      const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
      return {
        id: row.id,
        nativeId: row.native_id,
        version: row.version,
        channel: row.channel,
        date: row.occurred_at.slice(0, 10),
        occurredAt: row.occurred_at,
        sender: row.sender_name || row.sender_native_id || '未知发件人',
        senderIdentityId: row.sender_identity_id,
        projectId: row.project_id,
        retracted: Boolean(row.retracted),
        text: raw.text,
        metadata: raw.metadata || {},
      };
    });
  }

  return {
    getPersonTimeline,
    getWorkItemWithEvidence,
    loadSourceVersionsForPersonOrIds,
  };
}
