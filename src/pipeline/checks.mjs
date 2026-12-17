/**
 * Deterministic programmatic verification & risk-gating for BriefDesk.
 * Every published card MUST pass citation existence, version match, quote match, and permission checks.
 */

export function normalizeForQuoteMatch(text) {
  return String(text || '')
    .replace(/[“”"'‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function verifyCitationsAndPermissions(candidate, originals, allowedSourceIds) {
  const allowedSet = new Set(allowedSourceIds || []);
  const byId = new Map(originals.map((src) => [src.id, src]));
  const failures = [];
  let hasUnauthorized = false;
  let hasStaleVersion = false;
  let hasInvalidQuote = false;

  const citations = Array.isArray(candidate?.citations) ? candidate.citations : [];
  if (citations.length === 0) {
    failures.push({ code: 'missing_citations', reason: '候选结论缺少任何原文引用。' });
  }

  for (const citation of citations) {
    if (!allowedSet.has(citation.sourceId)) {
      hasUnauthorized = true;
      failures.push({
        code: 'unauthorized_source',
        sourceId: citation.sourceId,
        reason: `引用了当前用户无权访问的来源 ${citation.sourceId}。`,
      });
      continue;
    }

    const original = byId.get(citation.sourceId);
    if (!original) {
      hasInvalidQuote = true;
      failures.push({
        code: 'source_not_found',
        sourceId: citation.sourceId,
        reason: `引用的来源 ${citation.sourceId} 不存在。`,
      });
      continue;
    }

    if (original.retracted) {
      hasStaleVersion = true;
      failures.push({
        code: 'retracted_source',
        sourceId: citation.sourceId,
        reason: `来源 ${citation.sourceId} 已被撤回，不可作为发布依据。`,
      });
      continue;
    }

    if (citation.version !== original.version) {
      hasStaleVersion = true;
      failures.push({
        code: 'stale_version',
        sourceId: citation.sourceId,
        reason: `引用版本 v${citation.version} 与当前最新版本 v${original.version} 不一致。`,
      });
      continue;
    }

    const exactMatch = original.text.includes(citation.quote);
    const normQuote = !exactMatch ? normalizeForQuoteMatch(citation.quote) : '';
    const normalizedMatch =
      !exactMatch &&
      normQuote.length > 0 &&
      normalizeForQuoteMatch(original.text).includes(normQuote);
    if (!exactMatch && !normalizedMatch) {
      hasInvalidQuote = true;
      failures.push({
        code: 'quote_mismatch',
        sourceId: citation.sourceId,
        reason: `引用片段在 ${citation.sourceId} 原文中无法定位。`,
      });
    }
  }

  return {
    ok: failures.length === 0,
    hasUnauthorized,
    hasStaleVersion,
    hasInvalidQuote,
    failures,
  };
}

/**
 * Risk-gating rule (02-技术方案 §3):
 * Low-risk cards pass after programmatic checks; high-risk cards trigger isolated model review.
 */
export function assessReviewTriggers(candidate, extractions, context) {
  const triggers = new Set(candidate?.riskTriggers || []);

  if (candidate?.hasExternalCommitment) triggers.add('external_commitment');
  if (candidate?.customerDeadline) triggers.add('explicit_deadline');
  if (candidate?.replyStatus && candidate.replyStatus !== context?.knownReplyStatus) {
    triggers.add('unverified_reply_status');
  }
  if ((candidate?.conflictNotes || []).length > 0) triggers.add('cross_source_conflict');
  if ((candidate?.unknowns || []).length > 0) triggers.add('unresolved_unknowns');
  if (context?.identityConfirmed === false) triggers.add('identity_ambiguity');
  if (context?.priorityEscalated) triggers.add('priority_escalation');

  // Detect conflicting customer deadlines across independent extractions
  const extractedDeadlines = new Set(
    (extractions || []).map((e) => e.customerDeadline).filter(Boolean),
  );
  if (extractedDeadlines.size > 1) triggers.add('deadline_conflict');

  return [...triggers];
}
