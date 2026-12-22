import { readEvidenceFile } from '../db/vault.mjs';
import { estimateCostUsd } from '../model/provider.mjs';
import { normalizeForQuoteMatch } from './checks.mjs';
import { validateSchema } from './schemas.mjs';

export const DRAFT_DISCLAIMER =
  '本草稿由 AI 基于已授权原文生成，仅供参考。发送前请人工核对内容并在原渠道自行发送，BriefDesk 不会代为对外发送。';

export const DRAFT_SCHEMA = {
  type: 'object',
  required: ['subject', 'body', 'citations', 'caveats', 'channelHint'],
  properties: {
    subject: { type: ['string', 'null'] },
    body: { type: 'string', minLength: 1 },
    citations: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['sourceId', 'version', 'quote'],
        properties: {
          sourceId: { type: 'string', minLength: 1 },
          version: { type: 'integer', minimum: 1 },
          quote: { type: 'string', minLength: 1 },
        },
      },
    },
    caveats: { type: 'array', items: { type: 'string' } },
    channelHint: { type: ['string', 'null'] },
  },
};

const TONE_LABELS = Object.freeze({
  professional: '专业稳妥',
  concise: '简洁直接',
  friendly: '温和友好',
  formal: '正式书面',
});

function normalizeStringSet(input) {
  if (input === undefined || input === null) return null;
  if (input instanceof Set) return new Set([...input].map((v) => String(v || '').trim()).filter(Boolean));
  if (Array.isArray(input)) return new Set(input.map((v) => String(v || '').trim()).filter(Boolean));
  return null;
}

function collectBlockedTokens(text, outSet) {
  if (!text) return;
  const raw = String(text).trim();
  if (raw.length >= 4) outSet.add(raw);
  for (const segment of raw.split(/[\r\n。！？；;!?]+/)) {
    const clean = segment.trim();
    if (clean.length >= 6) {
      outSet.add(clean);
    }
  }
  // Also collect distinctive uppercase/alphanumeric secret tokens (e.g. SECRET_REVOKED_BODY_TOKEN)
  for (const token of raw.match(/[A-Z0-9_]{8,}/g) || []) {
    outSet.add(token);
  }
}

function containsBlockedFragment(text, blockedFragments) {
  if (!text || blockedFragments.size === 0) return [];
  const str = String(text);
  const hits = [];
  for (const fragment of blockedFragments) {
    if (fragment && str.includes(fragment)) {
      hits.push(fragment);
    }
  }
  return hits;
}

function scrubBlockedText(text, blockedFragments, fallback = '') {
  if (text === null || text === undefined) return text;
  let result = String(text);
  let redacted = false;
  const sorted = [...blockedFragments].sort((a, b) => b.length - a.length);
  for (const fragment of sorted) {
    if (fragment && result.includes(fragment)) {
      result = result.split(fragment).join('');
      redacted = true;
    }
  }
  result = result
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!result || (redacted && result.length < 4)) {
    return fallback;
  }
  return result;
}

function safeParseJson(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function redactExistingDraftForError(existingDraft) {
  if (!existingDraft) return null;
  return {
    id: existingDraft.id,
    workItemId: existingDraft.workItemId,
    sourceVersionsKey: existingDraft.sourceVersionsKey,
    currentSourceVersionsKey: existingDraft.currentSourceVersionsKey,
    sourceVersionsChanged: existingDraft.sourceVersionsChanged,
    content: null,
    redacted: true,
    notice: '当前事项无可用授权原文或权限已变更，草稿正文已按保密边界隐藏。',
    updatedBy: existingDraft.updatedBy,
    updatedAt: existingDraft.updatedAt,
  };
}

function classifySourceAuthorization(row, allowIdSet) {
  const isRevoked =
    !row ||
    row.connection_status === 'revoked' ||
    row.allowed_scope === 'revoked' ||
    Boolean(row.retracted);
  // Request allowedSourceIds MUST NEVER bypass restricted/confidential scopes
  const isRestrictedScope =
    Boolean(row) && (row.allowed_scope === 'restricted' || row.allowed_scope === 'confidential');
  const outOfAllowlist = Boolean(allowIdSet && (!row || !allowIdSet.has(row.source_version_id)));
  const authorized = !isRevoked && !isRestrictedScope && !outOfAllowlist;
  let reason = null;
  if (!authorized) {
    reason = !row
      ? 'source_missing'
      : row.retracted
        ? 'retracted'
        : row.connection_status === 'revoked' || row.allowed_scope === 'revoked'
          ? 'revoked'
          : isRestrictedScope
            ? 'restricted_scope'
            : 'not_in_allowed_source_ids';
  }
  return { authorized, isRevoked, isRestrictedScope, outOfAllowlist, reason };
}

function loadAuthorizationSnapshot({ store, workItemId, allowIdSet }) {
  const evidenceRows = store.db
    .prepare(
      `SELECT e.id AS evidence_id, e.quote,
              sv.id AS source_version_id, sv.connection_id, sv.channel, sv.native_id,
              sv.version, sv.file_path, sv.content_hash, sv.occurred_at,
              sv.allowed_scope, sv.retracted,
              c.display_name AS connection_name, c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       WHERE e.work_item_id = ?
       ORDER BY sv.occurred_at DESC, sv.id ASC`,
    )
    .all(workItemId);

  const authorizedRows = [];
  const authorizedIdSet = new Set();
  const blockedMap = new Map();
  const seenEvidenceSvIds = new Set();

  for (const row of evidenceRows) {
    seenEvidenceSvIds.add(row.source_version_id);
    const check = classifySourceAuthorization(row, allowIdSet);
    if (check.authorized) {
      authorizedRows.push(row);
      authorizedIdSet.add(row.source_version_id);
    } else if (!blockedMap.has(row.source_version_id)) {
      blockedMap.set(row.source_version_id, {
        sourceVersionId: row.source_version_id,
        connectionId: row.connection_id,
        reason: check.reason,
        quote: row.quote || '',
        filePath: row.file_path,
        contentHash: row.content_hash,
      });
    }
  }

  // Also inspect latest judgment_run evidence_versions & allowed_source_ids so revoked/restricted
  // inputs that were used during judgment (even if omitted from final citations) are isolated.
  const latestRun = store.db
    .prepare(
      `SELECT evidence_versions_json, allowed_source_ids_json
       FROM judgment_run
       WHERE work_item_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(workItemId);

  if (latestRun) {
    const runSourceIds = new Set();
    for (const ev of safeParseJson(latestRun.evidence_versions_json, []) || []) {
      if (ev?.id) runSourceIds.add(String(ev.id));
    }
    for (const sid of safeParseJson(latestRun.allowed_source_ids_json, []) || []) {
      if (sid) runSourceIds.add(String(sid));
    }

    const svStmt = store.db.prepare(
      `SELECT sv.id AS source_version_id, sv.connection_id, sv.channel, sv.native_id,
              sv.version, sv.file_path, sv.content_hash, sv.occurred_at,
              sv.allowed_scope, sv.retracted,
              c.display_name AS connection_name, c.status AS connection_status
       FROM source_version sv
       JOIN connection c ON c.id = sv.connection_id
       WHERE sv.id = ?`,
    );

    for (const svId of runSourceIds) {
      if (seenEvidenceSvIds.has(svId) || blockedMap.has(svId)) continue;
      const svRow = svStmt.get(svId);
      const check = classifySourceAuthorization(svRow, allowIdSet);
      if (!check.authorized) {
        blockedMap.set(svId, {
          sourceVersionId: svId,
          connectionId: svRow?.connection_id || null,
          reason: check.reason,
          quote: '',
          filePath: svRow?.file_path || null,
          contentHash: svRow?.content_hash || null,
        });
      }
    }
  }

  const sourceVersionsKey = evidenceRows
    .map((r) => `${r.source_version_id}@v${r.version}`)
    .sort()
    .join(',');

  return {
    evidenceRows,
    authorizedRows,
    authorizedIdSet,
    blockedEvidence: [...blockedMap.values()],
    hasUnauthorizedJudgmentInput: blockedMap.size > 0,
    sourceVersionsKey,
  };
}

function verifyModelCitations(rawCitations, authorizedBySourceId, blockedFragments) {
  const verifiedCitations = [];
  const invalidReasons = [];
  const seenKeys = new Set();
  let droppedUnauthorizedCount = 0;

  for (const cite of Array.isArray(rawCitations) ? rawCitations : []) {
    if (!cite || typeof cite !== 'object') {
      invalidReasons.push('malformed_citation');
      continue;
    }
    const sourceId = typeof cite.sourceId === 'string' ? cite.sourceId.trim() : '';
    const src = authorizedBySourceId.get(sourceId);
    if (!src) {
      droppedUnauthorizedCount += 1;
      continue;
    }

    const version = Number(cite.version);
    if (!Number.isInteger(version) || version !== Number(src.version)) {
      invalidReasons.push(`version_mismatch:${sourceId}:expected_v${src.version}_got_v${cite.version}`);
      continue;
    }

    const quote = typeof cite.quote === 'string' ? cite.quote.trim() : '';
    if (!quote) {
      invalidReasons.push(`empty_quote:${sourceId}`);
      continue;
    }

    const authoritativeText = String(src.originalText || src.text || '');
    const exactMatch = authoritativeText.includes(quote);
    const normQuote = !exactMatch ? normalizeForQuoteMatch(quote) : '';
    const normalizedMatch =
      !exactMatch &&
      normQuote.length > 0 &&
      normalizeForQuoteMatch(authoritativeText).includes(normQuote);
    if (!exactMatch && !normalizedMatch) {
      invalidReasons.push(`quote_not_verbatim:${sourceId}`);
      continue;
    }

    if (containsBlockedFragment(quote, blockedFragments).length > 0) {
      invalidReasons.push(`quote_contains_blocked_fragment:${sourceId}`);
      continue;
    }

    const key = `${src.sourceVersionId}@v${src.version}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    verifiedCitations.push({
      sourceId: src.sourceVersionId,
      version: src.version,
      quote,
      channel: src.channel,
      sourceName: src.sourceName,
    });
  }

  const ok = verifiedCitations.length > 0 && invalidReasons.length === 0;
  if (verifiedCitations.length === 0 && invalidReasons.length === 0) {
    invalidReasons.push('no_verified_authorized_citations');
  }

  return {
    ok,
    verifiedCitations,
    invalidReasons,
    droppedUnauthorizedCount,
  };
}

function buildDeterministicMockDraft({ evidencePayload, contextPayload, tone, safeGroundedOnly = false }) {
  const primary = evidencePayload[0];
  const personName = contextPayload.person || primary?.sender || '对方';
  const projectName = contextPayload.project || '';
  const channelHint = primary?.channel || 'email';
  const baseSubject = primary?.subject
    ? (primary.subject.startsWith('Re:') ? primary.subject : `Re: ${primary.subject}`)
    : projectName
      ? `关于 ${projectName} 的跟进回复`
      : `关于「${contextPayload.title}」的跟进回复`;

  const greeting =
    tone === 'concise'
      ? `${personName}，`
      : tone === 'friendly'
        ? `您好 ${personName}，`
        : tone === 'formal'
          ? `尊敬的 ${personName}：`
          : `您好 ${personName}：`;

  const closing =
    tone === 'concise'
      ? '请查收，如有补充请随时告知。'
      : tone === 'friendly'
        ? '感谢沟通，如有任何想法欢迎随时回复我。'
        : tone === 'formal'
          ? '以上供参考，敬请审阅并指正。'
          : '以上供参考，如有进一步需要确认的细节请随时告知。';

  const bodyLines = [greeting, ''];
  const caveatsInternal = [];

  if (safeGroundedOnly) {
    bodyLines.push('您此前同步的相关沟通内容已收到，我们正在基于已授权原文核对细节，确认后第一时间向您反馈。');
    if (contextPayload.instruction) {
      bodyLines.push(`补充说明：${contextPayload.instruction}`);
    }
  } else {
    if (projectName) {
      bodyLines.push(`关于 ${projectName} 的最新沟通内容已收到。`);
    } else {
      bodyLines.push(`关于「${contextPayload.title}」的沟通内容已收到。`);
    }

    if (contextPayload.instruction) {
      bodyLines.push(`补充说明：${contextPayload.instruction}`);
    } else {
      bodyLines.push('我们已收到您的消息，正在确认相关细节，核对完成后会第一时间向您反馈具体进展与安排。');
    }

    const internalNote = contextPayload.nextStep || contextPayload.recommendation || '';
    if (internalNote) {
      caveatsInternal.push(`建议处理方向（仅供您内部参考，未写入正文）：${internalNote}`);
    }
    if (contextPayload.strategy && tone !== 'concise') {
      caveatsInternal.push(`内部策略备注：${contextPayload.strategy}`);
    }
  }

  const caveats = [...caveatsInternal];
  if (contextPayload.status === 'pending_verification' || contextPayload.status === 'stale') {
    caveats.push('当前事项仍处于待核实或需重算状态，请先核对缺失信息后再对外作出明确承诺。');
    bodyLines.push('部分细节我们正在内部核实，确认后会第一时间同步明确安排。');
  }
  if (!safeGroundedOnly && Array.isArray(contextPayload.unknowns) && contextPayload.unknowns.length > 0) {
    caveats.push(`存在待确认项：${contextPayload.unknowns.join('；')}。`);
  }
  if (!safeGroundedOnly && Array.isArray(contextPayload.conflictNotes) && contextPayload.conflictNotes.length > 0) {
    caveats.push(`跨来源信息存在差异，发送前请核对：${contextPayload.conflictNotes.join('；')}。`);
  }

  bodyLines.push('', closing);

  const citations = evidencePayload.slice(0, 3).map((ev) => {
    const baseText = String(ev.text || '');
    const verbatimQuote = ev.quote && baseText.includes(ev.quote)
      ? ev.quote
      : baseText.slice(0, 120).trim();
    return {
      sourceId: ev.sourceId,
      version: ev.version,
      quote: verbatimQuote,
    };
  });

  return {
    subject: channelHint === 'email' ? baseSubject : null,
    body: bodyLines.join('\n'),
    citations,
    caveats,
    channelHint,
  };
}

function formatDraftContent({ subject, body, channelHint }) {
  const cleanBody = String(body || '').trim();
  if (subject && (channelHint === 'email' || !channelHint)) {
    return `主题：${String(subject).trim()}\n\n${cleanBody}`;
  }
  return cleanBody;
}

/**
 * Generate a grounded AI reply draft for a work item while enforcing strict
 * confidentiality boundaries and preserving existing user edits unless persist=true.
 */
export async function generateReplyDraft({
  store,
  workItemId,
  provider = null,
  tone = 'professional',
  instruction = '',
  allowedSourceIds = null,
  persist = false,
  updatedBy = 'ai-draft',
  nowMs = Date.now(),
} = {}) {
  if (!store) throw new Error('store is required');
  if (!workItemId) {
    return { ok: false, statusCode: 400, error: 'work_item_id_required', existingDraft: null, generatedDraft: null, saved: false };
  }

  const item = await store.getWorkItemWithEvidence(workItemId);
  if (!item) {
    return { ok: false, statusCode: 404, error: 'work_item_not_found', existingDraft: null, generatedDraft: null, saved: false };
  }

  const existingDraftInfo = store.getWorkItemDraft(workItemId);
  const existingDraft = existingDraftInfo?.draft || null;
  const currentSourceVersionsKey = existingDraftInfo?.currentSourceVersionsKey || item.currentSourceVersionsKey || '';

  const allowIdSet = normalizeStringSet(allowedSourceIds);

  // Inspect authoritative DB metadata for every linked evidence row AND latest judgment_run
  // inputs so revoked, retracted, restricted/confidential, or out-of-allowlist sources are
  // strictly isolated. Request allowedSourceIds MUST NEVER bypass restricted/confidential/revoked.
  const initialSnap = loadAuthorizationSnapshot({ store, workItemId, allowIdSet });
  const hydratedById = new Map((item.evidence || []).map((ev) => [ev.id, ev]));
  const authorizedEvidence = [];
  const blockedEvidence = initialSnap.blockedEvidence;
  const blockedFragments = new Set();

  for (const blocked of blockedEvidence) {
    collectBlockedTokens(blocked.quote, blockedFragments);
    if (blocked.filePath) {
      try {
        const vaultData = await readEvidenceFile(store.vaultDir, blocked.filePath, blocked.contentHash);
        collectBlockedTokens(vaultData?.text, blockedFragments);
        collectBlockedTokens(vaultData?.metadata?.subject, blockedFragments);
      } catch {
        // ignore missing vault files for blocked sources
      }
    }
  }

  for (const row of initialSnap.authorizedRows) {
    const hydrated = hydratedById.get(row.evidence_id) || null;
    if (hydrated && hydrated.authorized === false) continue;
    const text = hydrated?.originalText || hydrated?.quote || row.quote || '';
    if (!text.trim()) continue;

    authorizedEvidence.push({
      id: row.evidence_id,
      sourceVersionId: row.source_version_id,
      connectionId: row.connection_id,
      channel: row.channel,
      nativeId: row.native_id,
      version: Number(row.version) || 1,
      occurredAt: row.occurred_at,
      sourceName: row.connection_name || row.connection_id,
      quote: hydrated?.quote || row.quote || text.slice(0, 120),
      originalText: hydrated?.originalText || null,
      text,
      sender: hydrated?.sender || null,
      metadata: hydrated?.metadata || {},
    });
  }

  if (authorizedEvidence.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      error: 'no_authorized_evidence',
      message: '当前事项没有已授权且未撤回的原文依据，已拒绝生成回复草稿以保护保密边界。',
      workItemId,
      existingDraft: redactExistingDraftForError(existingDraft),
      generatedDraft: null,
      saved: false,
      blockedEvidenceCount: blockedEvidence.length,
    };
  }

  const normalizedTone = String(tone || 'professional').trim().toLowerCase() || 'professional';
  const toneLabel = TONE_LABELS[normalizedTone] || normalizedTone;
  const cleanInstruction = String(instruction || '').trim();

  // When ANY judgment input (attached evidence or latest judgment_run input) is unauthorized/revoked/restricted,
  // omit derived summary/title/recommendation/strategy/nextStep/person/project text that cannot be proved
  // authorized before sending context to the model.
  const hasUnauthorizedJudgmentInput = initialSnap.hasUnauthorizedJudgmentInput;
  const candidate = item.candidate || {};
  const evidencePayload = authorizedEvidence.map((ev) => ({
    id: ev.sourceVersionId,
    sourceId: ev.sourceVersionId,
    version: ev.version,
    channel: ev.channel,
    sourceName: ev.sourceName,
    date: ev.occurredAt,
    sender: ev.sender?.displayName || ev.sender?.nativeId || '',
    subject: ev.metadata?.subject || null,
    quote: ev.quote,
    text: ev.text,
  }));

  const authorizedPersonName =
    authorizedEvidence.find((ev) => ev.sender?.displayName)?.sender?.displayName ||
    authorizedEvidence.find((ev) => ev.sender?.nativeId)?.sender?.nativeId ||
    '';

  const contextPayload = hasUnauthorizedJudgmentInput
    ? {
        workItemId,
        title: '跟进事项',
        summary: '',
        person: authorizedPersonName,
        project: '',
        status: item.status,
        recommendation: '',
        strategy: '',
        nextStep: '',
        unknowns: [],
        conflictNotes: [],
        tone: normalizedTone,
        toneLabel,
        instruction: cleanInstruction,
        allowedSourceIds: authorizedEvidence.map((ev) => ev.sourceVersionId),
        derivedContextOmitted: true,
        draftGuidance: [
          '你是 BriefDesk 回复草稿助手，仅基于提供的已授权原文起草回复草稿。',
          '绝不编造原文未确认的价格、交付日期或对外承诺；存在 unknowns 时保持审慎措辞。',
          '每条引用 citations 必须来自已授权 evidence 的 sourceId 和 version，且 quote 必须逐字取自原文。',
        ],
      }
    : {
        workItemId,
        title: scrubBlockedText(item.title, blockedFragments, '跟进事项'),
        summary: scrubBlockedText(item.summary, blockedFragments, ''),
        person: item.person_name || candidate.person || '',
        project: item.project_name || candidate.project || '',
        status: item.status,
        recommendation: scrubBlockedText(candidate.recommendation || '', blockedFragments, ''),
        strategy: scrubBlockedText(candidate.strategy || '', blockedFragments, ''),
        nextStep: scrubBlockedText(candidate.nextStep || '', blockedFragments, ''),
        unknowns: (Array.isArray(candidate.unknowns) ? candidate.unknowns : [])
          .map((u) => scrubBlockedText(u, blockedFragments, ''))
          .filter(Boolean),
        conflictNotes: (Array.isArray(candidate.conflictNotes) ? candidate.conflictNotes : [])
          .map((c) => scrubBlockedText(c, blockedFragments, ''))
          .filter(Boolean),
        tone: normalizedTone,
        toneLabel,
        instruction: cleanInstruction,
        allowedSourceIds: authorizedEvidence.map((ev) => ev.sourceVersionId),
        derivedContextOmitted: false,
        draftGuidance: [
          '你是 BriefDesk 回复草稿助手，仅基于提供的已授权原文起草回复草稿。',
          '绝不编造原文未确认的价格、交付日期或对外承诺；存在 unknowns 时保持审慎措辞。',
          '每条引用 citations 必须来自已授权 evidence 的 sourceId 和 version，且 quote 必须逐字取自原文。',
        ],
      };

  const authorizedBySourceId = new Map(authorizedEvidence.map((ev) => [ev.sourceVersionId, ev]));
  const sentSourceIds = authorizedEvidence.map((ev) => ev.sourceVersionId);

  // TOCTOU Check #1: Re-verify source authorization snapshot immediately BEFORE model call
  const preCallSnap = loadAuthorizationSnapshot({ store, workItemId, allowIdSet });
  const lostBeforeCall = sentSourceIds.some((id) => !preCallSnap.authorizedIdSet.has(id));
  if (lostBeforeCall || preCallSnap.authorizedIdSet.size === 0) {
    const latestExisting = store.getWorkItemDraft(workItemId)?.draft || existingDraft;
    return {
      ok: false,
      statusCode: 403,
      error: preCallSnap.authorizedIdSet.size === 0 ? 'no_authorized_evidence' : 'source_authorization_changed',
      message: '草稿生成前检测到来源权限变更或撤权，已中止模型调用以保护保密边界。',
      workItemId,
      existingDraft: redactExistingDraftForError(latestExisting),
      generatedDraft: null,
      saved: false,
      blockedEvidenceCount: preCallSnap.blockedEvidence.length,
    };
  }

  let draftOutput = null;
  let verifiedCitations = null;
  let usage = { inputTokens: 0, outputTokens: 0 };
  let latencyMs = 0;
  let modelName = provider?.model || 'mock-draft';
  let providerName = provider?.name || 'mock';
  let usedFallback = false;
  let citationVerificationFailed = false;

  const started = performance.now();
  if (!provider || provider.name === 'mock') {
    draftOutput = buildDeterministicMockDraft({ evidencePayload, contextPayload, tone: normalizedTone });
    verifiedCitations = verifyModelCitations(draftOutput.citations, authorizedBySourceId, blockedFragments).verifiedCitations;
    latencyMs = Math.max(1, Math.round(performance.now() - started));
    usage = {
      inputTokens: Math.max(100, Math.round(JSON.stringify({ evidencePayload, contextPayload }).length / 3)),
      outputTokens: Math.max(60, Math.round(JSON.stringify(draftOutput).length / 3)),
    };
  } else {
    let retryError = null;
    let lastError = null;
    let failedDueToCitations = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const res = await provider.generate({
          stage: 'draft',
          schema: DRAFT_SCHEMA,
          evidence: evidencePayload,
          context: contextPayload,
          retryError,
        });
        latencyMs += Number(res?.latencyMs) || 0;
        usage.inputTokens += Number(res?.usage?.inputTokens) || 0;
        usage.outputTokens += Number(res?.usage?.outputTokens) || 0;
        modelName = res?.model || modelName;

        const parsed = JSON.parse(res.jsonText);
        const errors = validateSchema(parsed, DRAFT_SCHEMA);
        if (errors.length > 0) {
          retryError = errors.join('\n');
          lastError = retryError;
          continue;
        }

        // Verify model citations VERBATIM against actual authorized source text & version.
        const citeCheck = verifyModelCitations(parsed.citations, authorizedBySourceId, blockedFragments);
        if (!citeCheck.ok) {
          failedDueToCitations = true;
          retryError = `Citation verification failed (quote must appear verbatim in exact authorized source version): ${citeCheck.invalidReasons.join(', ')}`;
          lastError = retryError;
          continue;
        }

        draftOutput = parsed;
        verifiedCitations = citeCheck.verifiedCitations;
        failedDueToCitations = false;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Unknown stage:\s*draft/i.test(msg)) {
          draftOutput = buildDeterministicMockDraft({ evidencePayload, contextPayload, tone: normalizedTone });
          verifiedCitations = verifyModelCitations(draftOutput.citations, authorizedBySourceId, blockedFragments).verifiedCitations;
          usedFallback = true;
          latencyMs = Math.max(1, Math.round(performance.now() - started));
          break;
        }
        lastError = msg;
        if (attempt === 2) break;
        retryError = msg;
      }
    }

    if (!draftOutput && failedDueToCitations) {
      // NEVER auto-backfill citations onto unverified model output or keep fabricated quotes:
      // discard unverified model output and fall back safely to grounded template with no unverified claims.
      draftOutput = buildDeterministicMockDraft({
        evidencePayload,
        contextPayload,
        tone: normalizedTone,
        safeGroundedOnly: true,
      });
      verifiedCitations = verifyModelCitations(draftOutput.citations, authorizedBySourceId, blockedFragments).verifiedCitations;
      usedFallback = true;
      citationVerificationFailed = true;
    } else if (!draftOutput) {
      return {
        ok: false,
        statusCode: 502,
        error: 'draft_generation_failed',
        message: lastError || '模型未能生成符合格式的回复草稿，已保留原有草稿内容。',
        workItemId,
        existingDraft: existingDraft?.redacted ? redactExistingDraftForError(existingDraft) : existingDraft,
        generatedDraft: null,
        saved: false,
      };
    }
  }

  // TOCTOU Check #2: Re-verify source authorization snapshot AFTER model call and BEFORE returning or persisting!
  const postCallSnap = loadAuthorizationSnapshot({ store, workItemId, allowIdSet });
  const lostAfterCall = sentSourceIds.some((id) => !postCallSnap.authorizedIdSet.has(id));
  if (lostAfterCall || postCallSnap.authorizedIdSet.size === 0) {
    const latestExisting = store.getWorkItemDraft(workItemId)?.draft || existingDraft;
    return {
      ok: false,
      statusCode: 403,
      error: postCallSnap.authorizedIdSet.size === 0 ? 'no_authorized_evidence' : 'source_authorization_changed',
      message: '草稿生成期间来源权限发生变更或已被撤权，已拦截本次结果以保护保密边界。',
      workItemId,
      existingDraft: redactExistingDraftForError(latestExisting),
      generatedDraft: null,
      saved: false,
      blockedEvidenceCount: postCallSnap.blockedEvidence.length,
    };
  }

  // Post-generation confidentiality verification: ensure zero blocked fragments leak into output
  const leakedInSubject = containsBlockedFragment(draftOutput.subject, blockedFragments);
  const leakedInBody = containsBlockedFragment(draftOutput.body, blockedFragments);
  const leakedFragmentsRedacted = leakedInSubject.length > 0 || leakedInBody.length > 0;

  const safeSubject = draftOutput.subject
    ? scrubBlockedText(draftOutput.subject, blockedFragments, null)
    : null;
  const safeBody = scrubBlockedText(
    draftOutput.body,
    blockedFragments,
    '已收到相关信息，我们正在核对授权内容后进一步回复您。',
  );
  const safeChannelHint = draftOutput.channelHint || authorizedEvidence[0]?.channel || 'email';

  const groundedCitations = Array.isArray(verifiedCitations) ? verifiedCitations : [];
  const citationIds = groundedCitations.map((c) => c.sourceId);
  const caveats = (Array.isArray(draftOutput.caveats) ? draftOutput.caveats : [])
    .map((c) => scrubBlockedText(c, blockedFragments, ''))
    .filter(Boolean);

  if (blockedEvidence.length > 0) {
    caveats.push(`已自动隔离 ${blockedEvidence.length} 条未授权/已撤回来源，未纳入草稿生成。`);
  }
  if (leakedFragmentsRedacted) {
    caveats.push('检测到受限片段并已自动过滤，请人工核对草稿内容。');
  }
  if (citationVerificationFailed) {
    caveats.push('模型引文未通过逐字与版本校验，已丢弃未验证模型输出并回退至仅含已授权原文的安全模板。');
  }

  const content = formatDraftContent({
    subject: safeSubject,
    body: safeBody,
    channelHint: safeChannelHint,
  });

  const generatedDraft = {
    subject: safeSubject,
    body: safeBody,
    content,
    tone: normalizedTone,
    toneLabel,
    channelHint: safeChannelHint,
    citations: groundedCitations,
    citationIds,
    caveats,
    disclaimer: DRAFT_DISCLAIMER,
    sourceVersionsKey: postCallSnap.sourceVersionsKey || currentSourceVersionsKey,
    blockedEvidenceCount: blockedEvidence.length,
    leakedFragmentsRedacted,
    citationVerificationFailed,
    model: {
      provider: providerName,
      model: modelName,
      usedFallback,
    },
    usage,
    estimatedCostUsd: estimateCostUsd(modelName, usage),
    latencyMs,
    generatedAt: new Date(nowMs).toISOString(),
  };

  let saved = false;
  let savedDraftRecord = null;
  if (persist === true) {
    try {
      const savedRes = store.saveWorkItemDraft({
        workItemId,
        content: generatedDraft.content,
        sourceVersionsKey: generatedDraft.sourceVersionsKey,
        updatedBy: String(updatedBy || 'ai-draft'),
        usedSourceIds: sentSourceIds,
        origin: 'ai',
        nowMs,
      });
      saved = true;
      savedDraftRecord = savedRes.draft;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'source_authorization_revoked') {
        const latestExisting = store.getWorkItemDraft(workItemId)?.draft || existingDraft;
        return {
          ok: false,
          statusCode: 403,
          error: 'no_authorized_evidence',
          message: '保存草稿前来源权限已被撤权或受限，已中止保存。',
          workItemId,
          existingDraft: redactExistingDraftForError(latestExisting),
          generatedDraft: null,
          saved: false,
          blockedEvidenceCount: blockedEvidence.length + 1,
        };
      }
      throw err;
    }
  }

  return {
    ok: true,
    statusCode: 200,
    workItemId,
    existingDraft,
    generatedDraft,
    saved,
    preservedExistingDraft: Boolean(existingDraft && !saved),
    ...(savedDraftRecord ? { draft: savedDraftRecord } : {}),
  };
}
