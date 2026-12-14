import {
  hydrateBriefRow,
  resolveActivePersonCompanies,
  resolvePersonCompany as resolvePersonCompanyInDb,
} from '../brief-query.mjs';
import { readEvidenceFile } from '../vault.mjs';
import {
  EVIDENCE_READ_CONCURRENCY,
  mapWithConcurrency,
  timelineSenderNames,
} from './shared.mjs';

export function createTimelineModule({ db, vaultDir, identity, drafts }) {
  const { getPerson, resolvePersonId } = identity;
  const { getWorkItemDraft } = drafts;

  function resolvePersonCompany(personId, projectOrgId = null) {
    return resolvePersonCompanyInDb(db, personId, projectOrgId);
  }

  async function getPersonTimeline(personId) {
    const basePerson = getPerson(personId);
    if (!basePerson) return null;
    const resolvedId = basePerson.id;
    const identIds = basePerson.identities.map((i) => i.id);

    const sourceRows = identIds.length
      ? db.prepare(
          `SELECT sv.*, c.display_name AS connection_name, c.status AS connection_status,
                  pr.name AS project_name, pr.organization_id AS project_org_id,
                  smc.has_unparsed_attachments, smc.attachments_json
           FROM source_version sv
           JOIN connection c ON c.id = sv.connection_id
           LEFT JOIN project pr ON pr.id = sv.project_id
           LEFT JOIN source_mail_clue smc ON smc.source_version_id = sv.id
           WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')})
             AND sv.retracted = 0`,
        ).all(...identIds)
      : [];

    const workItemLinksBySv = new Map();
    if (identIds.length > 0) {
      const evLinks = db.prepare(
        `SELECT DISTINCT e.source_version_id, wi.id, wi.title, wi.status, wi.updated_at
         FROM evidence e
         JOIN work_item wi ON wi.id = e.work_item_id
         JOIN source_version sv ON sv.id = e.source_version_id
         WHERE sv.sender_identity_id IN (${identIds.map(() => '?').join(',')})
           AND sv.retracted = 0`,
      ).all(...identIds);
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
        const isUnauthorized =
          row.connection_status === 'revoked' || row.allowed_scope === 'revoked';
        if (isUnauthorized) return { status: 'unauthorized' };
        try {
          const raw = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          return { status: 'available', raw };
        } catch {
          return { status: 'missing' };
        }
      },
    );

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

      if (isUnauthorized) {
        availabilityNotice = `来源「${row.connection_name || row.connection_id}」未授权或已被撤权，原文已隐藏。`;
        const noticeKey = `unauth:${row.connection_id}`;
        if (!seenNotices.has(noticeKey)) {
          seenNotices.add(noticeKey);
          sourceNotices.push({
            type: 'unauthorized',
            connectionId: row.connection_id,
            sourceName: row.connection_name || row.connection_id,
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
            sourceName: row.connection_name || row.connection_id,
            message: availabilityNotice,
          });
        }
      } else {
        const raw = read.raw;
        const cleanText = String(raw?.text || '').replace(/\s+/g, ' ').trim();
        summary = cleanText.length > 160 ? `${cleanText.slice(0, 160)}...` : cleanText;
        subject = raw?.metadata?.subject || null;
        externalUrl = raw?.metadata?.externalUrl || raw?.metadata?.url || null;
        senderDisplayName = raw?.sender?.displayName;
        if (raw?.metadata?.linkExpired) {
          availabilityNotice = '外部原文链接已失效，仅保留本地归档原文。';
        }
      }

      const hasUnparsedAttachments = Boolean(row.has_unparsed_attachments);
      const entry = {
        id: row.id,
        sourceVersionId: row.id,
        channel: row.channel,
        nativeId: row.native_id,
        version: row.version,
        occurredAt: row.occurred_at,
        createdAt: row.created_at,
        sourceName: row.connection_name || row.connection_id,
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
        relatedWorkItems: workItemLinksBySv.get(row.id) || [],
      };
      if (availability === 'available') {
        timelineSenderNames.set(entry, senderDisplayName);
      }
      timeline.push(entry);
    }

    // Strict reverse-chronological order with deterministic tie-breaker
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

    // Surface connection coverage gaps (partial / gap cursors or revoked connections)
    const connIds = [...new Set(sourceRows.map((r) => r.connection_id))];
    if (connIds.length > 0) {
      const gapCursors = db.prepare(
        `SELECT sc.connection_id, sc.scope_key, sc.coverage_status, c.display_name
         FROM sync_cursor sc
         JOIN connection c ON c.id = sc.connection_id
         WHERE sc.connection_id IN (${connIds.map(() => '?').join(',')})
           AND sc.coverage_status IN ('partial', 'gap')`,
      ).all(...connIds);
      for (const gc of gapCursors) {
        const key = `gap:${gc.connection_id}:${gc.scope_key}`;
        if (!seenNotices.has(key)) {
          seenNotices.add(key);
          sourceNotices.push({
            type: 'coverage_gap',
            connectionId: gc.connection_id,
            scopeKey: gc.scope_key,
            coverageStatus: gc.coverage_status,
            sourceName: gc.display_name || gc.connection_id,
            message: `来源「${gc.display_name || gc.connection_id}」(${gc.scope_key}) 覆盖状态为 ${gc.coverage_status}，可能存在缺失记录。`,
          });
        }
      }
    }

    const workItemRows = db.prepare(
      `SELECT wi.*, pr.name AS project_name, pr.organization_id AS project_org_id
       FROM work_item wi
       LEFT JOIN project pr ON pr.id = wi.project_id
       WHERE wi.person_id = ?
       ORDER BY wi.updated_at DESC, wi.id ASC`,
    ).all(resolvedId);
    const workItems = workItemRows.map((row) => hydrateBriefRow(db, row));

    const projectMap = new Map();
    for (const row of sourceRows) {
      if (row.project_id && row.project_name) {
        projectMap.set(row.project_id, {
          id: row.project_id,
          name: row.project_name,
          organizationId: row.project_org_id || null,
        });
      }
    }
    for (const wi of workItems) {
      if (wi.project_id && wi.project_name) {
        projectMap.set(wi.project_id, {
          id: wi.project_id,
          name: wi.project_name,
          organizationId: wi.project_org_id || null,
        });
      }
    }
    const projects = [...projectMap.values()];

    // Related people sharing any project or organization/company
    const projectIds = projects.map((p) => p.id);
    const company = resolvePersonCompany(resolvedId, projects[0]?.organizationId || null);
    const relatedMap = new Map();

    if (projectIds.length > 0) {
      const svPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, sv.project_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN person p ON p.id = il.person_id
         WHERE sv.project_id IN (${projectIds.map(() => '?').join(',')})
           AND sv.retracted = 0
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(...projectIds, resolvedId);
      const wiPeers = db.prepare(
        `SELECT DISTINCT p.id, p.display_name, p.priority, wi.project_id
         FROM work_item wi
         JOIN person p ON p.id = wi.person_id
         WHERE wi.project_id IN (${projectIds.map(() => '?').join(',')})
           AND p.merged_into IS NULL
           AND p.id != ?`,
      ).all(...projectIds, resolvedId);

      for (const peer of [...svPeers, ...wiPeers]) {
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
      const otherPeople = db.prepare(
        `SELECT id, display_name, priority FROM person WHERE merged_into IS NULL AND id != ?`,
      ).all(resolvedId);
      const otherCompanies = resolveActivePersonCompanies(db);
      const targetCompanyName = company.name.toLowerCase();
      for (const other of otherPeople) {
        if (relatedMap.has(other.id)) continue;
        const otherCompany = otherCompanies.get(other.id);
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

    return {
      person: {
        ...basePerson,
        company: company?.name || null,
        companyId: company?.id || null,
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
      sourceNotices,
    };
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

    const hydratedEvidence = await mapWithConcurrency(
      evidenceRows,
      EVIDENCE_READ_CONCURRENCY,
      async (row) => {
        const isUnauthorized =
          row.connection_status === 'revoked' ||
          row.allowed_scope === 'revoked' ||
          row.allowed_scope === 'restricted' ||
          row.allowed_scope === 'confidential';
        if (isUnauthorized) {
          return {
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
            availabilityNotice: `来源「${row.connection_name || row.connection_id}」未授权或已被撤权，受限原文已隐藏。`,
            quote: null,
            originalText: null,
            sender: null,
            metadata: {},
          };
        }

        try {
          const original = await readEvidenceFile(vaultDir, row.file_path, row.content_hash);
          return {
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
            availabilityNotice: null,
            quote: row.quote,
            originalText: original.text,
            sender: original.sender,
            metadata: original.metadata || {},
          };
        } catch {
          return {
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
            availabilityNotice: '原文文件缺失或校验失败，保留已提取引文。',
            quote: row.quote,
            originalText: null,
            sender: null,
            metadata: {},
          };
        }
      },
    );

    const decisions = db.prepare(
      `SELECT * FROM decision WHERE work_item_id = ? ORDER BY created_at DESC`,
    ).all(workItemId);

    const draftInfo = getWorkItemDraft(workItemId);
    const company = resolvePersonCompany(item.person_id, item.project_org_id);

    return {
      ...item,
      companyName: company?.name || null,
      candidate: JSON.parse(item.candidate_json),
      review: item.review_json ? JSON.parse(item.review_json) : null,
      evidence: hydratedEvidence,
      decisions,
      draft: draftInfo?.draft || null,
      currentSourceVersionsKey: draftInfo?.currentSourceVersionsKey || '',
    };
  }

  async function loadSourceVersionsForPersonOrIds({ personId = null, sourceVersionIds = [] }) {
    let rows = [];
    if (personId) {
      const resolved = resolvePersonId(personId);
      rows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         JOIN identity_link il ON il.identity_id = sv.sender_identity_id AND il.status IN ('auto', 'confirmed')
         JOIN identity i ON i.id = sv.sender_identity_id
         WHERE il.person_id = ? AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(resolved);
    } else if (sourceVersionIds.length) {
      rows = db.prepare(
        `SELECT sv.*, i.display_name AS sender_name, i.native_id AS sender_native_id
         FROM source_version sv
         LEFT JOIN identity i ON i.id = sv.sender_identity_id
         WHERE sv.id IN (${sourceVersionIds.map(() => '?').join(',')}) AND sv.retracted = 0
         ORDER BY sv.occurred_at ASC`,
      ).all(...sourceVersionIds);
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
