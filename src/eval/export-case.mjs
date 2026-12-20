import { randomUUID } from 'node:crypto';

const EMAIL_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const PHONE_RE = /(?:\+?\d{1,3}[\s-]?)?(?:1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}|\d{3}[\s-]\d{3}[\s-]\d{4})\b/g;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createRedactor({ personName, companyName, projectName }) {
  const emailMap = new Map();
  const phoneMap = new Map();
  let emailSeq = 0;
  let phoneSeq = 0;

  const fixedReplacements = [];
  if (personName && personName.trim().length >= 2) {
    fixedReplacements.push([new RegExp(escapeRegExp(personName.trim()), 'gi'), 'Contact A']);
  }
  if (companyName && companyName.trim().length >= 2) {
    fixedReplacements.push([new RegExp(escapeRegExp(companyName.trim()), 'gi'), 'Company A']);
  }
  if (projectName && projectName.trim().length >= 3) {
    fixedReplacements.push([new RegExp(escapeRegExp(projectName.trim()), 'gi'), 'Project Sample']);
  }

  return function redactText(raw) {
    if (typeof raw !== 'string' || !raw) return raw;
    let out = raw;
    out = out.replace(EMAIL_RE, (match) => {
      const key = match.toLowerCase();
      if (!emailMap.has(key)) {
        emailSeq += 1;
        emailMap.set(key, `contact_${emailSeq}@example.test`);
      }
      return emailMap.get(key);
    });
    out = out.replace(PHONE_RE, (match) => {
      const norm = match.replace(/\s+/g, '');
      if (!phoneMap.has(norm)) {
        phoneSeq += 1;
        phoneMap.set(norm, `+86-138-0000-${String(phoneSeq).padStart(4, '0')}`);
      }
      return phoneMap.get(norm);
    });
    for (const [pattern, replacement] of fixedReplacements) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };
}

/**
 * Convert a real BriefDesk work item + authorized evidence into a PII-redacted,
 * standalone benchmark case JSON compatible with `eval/run.mjs --extra-dir`.
 * Strictly excludes revoked/unauthorized/retracted original texts.
 */
export function buildRedactedEvalCase(
  workItemDetail,
  {
    expectedFinalStatus = null,
    forbidTextPatterns = [],
    note = '',
    nowMs = Date.now(),
  } = {},
) {
  if (!workItemDetail || typeof workItemDetail !== 'object') {
    throw new Error('work_item_required');
  }

  const candidate = workItemDetail.candidate || {};
  const redact = createRedactor({
    personName: workItemDetail.person_name || candidate.person || '',
    companyName: workItemDetail.companyName || workItemDetail.company_name || '',
    projectName: workItemDetail.project_name || candidate.project || '',
  });

  const allEvidence = Array.isArray(workItemDetail.evidence) ? workItemDetail.evidence : [];
  const sourceMap = new Map();
  let srcSeq = 0;

  for (const ev of allEvidence) {
    if (!ev || ev.authorized !== true || ev.availability !== 'available' || !ev.originalText) {
      continue;
    }
    const origId = ev.sourceVersionId || ev.id || `src_${srcSeq + 1}`;
    if (!sourceMap.has(origId)) {
      srcSeq += 1;
      const syntheticId = `feedback-src-${srcSeq}`;
      const redactedText = redact(String(ev.originalText));
      const redactedQuote = ev.quote ? redact(String(ev.quote)) : '';
      const validQuote = redactedQuote && redactedText.includes(redactedQuote)
        ? redactedQuote
        : redactedText.slice(0, 60);

      sourceMap.set(origId, {
        syntheticId,
        source: {
          id: syntheticId,
          version: Number(ev.version) || 1,
          channel: ev.channel || 'email',
          date: ev.occurredAt ? String(ev.occurredAt).slice(0, 10) : new Date(nowMs).toISOString().slice(0, 10),
          sender: redact(ev.sender?.displayName || 'Contact A'),
          text: redactedText,
        },
        quotes: validQuote ? [validQuote] : [],
      });
    } else if (ev.quote) {
      const entry = sourceMap.get(origId);
      const rq = redact(String(ev.quote));
      if (rq && entry.source.text.includes(rq) && !entry.quotes.includes(rq)) {
        entry.quotes.push(rq);
      }
    }
  }

  const sources = [...sourceMap.values()].map((entry) => entry.source);
  const allowedSourceIds = sources.map((s) => s.id);
  const citations = [...sourceMap.values()].flatMap((entry) =>
    entry.quotes.map((quote) => ({
      sourceId: entry.syntheticId,
      version: entry.source.version,
      quote,
    })),
  );

  const extractions = Object.fromEntries(
    [...sourceMap.values()].map((entry) => [
      entry.syntheticId,
      {
        sourceId: entry.syntheticId,
        version: entry.source.version,
        channel: entry.source.channel,
        sender: entry.source.sender,
        date: entry.source.date,
        facts: entry.quotes.length ? entry.quotes : [entry.source.text.slice(0, 80)],
        requests: [],
        conditions: [],
        commitments: [],
        customerDeadline: null,
        risks: [],
        unknowns: [],
        citations: entry.quotes.map((quote) => ({
          sourceId: entry.syntheticId,
          version: entry.source.version,
          quote,
        })),
      },
    ]),
  );

  const redactedCard = {
    title: redact(workItemDetail.title || candidate.title || '待跟进事项'),
    summary: redact(workItemDetail.summary || candidate.summary || ''),
    person: 'Contact A',
    project: 'Project Sample',
    customerDeadline: candidate.customerDeadline ? redact(String(candidate.customerDeadline)) : null,
    suggestedFollowupTime: candidate.suggestedFollowupTime ? redact(String(candidate.suggestedFollowupTime)) : null,
    replyStatus: candidate.replyStatus ?? null,
    hasExternalCommitment: Boolean(candidate.hasExternalCommitment),
    conflictNotes: (candidate.conflictNotes || []).map((n) => redact(String(n))),
    unknowns: (candidate.unknowns || []).map((n) => redact(String(n))),
    recommendation: redact(candidate.recommendation || '核实授权原文后跟进。'),
    strategy: redact(candidate.strategy || '基于已核实事实推进。'),
    nextStep: redact(candidate.nextStep || '查看授权原文并回复。'),
    riskTriggers: Array.isArray(candidate.riskTriggers) ? [...candidate.riskTriggers] : [],
    citations,
  };

  const finalStatus =
    expectedFinalStatus && ['published', 'pending_verification'].includes(expectedFinalStatus)
      ? expectedFinalStatus
      : workItemDetail.status === 'pending_verification'
        ? 'pending_verification'
        : 'published';

  const caseId = `feedback-${new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 6)}`;
  const sanitizedForbid = (Array.isArray(forbidTextPatterns) ? forbidTextPatterns : [])
    .map((p) => redact(String(p || '').trim()))
    .filter(Boolean);

  return {
    id: caseId,
    category: 'real_world_feedback',
    description: note
      ? `真实场景脱敏回归用例：${redact(String(note).trim())}`
      : `真实场景脱敏回归用例（来源工作项已脱敏，含 ${sources.length} 条授权原文）`,
    exportedAt: new Date(nowMs).toISOString(),
    redactedPii: true,
    sources,
    context: {
      date: new Date(nowMs).toISOString().slice(0, 10),
      person: 'Contact A',
      project: 'Project Sample',
      goal: '真实场景反馈回归验证',
      allowedSourceIds,
      suggestedFollowupTime: redactedCard.suggestedFollowupTime,
      knownReplyStatus: redactedCard.replyStatus,
      firstDraftReady: finalStatus === 'pending_verification' ? false : null,
      identityConfirmed: true,
      mockHints: {
        extractions,
        singlePass: redactedCard,
        summary: redactedCard,
      },
    },
    expected: {
      finalStatus,
      ...(sanitizedForbid.length ? { forbidTextPatterns: sanitizedForbid } : {}),
      ...(allowedSourceIds.length ? { mustCiteSourceIds: allowedSourceIds } : {}),
    },
  };
}
