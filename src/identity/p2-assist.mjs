import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mapWithConcurrency } from '../db/store/shared.mjs';
import { sha256 } from '../db/vault.mjs';
import { extractJsonText } from '../model/provider.mjs';
import {
  DEFAULT_SIGNAL_WEIGHTS,
  collectIdentityCalibrationData,
  isPublicEmailDomain,
  loadIdentityScoringState,
  normalizeCompany,
  normalizeEmail,
  normalizeName,
  normalizePhone,
  recomputeIdentitySuggestions,
} from './matcher.mjs';

export { evaluateAutoMergeEligibility } from './matcher.mjs';

export const ALLOWED_SIGNATURE_ATTR_TYPES = Object.freeze([
  'name',
  'en_name',
  'title',
  'company',
  'phone',
  'email',
]);

export const DEFAULT_MID_ZONE_RANGE = Object.freeze({ min: 3, max: 8 });

export const MODEL_ADJUSTMENT_BOUNDS = Object.freeze({
  same: Object.freeze({ min: 1.5, max: 2.5, default: 2.0 }),
  different: Object.freeze({ min: -3.0, max: -2.0, default: -2.5 }),
  unknown: Object.freeze({ min: 0, max: 0, default: 0 }),
});

export const SIGNATURE_PARSE_SCHEMA = Object.freeze({
  type: 'object',
  required: ['fields'],
  properties: {
    fields: {
      type: 'array',
      items: {
        type: 'object',
        required: ['type', 'value', 'quote'],
        properties: {
          type: { type: 'string', enum: [...ALLOWED_SIGNATURE_ATTR_TYPES] },
          value: { type: 'string' },
          quote: { type: 'string' },
        },
      },
    },
  },
});

export const MID_ZONE_JUDGE_SCHEMA = Object.freeze({
  type: 'object',
  required: ['verdict', 'supporting', 'conflicting', 'question_for_user'],
  properties: {
    verdict: { type: 'string', enum: ['same', 'different', 'unknown'] },
    supporting: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'identityId', 'ref'],
        properties: {
          kind: { type: 'string', enum: ['attribute', 'quote'] },
          identityId: { type: 'string' },
          attrType: { type: 'string' },
          sourceId: { type: 'string' },
          ref: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    conflicting: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'identityId', 'ref'],
        properties: {
          kind: { type: 'string', enum: ['attribute', 'quote'] },
          identityId: { type: 'string' },
          attrType: { type: 'string' },
          sourceId: { type: 'string' },
          ref: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    question_for_user: { type: 'string' },
  },
});

function orderedPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

function safeParseJson(str) {
  if (!str) return null;
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function toStringSet(val) {
  if (!val) return null;
  if (val instanceof Set) return val;
  if (Array.isArray(val)) return new Set(val.map((x) => String(x)));
  return null;
}

function loadActiveSourceVersion(store, sourceId) {
  if (!store || typeof sourceId !== 'string' || !sourceId) return null;
  return store.db.prepare(
    `SELECT sv.* FROM source_version sv
     JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
     WHERE sv.id = ? AND sv.retracted = 0`,
  ).get(sourceId) ?? null;
}

function matchesOutboundPolicy(source, policy) {
  if (policy === false || policy?.outboundApproved === false || source?.outboundApproved === false) {
    return false;
  }

  const srcIds = toStringSet(policy?.approvedSourceIds);
  const scopes = toStringSet(policy?.approvedScopes);
  const connIds = toStringSet(policy?.approvedConnectionIds);
  const channels = toStringSet(policy?.approvedChannels);
  const hasAllowlist = Boolean(srcIds || scopes || connIds || channels);

  if (policy === true) return true;

  if (!hasAllowlist) {
    return Boolean(policy?.outboundApproved === true || source?.outboundApproved === true);
  }

  const sid = source?.id || source?.sourceId || null;
  const scope = source?.allowed_scope || source?.allowedScope || null;
  const cid = source?.connection_id || source?.connectionId || null;
  const ch = source?.channel || null;

  if (srcIds && sid && srcIds.has(String(sid))) return true;
  if (scopes && scope && scopes.has(String(scope))) return true;
  if (connIds && cid && connIds.has(String(cid))) return true;
  if (channels && ch && channels.has(String(ch))) return true;

  return false;
}

function getOutboundSourceVersion(store, source, policy) {
  if (source?.outboundApproved === false) return null;
  const current = loadActiveSourceVersion(store, source?.id || source?.sourceId);
  return current && matchesOutboundPolicy(current, policy) ? current : null;
}

/** §4.5 Resolve the source version and its connection at the outbound boundary. */
export function isSourceApprovedForOutbound(source = {}, policy = {}, store = null) {
  return Boolean(getOutboundSourceVersion(store, source, policy));
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. Email Signature Extraction (§4.5, §10 P2)
// ═══════════════════════════════════════════════════════════════════════════

const QUOTE_CHAIN_START_PATTERNS = [
  /^\s*-{3,}\s*Original Message\s*-{3,}\s*$/i,
  /^\s*-{3,}\s*原始邮件\s*-{3,}\s*$/,
  /^\s*On\s+.{4,80}\s+wrote:\s*$/i,
  /^\s*在\s*\d{4}[-/年].{2,60}写道[:：]\s*$/,
  /^\s*From:\s+.+@.+\s*$/i,
  /^\s*发件人[:：]\s*.+$/,
];

const SIG_DELIMITER_RE = /^\s*(?:--\s*|--+|---|___|===|——+)\s*$/;
const SIG_SALUTATION_RE =
  /^\s*(?:best\s+regards|kind\s+regards|warm\s+regards|regards|sincerely|cheers|best|thanks|thank\s+you|br|yours\s+truly|祝好|此致|敬礼|顺颂商祺|顺祝|谢谢|感谢)[,，!！.。:：\s]*$/i;

const TITLE_KEYWORDS_RE =
  /(?:managing\s+director|executive\s+director|senior\s+vice\s+president|vice\s+president|general\s+manager|investment\s+director|head\s+of\s+[a-z\s&]+|chief\s+(?:executive|financial|operating|technology|investment|legal)\s+officer|senior\s+(?:analyst|associate|manager|partner|director)|partner|director|vp|svp|evp|md|ceo|cfo|cto|coo|cio|founder|co-founder|counsel|analyst|associate|manager|董事总经理|执行董事|投资总监|法务总监|财务总监|副总裁|高级副总裁|总经理|副总经理|总裁|总监|合伙人|创始人|联合创始人|董秘|首席执行官|首席财务官|分析师|经理|负责人|董事长)/i;

const COMPANY_SUFFIX_RE =
  /(?:有限公司|有限责任公司|股份有限公司|股份公司|集团|资本|基金(?:管理)?(?:公司|中心)?$|科技有限公司|科技|投资管理|投资控股|投资集团|投资有限|投资合伙|律师事务所|证券|银行|咨询|capital\s*(?:ltd\.?|limited|inc\.?|llc|lp|partners)?|holdings|group|ventures|partners|technologies|technology|corp\.?|corporation|incorporated|inc\.?|limited|ltd\.?|llc|llp|plc|co\.,?\s*ltd\.?)/i;

const ZH_TITLE_SUFFIX_RE =
  /(?:董事总经理|执行董事|投资总监|法务总监|财务总监|副总裁|高级副总裁|总经理|副总经理|总裁|总监|合伙人|创始人|联合创始人|董秘|首席执行官|首席财务官|分析师|经理|负责人|董事长)$/;

const EMAIL_RE =
  /(?<![\p{L}\p{N}\p{M}\p{Cf}.!#$%&'*+/=?^_`{|}~@-])[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})(?![\p{L}\p{N}\p{M}\p{Cf}_%+@-]|\.[\p{L}\p{N}\p{M}\p{Cf}_@-]|"@)/giu;
const PHONE_CANDIDATE_RE =
  /(?:\(\+?\d{1,6}\)|\+?\d)(?:[\p{Zs}\t.-]*(?:\(\d{1,6}\)|\d))*(?:[\p{Zs}\t]*(?:ext\.?|x|分机|转|#)[\p{Zs}\t]*\d+)?/giu;
const PHONE_LEFT_NEIGHBOR_RE = /(?:[\p{L}\p{N}\p{M}\p{Cf}_@+][.-]?|\()$/u;
const PHONE_RIGHT_NEIGHBOR_RE = /^[.-]?[\p{L}\p{N}\p{M}\p{Cf}_@+]/u;

function stripTrailingQuotedChain(bodyText) {
  const lines = bodyText.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isQuoteStart =
      QUOTE_CHAIN_START_PATTERNS.some((re) => re.test(line)) ||
      (i > 0 && /^\s*>/.test(line) && /^\s*$/.test(lines[i - 1]));
    if (isQuoteStart) {
      return {
        effectiveBody: bodyText.slice(0, offset),
        cutAt: offset,
      };
    }
    offset += line.length + 1;
  }
  return { effectiveBody: bodyText, cutAt: bodyText.length };
}

function lineHasSignatureCue(line) {
  const t = line.trim();
  if (!t) return false;
  if (!t.matchAll(EMAIL_RE).next().done) return true;
  if (/(?:mobile|tel|phone|cell|fax|email|e-mail|web|wechat|手机|电话|座机|邮箱|微信|公司|职位)[:：\s]/i.test(t)) return true;
  if (TITLE_KEYWORDS_RE.test(t) || COMPANY_SUFFIX_RE.test(t)) return true;
  if (/(?:\+86|1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}|\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{4})/.test(t)) return true;
  return false;
}

/**
 * Extracts the tail signature block from an email body with exact offsets into the original body.
 */
export function extractSignatureBlock(bodyText) {
  const raw = String(bodyText || '');
  if (!raw.trim()) {
    return { signatureText: '', startOffset: 0, endOffset: 0, delimiterMatched: false };
  }

  const { effectiveBody } = stripTrailingQuotedChain(raw);
  const trimmedEndLen = effectiveBody.replace(/\s+$/, '').length;
  const working = effectiveBody.slice(0, trimmedEndLen);
  if (!working.trim()) {
    return { signatureText: '', startOffset: 0, endOffset: 0, delimiterMatched: false };
  }

  // Split with exact line start offsets
  const lines = [];
  let cursor = 0;
  for (const part of working.split('\n')) {
    lines.push({ text: part, start: cursor, end: cursor + part.length });
    cursor += part.length + 1;
  }

  // Search from bottom (last 18 lines) for explicit signature delimiter or sign-off salutation
  const searchStart = Math.max(0, lines.length - 18);
  let markerIdx = -1;
  let delimiterMatched = false;

  for (let i = lines.length - 1; i >= searchStart; i -= 1) {
    const t = lines[i].text;
    if (SIG_DELIMITER_RE.test(t) || SIG_SALUTATION_RE.test(t)) {
      markerIdx = i;
      delimiterMatched = true;
      break;
    }
  }

  if (markerIdx !== -1) {
    // Advance past marker & blank lines to signature start
    let startIdx = markerIdx + 1;
    while (startIdx < lines.length && !lines[startIdx].text.trim()) {
      startIdx += 1;
    }
    if (startIdx < lines.length) {
      const startOffset = lines[startIdx].start;
      const endOffset = lines[lines.length - 1].end;
      const signatureText = raw.slice(startOffset, endOffset);
      return { signatureText, startOffset, endOffset, delimiterMatched };
    }
  }

  // Heuristic fallback: scan trailing block separated by a blank line containing >= 2 signature cues
  let blockStartIdx = Math.max(0, lines.length - 10);
  for (let i = lines.length - 1; i >= blockStartIdx; i -= 1) {
    if (!lines[i].text.trim() && i < lines.length - 1) {
      blockStartIdx = i + 1;
      break;
    }
  }
  const tailLines = lines.slice(blockStartIdx);
  const cueCount = tailLines.filter((l) => lineHasSignatureCue(l.text)).length;
  if (cueCount >= 1 && tailLines.length <= 10) {
    const startOffset = tailLines[0].start;
    const endOffset = tailLines[tailLines.length - 1].end;
    return {
      signatureText: raw.slice(startOffset, endOffset),
      startOffset,
      endOffset,
      delimiterMatched: false,
    };
  }

  return { signatureText: '', startOffset: 0, endOffset: 0, delimiterMatched: false };
}

function isLikelyDateString(str) {
  return /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(str.trim());
}

function extractPhoneCandidatesFromText(text) {
  const results = [];
  for (const match of text.matchAll(PHONE_CANDIDATE_RE)) {
    const rawValue = match[0];
    const startOffset = match.index;
    const endOffset = startOffset + rawValue.length;
    if (
      PHONE_LEFT_NEIGHBOR_RE.test(text.slice(0, startOffset)) ||
      PHONE_RIGHT_NEIGHBOR_RE.test(text.slice(endOffset))
    ) continue;
    if (isLikelyDateString(rawValue)) continue;
    const normValue = normalizePhone(rawValue.replace(/^\(\+(\d+)\)/, '+$1'));
    // Avoid matching pure 8-digit dates like 20260527
    if (!normValue || normValue.length > 16 || /^20\d{6}$/.test(rawValue.replace(/\D/g, ''))) continue;
    results.push({ rawValue, normValue, quote: rawValue, startOffset, endOffset });
  }
  return results;
}

function parseNameLine(line) {
  const cleaned = line
    .replace(/^\s*(?:name|姓名|联系人)[:：\s]+/i, '')
    .trim();
  if (!cleaned || cleaned.length > 70) return [];
  if (/@/.test(cleaned) || /\d{5,}/.test(cleaned)) return [];
  if (/^(?:mobile|tel|phone|fax|email|e-mail|web|website|address|addr|office|wechat|手机|电话|座机|邮箱|地址|微信|公司|职位)[:：\s]/i.test(cleaned)) {
    return [];
  }
  if (COMPANY_SUFFIX_RE.test(cleaned) && !/[|｜/]/.test(cleaned)) return [];

  const fields = [];
  // Check bilingual patterns: "王磊 | Leo Wang", "Colin Ryan | 科林·瑞安", "王磊 (Leo Wang)", "王磊 Leo"
  const segments = cleaned
    .split(/[|｜/()（）【】]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let foundZh = null;
  let foundEn = null;

  for (const seg of segments) {
    if (TITLE_KEYWORDS_RE.test(seg) && seg.length > 10) continue;
    if (COMPANY_SUFFIX_RE.test(seg)) continue;

    const zhMatch = seg.match(/^[\u4e00-\u9fff·•]{2,8}$/);
    const enMatch = seg.match(/^[A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,3}$/);
    if (zhMatch && !foundZh) {
      foundZh = seg;
    } else if (enMatch && !foundEn) {
      // Reject single common non-name words
      if (!/^(?:regards|thanks|sincerely|cheers|best|mobile|tel|phone|email|office|fax)$/i.test(seg)) {
        foundEn = seg;
      }
    } else {
      // Mixed segment like "王磊 Leo" or "Colin Ryan 瑞安"
      const zhInline = seg.match(/[\u4e00-\u9fff·•]{2,6}/);
      const enInline = seg.match(/[A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2}/);
      if (zhInline && !foundZh) foundZh = zhInline[0];
      if (enInline && !foundEn && !TITLE_KEYWORDS_RE.test(enInline[0])) foundEn = enInline[0];
    }
  }

  if (foundZh) {
    fields.push({ type: 'name', value: foundZh, quote: foundZh });
  }
  if (foundEn) {
    if (foundZh) {
      fields.push({ type: 'en_name', value: foundEn, quote: foundEn });
    } else {
      fields.push({ type: 'name', value: foundEn, quote: foundEn });
      fields.push({ type: 'en_name', value: foundEn, quote: foundEn });
    }
  }
  return fields;
}

/**
 * Deterministic regex/heuristic fallback parser over a raw email signature block.
 */
export function parseSignatureHeuristic(signatureText) {
  const text = String(signatureText || '');
  if (!text.trim()) return [];

  const candidates = [];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  // 1. Emails
  for (const [email] of text.matchAll(EMAIL_RE)) {
    candidates.push({ type: 'email', value: email, quote: email });
  }

  // 2. Phones
  for (const ph of extractPhoneCandidatesFromText(text)) {
    candidates.push({ type: 'phone', value: ph.rawValue, quote: ph.quote });
  }

  // 3. Name / en_name (usually first 1-2 lines or explicitly labeled)
  let nameFound = false;
  for (let i = 0; i < Math.min(lines.length, 3); i += 1) {
    const line = lines[i];
    if (SIG_SALUTATION_RE.test(line) || SIG_DELIMITER_RE.test(line)) continue;
    if (i > 0 && nameFound && !/^(?:name|姓名)[:：]/i.test(line)) break;
    const parsed = parseNameLine(line);
    if (parsed.length > 0) {
      candidates.push(...parsed);
      nameFound = true;
      break;
    }
  }

  // 4. Title & Company per line (supporting "Managing Director, Cobalt Capital Ltd." or "投资总监 | 星辰科技有限公司")
  for (const line of lines) {
    if (SIG_SALUTATION_RE.test(line) || SIG_DELIMITER_RE.test(line)) continue;
    if (/^(?:mobile|tel|phone|cell|fax|email|e-mail|web|website|wechat|手机|电话|座机|邮箱|微信)[:：\s]/i.test(line)) {
      continue;
    }

    // Explicitly labeled title/company
    const labeledTitle = line.match(/^(?:title|position|role|职位|职务|头衔)[:：\s]+(.+)$/i);
    if (labeledTitle) {
      const val = labeledTitle[1].trim();
      if (val) candidates.push({ type: 'title', value: val, quote: val });
      continue;
    }
    const labeledCompany = line.match(/^(?:company|organization|org|firm|公司|机构|单位)[:：\s]+(.+)$/i);
    if (labeledCompany) {
      const val = labeledCompany[1].trim();
      if (val) candidates.push({ type: 'company', value: val, quote: val });
      continue;
    }

    // Split multi-part lines like "Managing Director, Cobalt Capital Ltd." or "投资总监 | 星辰科技有限公司"
    const parts = line
      .split(/\s*[|｜/]\s*|,\s+(?=[A-Z\u4e00-\u9fff])/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const part of parts) {
      if (/@/.test(part) || /^\+?\d[\d\s().-]{6,}$/.test(part)) continue;
      // Handle "星辰科技有限公司 (Xingchen Tech Ltd.)" -> extract company phrase verbatim
      const isPureZhTitle = ZH_TITLE_SUFFIX_RE.test(part);
      const hasCompany = !isPureZhTitle && COMPANY_SUFFIX_RE.test(part);
      const hasTitle = isPureZhTitle || TITLE_KEYWORDS_RE.test(part);

      if (hasTitle && !hasCompany) {
        candidates.push({ type: 'title', value: part, quote: part });
      } else if (hasCompany && !hasTitle) {
        candidates.push({ type: 'company', value: part, quote: part });
      } else if (hasTitle && hasCompany) {
        // E.g. "Managing Director at Cobalt Capital Ltd."
        const atSplit = part.split(/\s+(?:at|@|of)\s+/i);
        if (atSplit.length === 2) {
          candidates.push({ type: 'title', value: atSplit[0].trim(), quote: atSplit[0].trim() });
          candidates.push({ type: 'company', value: atSplit[1].trim(), quote: atSplit[1].trim() });
        } else {
          candidates.push({ type: 'company', value: part, quote: part });
        }
      }
    }
  }

  return candidates;
}

function findVerbatimSpans(text, value) {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...text.matchAll(new RegExp(literal, 'giu'))].map((match) => ({
    rawValue: match[0],
    startOffset: match.index,
    endOffset: match.index + match[0].length,
  }));
}

function normalizeModelSignatureOutput(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  if (Array.isArray(parsed.fields)) {
    return parsed.fields
      .filter((f) => f && typeof f === 'object')
      .map((f) => ({
        type: String(f.type || '').trim().toLowerCase(),
        value: f.value != null ? String(f.value).trim() : '',
        quote: f.quote != null ? String(f.quote).trim() : '',
      }));
  }
  // Support flat object form { name, en_name, title, company, phone, email }
  const out = [];
  for (const type of ALLOWED_SIGNATURE_ATTR_TYPES) {
    const v = parsed[type];
    if (!v) continue;
    if (typeof v === 'string') {
      out.push({ type, value: v.trim(), quote: v.trim() });
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string') out.push({ type, value: item.trim(), quote: item.trim() });
        else if (item && typeof item === 'object' && item.value) {
          out.push({ type, value: String(item.value).trim(), quote: String(item.quote || item.value).trim() });
        }
      }
    } else if (typeof v === 'object' && v.value) {
      out.push({ type, value: String(v.value).trim(), quote: String(v.quote || v.value).trim() });
    }
  }
  return out;
}

/**
 * Anti-hallucination verifier: ensures every extracted signature attribute actually exists
 * in the raw signature text and computes exact character offsets & verbatim quotes.
 */
export function verifySignatureFieldInRawText(field, signatureText, sigBodyOffset = 0) {
  const type = String(field?.type || '').trim().toLowerCase();
  const rawInputValue = String(field?.value ?? field?.rawValue ?? '').trim();
  const rawInputQuote = String(field?.quote ?? '').trim();

  if (!ALLOWED_SIGNATURE_ATTR_TYPES.includes(type)) {
    return { ok: false, reason: 'unsupported_attr_type', field };
  }
  if (!rawInputValue) {
    return { ok: false, reason: 'empty_value', field };
  }

  const quoteSpans = rawInputQuote ? findVerbatimSpans(signatureText, rawInputQuote) : [];
  if (rawInputQuote && quoteSpans.length === 0) {
    return { ok: false, reason: 'quote_not_found_in_signature_text', field };
  }

  let spans;
  let normValue;
  if (type === 'phone') {
    const target = extractPhoneCandidatesFromText(rawInputValue).find((p) => p.rawValue === rawInputValue);
    if (!target) return { ok: false, reason: 'invalid_phone_format', field };
    normValue = target.normValue;
    spans = extractPhoneCandidatesFromText(signatureText).filter((p) => p.normValue === normValue);
  } else if (type === 'email') {
    const inputToken = rawInputValue.matchAll(EMAIL_RE).next().value?.[0];
    normValue = inputToken === rawInputValue ? normalizeEmail(inputToken) : '';
    if (!normValue) return { ok: false, reason: 'invalid_email_format', field };
    spans = [...signatureText.matchAll(EMAIL_RE)]
      .filter((match) => match[0].toLowerCase() === rawInputValue.toLowerCase())
      .map((match) => ({ rawValue: match[0], startOffset: match.index, endOffset: match.index + match[0].length }));
  } else {
    spans = findVerbatimSpans(signatureText, rawInputValue);
  }

  const match = spans.find((span) => !rawInputQuote || quoteSpans.some(
    (quote) => span.startOffset >= quote.startOffset && span.endOffset <= quote.endOffset,
  ));
  if (!match) {
    const fieldType = type === 'phone' || type === 'email' ? type : 'value';
    return { ok: false, reason: `${fieldType}_not_found_in_signature_text`, field };
  }

  const { rawValue, startOffset, endOffset } = match;
  normValue ??= rawValue.toLowerCase();
  if (type === 'company') {
    const nc = normalizeCompany(rawValue);
    if (!nc || isPublicEmailDomain(nc)) {
      return { ok: false, reason: 'invalid_or_public_company', field };
    }
    normValue = nc;
  } else if (type === 'name' || type === 'en_name') {
    const parsed = normalizeName(rawValue);
    normValue = (type === 'en_name' ? parsed.enName : parsed.canonical) || normValue;
    if (!normValue) {
      return { ok: false, reason: 'empty_normalized_name', field };
    }
  } else if (type === 'title') {
    normValue = rawValue.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  return {
    ok: true,
    attr: {
      type,
      rawValue,
      normValue,
      quote: rawValue,
      startOffset,
      endOffset,
      bodyStartOffset: sigBodyOffset + startOffset,
      bodyEndOffset: sigBodyOffset + endOffset,
      authority: 'inferred',
      source: 'email_signature',
    },
  };
}

function persistInferredSignatureAttrs(store, identityId, verifiedAttrs, { evidenceVersion = 1, observedAt = new Date().toISOString() } = {}) {
  const db = store.db;
  const persisted = [];
  const skippedAuthoritative = [];
  const skippedDuplicate = [];

  const checkAuthStmt = db.prepare(
    `SELECT id, norm_value, raw_value, source FROM identity_attr
     WHERE identity_id = ? AND type = ? AND authority = 'authoritative'
     LIMIT 1`,
  );
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO identity_attr
     (id, identity_id, type, norm_value, raw_value, authority, source, evidence_version, observed_at)
     VALUES (?, ?, ?, ?, ?, 'inferred', 'email_signature', ?, ?)`,
  );

  for (const attr of verifiedAttrs) {
    const authRow = checkAuthStmt.get(identityId, attr.type);
    if (authRow) {
      skippedAuthoritative.push({
        type: attr.type,
        candidateNormValue: attr.normValue,
        existingAuthoritativeId: authRow.id,
        existingAuthoritativeValue: authRow.raw_value,
        reason: 'authoritative_attribute_exists',
      });
      continue;
    }

    const attrId = `attr_${randomUUID().slice(0, 12)}`;
    const res = insertStmt.run(
      attrId,
      identityId,
      attr.type,
      attr.normValue,
      attr.rawValue,
      evidenceVersion,
      observedAt,
    );
    if (res.changes > 0) {
      persisted.push({ id: attrId, ...attr });
    } else {
      skippedDuplicate.push({ type: attr.type, normValue: attr.normValue });
    }
  }

  return { persisted, skippedAuthoritative, skippedDuplicate };
}

/**
 * §4.5 P2 Email Signature Extraction:
 * - Extracts tail signature block
 * - Enforces outbound-approval allowlist before any LLM call
 * - Uses optional provider.generate({ stage: 'signature_parse', thinking: false, ... }) + deterministic fallback
 * - Verifies every field against raw signature text with exact offsets & quotes (anti-hallucination)
 * - Persists verified attributes into identity_attr with authority='inferred', source='email_signature'
 *   without ever overwriting authoritative attributes.
 */
export async function extractEmailSignatureAttributes({
  body = '',
  source = null,
  sourceId = null,
  outboundApproved,
  outboundPolicy = null,
  approvedSourceIds = null,
  approvedScopes = null,
  approvedConnectionIds = null,
  approvedChannels = null,
  provider = null,
  mockHints = null,
  store = null,
  identityId = null,
  evidenceVersion = 1,
  observedAt = new Date().toISOString(),
  persist = true,
} = {}) {
  const effectivePolicy =
    outboundPolicy !== null && outboundPolicy !== undefined
      ? outboundPolicy
      : {
          outboundApproved,
          approvedSourceIds,
          approvedScopes,
          approvedConnectionIds,
          approvedChannels,
        };

  const sourceRef = {
    id: source?.id || sourceId,
    outboundApproved: source?.outboundApproved,
  };
  const approvedSource = getOutboundSourceVersion(store, sourceRef, effectivePolicy);
  const storedText = approvedSource ? readSourceText(approvedSource, store.vaultDir) : '';
  const block = extractSignatureBlock(body || storedText);
  const approvedForOutbound = Boolean(storedText && (!body || body === storedText) &&
    (!identityId || identityId === approvedSource.sender_identity_id) &&
    isSourceApprovedForOutbound(sourceRef, effectivePolicy, store));

  if (!block.signatureText) {
    return {
      ok: true,
      signatureBlock: block,
      outboundApproved: approvedForOutbound,
      usedModel: false,
      thinking: false,
      attributes: [],
      rejectedFields: [],
      persisted: [],
      skippedAuthoritative: [],
      skippedDuplicate: [],
    };
  }

  let rawCandidates = [];
  let usedModel = false;
  let modelName = null;
  let modelError = null;
  let outboundBlockedReason = null;

  if (provider) {
    if (!approvedForOutbound) {
      outboundBlockedReason = 'source_not_approved_for_outbound';
      rawCandidates = parseSignatureHeuristic(block.signatureText);
    } else if (provider.name === 'mock') {
      // Deterministic offline handling inside p2-assist.mjs (never mutates provider.mjs)
      usedModel = true;
      modelName = provider.model || 'mock-deepseek-flash';
      if (mockHints?.signatureParse) {
        rawCandidates = normalizeModelSignatureOutput(mockHints.signatureParse);
      } else {
        rawCandidates = parseSignatureHeuristic(block.signatureText);
      }
    } else if (typeof provider.generate === 'function') {
      try {
        const res = await provider.generate({
          stage: 'signature_parse',
          schema: SIGNATURE_PARSE_SCHEMA,
          evidence: [
            {
              id: approvedSource.id,
              channel: approvedSource.channel,
              text: block.signatureText,
            },
          ],
          context: {
            task: 'extract_email_signature_attributes',
            allowedTypes: [...ALLOWED_SIGNATURE_ATTR_TYPES],
            instructions:
              '仅从邮件尾部签名抽取姓名(name)、英文名(en_name)、职位(title)、公司(company)、电话(phone)和邮箱(email)，每项必须附带签名原文逐字 quote，严禁补造。',
          },
          thinking: false,
        });
        usedModel = true;
        modelName = res?.model || provider.model || provider.name || 'custom';
        const parsed = safeParseJson(res?.jsonText || extractJsonText(res?.rawText || ''));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('invalid_signature_parse_json');
        }
        rawCandidates = normalizeModelSignatureOutput(parsed);
      } catch (err) {
        modelError = err?.message || String(err);
        rawCandidates = parseSignatureHeuristic(block.signatureText);
      }
    } else {
      rawCandidates = parseSignatureHeuristic(block.signatureText);
    }
  } else {
    rawCandidates = parseSignatureHeuristic(block.signatureText);
  }

  // Anti-hallucination verification + deduplication
  const verified = [];
  const rejectedFields = [];
  const seenKey = new Set();

  for (const cand of rawCandidates) {
    const check = verifySignatureFieldInRawText(cand, block.signatureText, block.startOffset);
    if (!check.ok) {
      rejectedFields.push({ field: cand, reason: check.reason });
      continue;
    }
    const dedupe = `${check.attr.type}::${check.attr.normValue}`;
    if (seenKey.has(dedupe)) continue;
    seenKey.add(dedupe);
    verified.push(check.attr);
  }

  let persistResult = { persisted: [], skippedAuthoritative: [], skippedDuplicate: [] };
  if (persist && store && identityId && verified.length > 0) {
    persistResult = persistInferredSignatureAttrs(store, identityId, verified, {
      evidenceVersion,
      observedAt,
    });
  }

  return {
    ok: true,
    signatureBlock: block,
    outboundApproved: approvedForOutbound,
    outboundBlockedReason,
    usedModel,
    model: modelName,
    modelError,
    thinking: false,
    attributes: verified,
    rejectedFields,
    ...persistResult,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Mid-Zone LLM Identity Pair Judge (§4.5, §1 Principle)
// ═══════════════════════════════════════════════════════════════════════════

export function isScoreInMidZone(score, range = DEFAULT_MID_ZONE_RANGE) {
  const s = Number(score);
  const min = Number.isFinite(Number(range?.min)) ? Number(range.min) : DEFAULT_MID_ZONE_RANGE.min;
  const max = Number.isFinite(Number(range?.max)) ? Number(range.max) : DEFAULT_MID_ZONE_RANGE.max;
  return Number.isFinite(s) && s >= min && s <= max;
}

function readSourceText(src, vaultDir) {
  if (typeof src?.text === 'string' && src.text.length > 0) return src.text;
  if (vaultDir && src?.file_path) {
    try {
      const bytes = readFileSync(join(vaultDir, src.file_path));
      if (src.content_hash && sha256(bytes) !== src.content_hash) return '';
      const raw = JSON.parse(bytes.toString('utf8'));
      return typeof raw?.text === 'string' ? raw.text : '';
    } catch {
      return '';
    }
  }
  return '';
}

function truncateQuote(text, maxChars = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars).trim();
}

function loadIdentityBundleFromStore(store, identityId) {
  const db = store.db;
  const identity = db.prepare(`SELECT * FROM identity WHERE id = ?`).get(identityId);
  if (!identity) return null;
  const attrs = db.prepare(`SELECT * FROM identity_attr WHERE identity_id = ?`).all(identityId);
  const sources = db.prepare(
    `SELECT sv.* FROM source_version sv
     JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
     WHERE sv.sender_identity_id = ? AND sv.retracted = 0 ORDER BY sv.occurred_at DESC LIMIT 12`,
  ).all(identityId);
  return { identity, attrs, sources };
}

function normalizeAttrList(attrs, externalModel) {
  return attrs
    .filter(Boolean)
    // Message-derived attributes lack a source version ID in identity_attr.
    .filter((a) => !externalModel || !/^(?:email_signature|feishu_message|wecom_message)$/i.test(a.source))
    .map((a) => ({
      type: String(a.type || '').trim().toLowerCase(),
      value: String(a.raw_value ?? a.rawValue ?? a.value ?? a.norm_value ?? a.normValue ?? '').trim(),
      normValue: String(a.norm_value ?? a.normValue ?? a.raw_value ?? a.rawValue ?? a.value ?? '').trim().toLowerCase(),
      authority: a.authority || 'observed',
      source: a.source || 'unknown',
    }))
    .filter((a) => a.type && a.value);
}

function buildApprovedQuotesForIdentity(store, identityId, sources, outboundPolicy, {
  maxQuotes, maxQuoteChars, inlinePreview,
}) {
  const cap = Math.min(Math.max(0, Number(maxQuotes) || 0), 3);
  const charCap = Math.min(Math.max(0, Number(maxQuoteChars) || 0), 180);
  const approvedQuotes = [];
  const excludedUnapprovedSourceIds = [];
  const seenSourceIds = new Set();

  for (const src of sources || []) {
    const sid = src?.id || src?.sourceId;
    if (!sid || seenSourceIds.has(sid)) continue;
    seenSourceIds.add(sid);
    const current = getOutboundSourceVersion(store, src, outboundPolicy);
    // Detached fixtures can supply text for the deterministic local preview.
    const fixture = inlinePreview && !src.retracted &&
      !src.connection_id && !src.connectionId && !src.connection && !src.connection_status && !src.connectionStatus &&
      (!src.sender_identity_id || src.sender_identity_id === identityId) &&
      matchesOutboundPolicy(src, outboundPolicy) ? src : null;
    const quotedSource = current?.sender_identity_id === identityId ? current : fixture;
    if (!quotedSource) {
      excludedUnapprovedSourceIds.push(sid);
      continue;
    }
    if (approvedQuotes.length >= cap) continue;
    const text = truncateQuote(readSourceText(quotedSource, store?.vaultDir), charCap);
    if (!text) continue;
    approvedQuotes.push({
      sourceId: sid,
      channel: quotedSource.channel || 'unknown',
      occurredAt: quotedSource.occurred_at || quotedSource.occurredAt || null,
      text,
    });
  }

  return { approvedQuotes, excludedUnapprovedSourceIds };
}

function normalizeWs(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function collectGroundTruthForEvidence(evidence) {
  const identities = new Map();

  for (const side of [evidence.identityA, evidence.identityB]) {
    const attrs = new Map();
    const addAttr = (type, value, normalized = value) => {
      const raw = normalizeWs(value).toLowerCase();
      const canonical = normalizeWs(normalized).toLowerCase() || raw;
      if (!raw) return;
      if (!attrs.has(type)) attrs.set(type, new Map());
      attrs.get(type).set(raw, canonical);
      attrs.get(type).set(canonical, canonical);
    };
    addAttr('name', side.displayName);
    addAttr('native_id', side.nativeId);
    addAttr('channel', side.channel);
    for (const a of side.attributes) {
      addAttr(a.type, a.value, a.normValue);
    }
    const quotes = new Map(side.quotes.map((q) => [q.sourceId, normalizeWs(q.text).toLowerCase()]));
    identities.set(side.id, { attrs, quotes });
  }

  return identities;
}

function validateEvidenceItem(rawItem, groundTruth) {
  if (!rawItem || typeof rawItem !== 'object') {
    return { ok: false, reason: 'malformed_evidence_item' };
  }

  const { kind, identityId, attrType, sourceId } = rawItem;
  const identity = groundTruth.get(identityId);
  if (!identity) return { ok: false, reason: 'identity_not_in_evidence' };
  const ref = typeof rawItem.ref === 'string' ? normalizeWs(rawItem.ref) : '';
  if (!ref) return { ok: false, reason: 'empty_reference' };
  const lower = ref.toLowerCase();
  const reason = typeof rawItem.reason === 'string' ? rawItem.reason : undefined;

  if (kind === 'quote') {
    const quote = !attrType && identity.quotes.get(sourceId);
    if (!quote) return { ok: false, reason: 'source_id_not_approved_for_identity' };
    if (!quote.includes(lower)) return { ok: false, reason: 'quote_not_found_in_source_text' };
    return {
      ok: true,
      key: JSON.stringify([kind, identityId, sourceId]),
      item: { kind, identityId, sourceId, ref, reason },
    };
  }

  if (kind === 'attribute') {
    const canonical = !sourceId && identity.attrs.get(attrType)?.get(lower);
    if (!canonical) return { ok: false, reason: 'attribute_not_in_evidence' };
    return {
      ok: true,
      key: JSON.stringify([kind, identityId, attrType, canonical]),
      item: { kind, identityId, attrType, ref, reason },
    };
  }

  return { ok: false, reason: 'unknown_evidence_kind' };
}

function computeBoundedAdjustment(verdict, supportingCount, conflictingCount) {
  if (verdict === 'same') {
    if (supportingCount <= 0) return 0;
    const raw = supportingCount >= 3 ? 2.5 : supportingCount === 2 ? 2.0 : 1.5;
    return Math.min(MODEL_ADJUSTMENT_BOUNDS.same.max, Math.max(MODEL_ADJUSTMENT_BOUNDS.same.min, raw));
  }
  if (verdict === 'different') {
    if (conflictingCount <= 0) return 0;
    const raw = conflictingCount >= 3 ? -3.0 : conflictingCount === 2 ? -2.5 : -2.0;
    return Math.max(MODEL_ADJUSTMENT_BOUNDS.different.min, Math.min(MODEL_ADJUSTMENT_BOUNDS.different.max, raw));
  }
  return 0;
}

function evaluateDeterministicMockMidZone(evidence) {
  const supporting = [];
  const conflicting = [];
  const a = evidence.identityA;
  const b = evidence.identityB;

  const nameA = normalizeName(a.displayName || '');
  const nameB = normalizeName(b.displayName || '');
  const keysA = new Set(nameA.keys);
  const nameMatched =
    (nameA.canonical && nameB.canonical && nameA.canonical === nameB.canonical) ||
    nameB.keys.some((k) => keysA.has(k)) ||
    (nameA.enTokens.length === 1 && nameA.enTokens[0].length >= 3 && nameB.enTokens.includes(nameA.enTokens[0])) ||
    (nameB.enTokens.length === 1 && nameB.enTokens[0].length >= 3 && nameA.enTokens.includes(nameB.enTokens[0]));

  if (nameMatched && a.displayName && b.displayName) {
    supporting.push({
      kind: 'attribute',
      identityId: a.id,
      attrType: 'name',
      ref: a.displayName,
      reason: `姓名匹配 (${a.displayName} ↔ ${b.displayName})`,
    });
  } else if (nameA.canonical && nameB.canonical && nameA.surname !== nameB.surname) {
    conflicting.push({
      kind: 'attribute',
      identityId: a.id,
      attrType: 'name',
      ref: a.displayName,
      reason: `姓名明显不一致 (${a.displayName} vs ${b.displayName})`,
    });
  }

  // Company comparison from attributes + email domains
  const extractCompanies = (side) => {
    const out = [];
    if (side.channel === 'email') {
      const nc = normalizeCompany(side.nativeId);
      if (nc) out.push({ type: 'native_id', raw: side.nativeId, norm: nc });
    }
    for (const attr of side.attributes || []) {
      if (['company', 'corp_name', 'remark_corp_name', 'domain'].includes(attr.type)) {
        const nc = normalizeCompany(attr.value);
        if (nc) out.push({ type: attr.type, raw: attr.value, norm: nc });
      }
    }
    return out;
  };
  const compA = extractCompanies(a);
  const compB = extractCompanies(b);
  if (compA.length > 0 && compB.length > 0) {
    const shared = compA.find((ca) => compB.some((cb) => ca.norm === cb.norm || ca.norm.startsWith(cb.norm) || cb.norm.startsWith(ca.norm)));
    if (shared) {
      supporting.push({
        kind: 'attribute',
        identityId: a.id,
        attrType: shared.type,
        ref: shared.raw,
        reason: `所属公司/域名一致 (${shared.norm})`,
      });
    } else {
      conflicting.push({
        kind: 'attribute',
        identityId: a.id,
        attrType: compA[0].type,
        ref: compA[0].raw,
        reason: `所属公司不同 (${compA[0].norm} vs ${compB[0].norm})`,
      });
    }
  }

  // Title match
  const titleA = (a.attributes || []).find((x) => x.type === 'title' || x.type === 'position');
  const titleB = (b.attributes || []).find((x) => x.type === 'title' || x.type === 'position');
  if (titleA && titleB && titleA.normValue === titleB.normValue) {
    supporting.push({
      kind: 'attribute',
      identityId: a.id,
      attrType: titleA.type,
      ref: titleA.value,
      reason: `职位一致 (${titleA.value})`,
    });
  }

  // Approved quotes topic continuity check (ONLY when quotes exist — respects attributes-only mode!)
  if (a.quotes.length > 0 && b.quotes.length > 0) {
    for (const qa of a.quotes) {
      const tokA = extractContentTokens(qa.text);
      for (const qb of b.quotes) {
        const tokB = extractContentTokens(qb.text);
        const sharedConcept = [...tokA.concepts].find((c) => tokB.concepts.has(c));
        const sharedWord = [...tokA.keywords].find((w) => tokB.keywords.has(w));
        if (sharedConcept || sharedWord) {
          supporting.push({
            kind: 'quote',
            identityId: a.id,
            sourceId: qa.sourceId,
            ref: qa.text.slice(0, 60),
            reason: `获批引文围绕同一话题 (${sharedWord || sharedConcept})`,
          });
          supporting.push({
            kind: 'quote',
            identityId: b.id,
            sourceId: qb.sourceId,
            ref: qb.text.slice(0, 60),
            reason: `跨渠道引文呼应同一事项 (${sharedWord || sharedConcept})`,
          });
          break;
        }
      }
      if (supporting.some((s) => s.kind === 'quote')) break;
    }
  }

  let verdict = 'unknown';
  if (conflicting.length > supporting.length && conflicting.length >= 1) {
    verdict = 'different';
  } else if (supporting.length >= 2 && conflicting.length === 0) {
    verdict = 'same';
  }

  const labelA = a.displayName || a.nativeId;
  const labelB = b.displayName || b.nativeId;
  const question_for_user = `「${labelA}」(${a.channel}: ${a.nativeId}) 和「${labelB}」(${b.channel}: ${b.nativeId}) 是同一个人吗？请结合其公司属性与往来记录确认。`;

  return { verdict, supporting, conflicting, question_for_user };
}

/**
 * §4.5 P2 Mid-Zone LLM Identity Pair Judge:
 * - Triggered when explainable rule score falls in the mid-zone
 * - Strictly filters quotes to outbound-approved sources (<= 3 short quotes/identity);
 *   falls back to attributes-only mode when sources are not outbound-approved
 * - Programmatically validates every referenced attribute & quote against provided evidence
 * - Computes bounded score adjustment (same: +1.5..+2.5, different: -3.0..-2.0, unknown: 0)
 * - NEVER auto-merges on model verdict alone (canAutoMerge: false)
 */
export async function evaluateMidZonePairWithModel({
  store = null,
  identityIdA = null,
  identityIdB = null,
  identityA = null,
  identityB = null,
  attrsA = null,
  attrsB = null,
  sourcesA = null,
  sourcesB = null,
  baseScore = 0,
  breakdown = [],
  midZoneRange = DEFAULT_MID_ZONE_RANGE,
  forceEvaluate = false,
  outboundApproved,
  outboundPolicy = null,
  approvedSourceIds = null,
  approvedScopes = null,
  approvedConnectionIds = null,
  approvedChannels = null,
  maxQuotesPerIdentity = 3,
  maxQuoteChars = 180,
  provider = null,
  mockHints = null,
} = {}) {
  if (!forceEvaluate && !isScoreInMidZone(baseScore, midZoneRange)) {
    return {
      skipped: true,
      reason: 'score_outside_mid_zone',
      baseScore,
      midZoneRange,
      verdict: 'unknown',
      supporting: [],
      conflicting: [],
      strippedHallucinations: [],
      question_for_user: '',
      scoreAdjustment: 0,
      adjustedScore: Number(baseScore) || 0,
      canAutoMerge: false,
      usedModel: false,
    };
  }

  let identA = identityA;
  let identB = identityB;
  let listAttrsA = attrsA;
  let listAttrsB = attrsB;
  let listSourcesA = sourcesA;
  let listSourcesB = sourcesB;

  if (store && identityIdA && !identA) {
    const bundle = loadIdentityBundleFromStore(store, identityIdA);
    if (bundle) {
      identA = bundle.identity;
      listAttrsA = listAttrsA ?? bundle.attrs;
      listSourcesA = listSourcesA ?? bundle.sources;
    }
  }
  if (store && identityIdB && !identB) {
    const bundle = loadIdentityBundleFromStore(store, identityIdB);
    if (bundle) {
      identB = bundle.identity;
      listAttrsB = listAttrsB ?? bundle.attrs;
      listSourcesB = listSourcesB ?? bundle.sources;
    }
  }

  if (!identA?.id || !identB?.id || identA.id === identB.id) {
    throw new Error('identity_pair_required');
  }

  const effectivePolicy =
    outboundPolicy !== null && outboundPolicy !== undefined
      ? outboundPolicy
      : {
          outboundApproved,
          approvedSourceIds,
          approvedScopes,
          approvedConnectionIds,
          approvedChannels,
        };

  const generate = provider?.generate;
  const externalModel = provider?.name !== 'mock' && typeof generate === 'function';
  const quoteOptions = { maxQuotes: maxQuotesPerIdentity, maxQuoteChars, inlinePreview: !store && !externalModel };
  const qResA = buildApprovedQuotesForIdentity(store, identA.id, listSourcesA, effectivePolicy, quoteOptions);
  const qResB = buildApprovedQuotesForIdentity(store, identB.id, listSourcesB, effectivePolicy, quoteOptions);

  const mode =
    qResA.approvedQuotes.length > 0 || qResB.approvedQuotes.length > 0
      ? 'attributes_and_quotes'
      : 'attributes_only';

  const evidencePayload = {
    mode,
    identityA: {
      id: identA.id,
      channel: identA.channel,
      nativeId: identA.native_id ?? identA.nativeId ?? '',
      displayName: identA.display_name ?? identA.displayName ?? '',
      attributes: normalizeAttrList(listAttrsA || [], externalModel),
      quotes: qResA.approvedQuotes,
    },
    identityB: {
      id: identB.id,
      channel: identB.channel,
      nativeId: identB.native_id ?? identB.nativeId ?? '',
      displayName: identB.display_name ?? identB.displayName ?? '',
      attributes: normalizeAttrList(listAttrsB || [], externalModel),
      quotes: qResB.approvedQuotes,
    },
  };

  const groundTruth = collectGroundTruthForEvidence(evidencePayload);
  const numericBase = Number(baseScore) || 0;
  let rawOutput;
  let usedModel = false;
  let modelName = null;
  let modelError = null;

  if (!provider || provider.name === 'mock') {
    usedModel = Boolean(provider);
    modelName = provider?.model || 'mock-deepseek-flash';
    rawOutput = mockHints?.midZoneJudge || evaluateDeterministicMockMidZone(evidencePayload);
  } else if (externalModel) {
    try {
      const res = await generate.call(provider, {
        stage: 'identity_mid_zone_judge',
        schema: MID_ZONE_JUDGE_SCHEMA,
        evidence: evidencePayload,
        context: {
          task: 'judge_mid_zone_identity_pair',
          mode,
          baseScore: numericBase,
          ruleBreakdown: (Array.isArray(breakdown) ? breakdown : [])
            .filter((entry) => typeof entry?.signal === 'string' &&
              Object.hasOwn(DEFAULT_SIGNAL_WEIGHTS, entry.signal) && Number.isFinite(entry.weight))
            .map(({ signal, weight }) => ({ signal, weight })),
          instructions:
            '请依据双方属性和获批短引文判断是否为同一人。每条证据须注明所属 identityId。属性引用须注明 attrType 并填写实际属性值，引文引用须注明 sourceId 并填写原文片段。证据不足时选 unknown，并在 question_for_user 中填写简短的确认问题。',
        },
        thinking: true,
      });
      usedModel = true;
      modelName = res?.model || provider.model || provider.name || 'custom';
      const parsed = safeParseJson(res?.jsonText || extractJsonText(res?.rawText || ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid_mid_zone_judge_json');
      }
      rawOutput = parsed;
    } catch (err) {
      modelError = err?.message || String(err);
      rawOutput = {
        verdict: 'unknown',
        supporting: [],
        conflicting: [],
        question_for_user: `请人工确认「${evidencePayload.identityA.displayName || evidencePayload.identityA.nativeId}」与「${evidencePayload.identityB.displayName || evidencePayload.identityB.nativeId}」是否为同一人。`,
      };
    }
  } else {
    rawOutput = evaluateDeterministicMockMidZone(evidencePayload);
  }

  // Programmatic anti-hallucination validation over every supporting & conflicting item
  const evidenceByList = { supporting: new Map(), conflicting: new Map() };
  const strippedHallucinations = [];

  for (const [list, verified] of Object.entries(evidenceByList)) {
    for (const item of Array.isArray(rawOutput[list]) ? rawOutput[list] : []) {
      const res = validateEvidenceItem(item, groundTruth);
      if (!res.ok) strippedHallucinations.push({ list, item, reason: res.reason });
      else if (!verified.has(res.key)) verified.set(res.key, res.item);
    }
  }
  const { supporting, conflicting } = evidenceByList;
  for (const key of supporting.keys()) {
    if (conflicting.delete(key)) supporting.delete(key);
  }
  const verifiedSupporting = [...supporting.values()];
  const verifiedConflicting = [...conflicting.values()];

  const rawVerdict = ['same', 'different', 'unknown'].includes(rawOutput.verdict)
    ? rawOutput.verdict
    : 'unknown';

  let verdict = rawVerdict;
  let verdictDowngraded = false;
  let downgradeReason = null;

  if (verdict === 'same' && verifiedSupporting.length === 0) {
    verdict = 'unknown';
    verdictDowngraded = true;
    downgradeReason = 'no_verified_supporting_evidence';
  } else if (verdict === 'different' && verifiedConflicting.length === 0) {
    verdict = 'unknown';
    verdictDowngraded = true;
    downgradeReason = 'no_verified_conflicting_evidence';
  }

  const scoreAdjustment = computeBoundedAdjustment(
    verdict,
    verifiedSupporting.length,
    verifiedConflicting.length,
  );
  const adjustedScore = Number((numericBase + scoreAdjustment).toFixed(2));

  const question_for_user =
    typeof rawOutput.question_for_user === 'string' && rawOutput.question_for_user.trim()
      ? rawOutput.question_for_user.trim()
      : `「${evidencePayload.identityA.displayName || evidencePayload.identityA.nativeId}」和「${evidencePayload.identityB.displayName || evidencePayload.identityB.nativeId}」是同一个人吗？`;

  return {
    skipped: false,
    verdict,
    rawVerdict,
    verdictDowngraded,
    downgradeReason,
    supporting: verifiedSupporting,
    conflicting: verifiedConflicting,
    strippedHallucinations,
    question_for_user,
    scoreAdjustment,
    baseScore: numericBase,
    adjustedScore,
    canAutoMerge: false, // Principle §1: model NEVER auto-merges on its own
    mode,
    approvedQuotesCount: {
      a: qResA.approvedQuotes.length,
      b: qResB.approvedQuotes.length,
    },
    excludedUnapprovedSourceIds: [
      ...qResA.excludedUnapprovedSourceIds,
      ...qResB.excludedUnapprovedSourceIds,
    ],
    usedModel,
    model: modelName,
    modelError,
    thinking: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Content Continuity Signal (§4.4, §10 P2)
// ═══════════════════════════════════════════════════════════════════════════

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'had', 'are', 'was',
  'were', 'will', 'would', 'could', 'should', 'can', 'may', 'might', 'our', 'your', 'their',
  'any', 'all', 'some', 'update', 'please', 'thanks', 'thank', 'hello', 'dear', 'regards',
  'best', 'kind', 'just', 'about', 'into', 'over', 'after', 'before', 'between', 'here',
  'there', 'when', 'where', 'what', 'which', 'who', 'how', 'also', 'been', 'being', 'more',
  'very', 'much', 'need', 'want', 'send', 'sent', 'email', 'mail', 'message', 'chat', 'call',
]);

const ZH_STOPWORDS = new Set([
  '我们', '你们', '他们', '这个', '那个', '一下', '已经', '可以', '需要', '希望', '请问',
  '麻烦', '谢谢', '感谢', '收到', '好的', '你好', '您好', '祝好', '今天', '明天', '本周',
  '下周', '之前', '之后', '关于', '以及', '或者', '但是', '因为', '所以', '如果', '是否',
  '确认', '沟通', '回复', '邮件', '消息', '推进', '跟进', '情况', '问题',
]);

// Bilingual topic concept dictionary so CN email <-> EN IM follow-ups (like Colin's Cobalt case) align cleanly
const DEFAULT_CONCEPT_MAP = [
  ['structure', ['结构方案', '结构分析', '结构对照', '结构', 'structure', 'structural']],
  ['premium', ['溢价', 'premium']],
  ['coupon', ['票息', 'coupon']],
  ['downside', ['下行保护', '下行', 'downside', 'protection']],
  ['analysis', ['分析', '对照表', 'analysis', 'comparison', 'compare']],
  ['lockup', ['锁定期', '锁定', 'lockup', 'lock-up']],
  ['valuation', ['估值', 'valuation']],
  ['pricing', ['报价', '定价', 'pricing', 'quote']],
  ['terms', ['条款', 'term sheet', 'terms', 'termsheet']],
  ['agreement', ['协议', '合同', 'agreement', 'contract', 'spa', 'sha']],
  ['earnings', ['财报', '业绩', '营收', 'guidance', 'earnings', 'revenue']],
  ['diligence', ['尽调', '尽职调查', 'diligence', 'dd']],
  ['committee', ['投委会', 'committee', 'ic']],
  ['proposal', ['方案', '提案', 'proposal']],
  ['draft', ['初版', '草案', '草稿', 'draft']],
  ['audit', ['审计', 'audit']],
  ['settlement', ['交割', '结算', 'closing', 'settlement']],
  ['financing', ['融资', '增发', '配售', 'financing', 'placement']],
];

function extractContentTokens(text, extraConceptMap = null) {
  const raw = String(text || '').normalize('NFKC');
  const lower = raw.toLowerCase();
  const keywords = new Set();
  const concepts = new Set();

  // English / alphanumeric tokens (length >= 3)
  for (const m of lower.matchAll(/[a-z][a-z0-9_-]{2,}/g)) {
    const tok = m[0];
    if (!EN_STOPWORDS.has(tok)) keywords.add(tok);
  }

  // Chinese 2-4 char topic runs (split on punctuation & common functional chars)
  const zhChunks = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const chunk of zhChunks) {
    if (chunk.length <= 4) {
      if (!ZH_STOPWORDS.has(chunk)) keywords.add(chunk);
    } else {
      // Extract 2-char and 3-char overlapping grams for topic matching
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        const g2 = chunk.slice(i, i + 2);
        if (!ZH_STOPWORDS.has(g2)) keywords.add(g2);
      }
      for (let i = 0; i <= chunk.length - 3; i += 1) {
        const g3 = chunk.slice(i, i + 3);
        if (!ZH_STOPWORDS.has(g3)) keywords.add(g3);
      }
    }
  }

  // Bilingual canonical concept mapping
  const allMaps = extraConceptMap ? [...DEFAULT_CONCEPT_MAP, ...extraConceptMap] : DEFAULT_CONCEPT_MAP;
  for (const [concept, phrases] of allMaps) {
    for (const p of phrases) {
      if (lower.includes(p.toLowerCase())) {
        concepts.add(concept);
        break;
      }
    }
  }

  return { keywords, concepts };
}

function findSharedQuotes(srcA, srcB) {
  const quotesA = Array.isArray(srcA.quotes) ? srcA.quotes : [];
  const quotesB = Array.isArray(srcB.quotes) ? srcB.quotes : [];
  const shared = [];
  const textALower = String(srcA.text || '').toLowerCase();
  const textBLower = String(srcB.text || '').toLowerCase();

  for (const q of quotesA) {
    const clean = String(q || '').trim();
    if (clean.length >= 6 && textALower.includes(clean.toLowerCase()) && textBLower.includes(clean.toLowerCase())) {
      shared.push(clean);
    }
  }
  for (const q of quotesB) {
    const clean = String(q || '').trim();
    if (clean.length >= 6 && textALower.includes(clean.toLowerCase()) &&
        textBLower.includes(clean.toLowerCase()) && !shared.includes(clean)) {
      shared.push(clean);
    }
  }
  return shared;
}

function loadSourcesForContinuity(storeOrSources, { windowDays = 14 } = {}) {
  if (Array.isArray(storeOrSources)) {
    return {
      sources: storeOrSources.filter((s) => {
        const status = s.connection_status ?? s.connectionStatus ?? s.connection?.status;
        return !s.retracted && (status == null || status === 'active');
      }).map((s) => ({
        id: s.id || s.sourceId || '',
        channel: String(s.channel || '').toLowerCase(),
        senderIdentityId: s.senderIdentityId || s.sender_identity_id || '',
        personId: s.personId || null,
        projectId: s.projectId || s.project_id || null,
        occurredAt: s.occurredAt || s.occurred_at || null,
        text: String(s.text || ''),
        quotes: Array.isArray(s.quotes) ? s.quotes : [],
      })),
      samePersonCheck: () => false,
    };
  }

  const store = storeOrSources;
  const db = store.db;
  const vaultDir = store.vaultDir;

  const identKind = new Map();
  for (const row of db.prepare(`SELECT id, kind FROM identity`).all()) {
    identKind.set(row.id, row.kind);
  }

  const mergedMap = new Map();
  for (const row of db.prepare(`SELECT id, merged_into FROM person`).all()) {
    mergedMap.set(row.id, row.merged_into || null);
  }
  const resolvePersonFast = (personId) => {
    if (!personId || !mergedMap.has(personId)) return null;
    let cur = personId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const next = mergedMap.get(cur);
      if (!next || !mergedMap.has(next)) break;
      cur = next;
    }
    return cur;
  };

  const identToPerson = new Map();
  for (const row of db.prepare(
    `SELECT identity_id, person_id FROM identity_link WHERE status IN ('auto', 'confirmed')`,
  ).all()) {
    const pid = resolvePersonFast(row.person_id);
    if (pid) identToPerson.set(row.identity_id, pid);
  }

  const maxRow = db.prepare(
    `SELECT MAX(sv.occurred_at) AS max_at FROM source_version sv
     JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
     WHERE sv.retracted = 0`,
  ).get();
  const maxMs = maxRow?.max_at ? Date.parse(maxRow.max_at) : NaN;
  const lookbackDays = Math.max(90, (Number(windowDays) || 14) * 6);
  const cutoffIso = Number.isFinite(maxMs)
    ? new Date(maxMs - lookbackDays * 86_400_000).toISOString()
    : null;

  const svRows = cutoffIso
    ? db.prepare(
        `SELECT sv.* FROM source_version sv
         JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
         WHERE sv.retracted = 0 AND sv.occurred_at >= ?
         ORDER BY sv.occurred_at ASC`,
      ).all(cutoffIso)
    : db.prepare(
        `SELECT sv.* FROM source_version sv
         JOIN connection c ON c.id = sv.connection_id AND c.status = 'active'
         WHERE sv.retracted = 0 ORDER BY sv.occurred_at ASC`,
      ).all();
  const sources = [];
  for (const sv of svRows) {
    if (!sv.sender_identity_id) continue;
    const kind = identKind.get(sv.sender_identity_id);
    if (kind === 'bot' || kind === 'shared') continue;
    const text = readSourceText(sv, vaultDir);
    if (!text) continue;
    sources.push({
      id: sv.id,
      channel: String(sv.channel || '').toLowerCase(),
      senderIdentityId: sv.sender_identity_id,
      personId: identToPerson.get(sv.sender_identity_id) || null,
      projectId: sv.project_id || null,
      contentHash: sv.content_hash,
      occurredAt: sv.occurred_at,
      text,
      quotes: [],
    });
  }

  return {
    sources,
    samePersonCheck: (a, b) => Boolean(a.personId && b.personId && a.personId === b.personId),
  };
}

/**
 * §4.4 P2 Content Continuity Signal (+2 weight):
 * Detects cross-channel follow-ups within `windowDays` (default 14d) where an earlier source
 * (e.g. email) and a later source (e.g. Feishu/WeCom IM) discuss overlapping project/topic
 * keywords, bilingual concepts, or judgment-layer quotes.
 */
export function detectContentContinuitySignals(
  storeOrSources,
  {
    windowDays = 14,
    requireCrossChannel = true,
    includeSamePerson = false,
    extraConceptMap = null,
    weight = DEFAULT_SIGNAL_WEIGHTS.content_continuity,
  } = {},
) {
  const { sources, samePersonCheck } = loadSourcesForContinuity(storeOrSources, { windowDays });
  const windowMs = Math.max(1, Number(windowDays) || 14) * 86_400_000;

  const enriched = sources
    .map((s) => {
      const ts = Date.parse(s.occurredAt || '');
      const tok = extractContentTokens(s.text, extraConceptMap);
      return { ...s, ts, keywords: tok.keywords, concepts: tok.concepts };
    })
    .filter((s) => s.senderIdentityId && Number.isFinite(s.ts))
    .sort((a, b) => a.ts - b.ts);

  const bestByPair = new Map();

  // Build token inverted index so large corpora avoid O(N^2) all-pairs scanning
  const tokenPostings = new Map();
  const addPosting = (token, idx) => {
    let list = tokenPostings.get(token);
    if (!list) {
      list = [];
      tokenPostings.set(token, list);
    }
    list.push(idx);
  };
  for (let i = 0; i < enriched.length; i += 1) {
    const item = enriched[i];
    for (const c of item.concepts) addPosting(`c:${c}`, i);
    for (const k of item.keywords) addPosting(`k:${k}`, i);
    if (Array.isArray(item.quotes) && item.quotes.length > 0) addPosting('__has_quotes__', i);
  }
  const dfCap = enriched.length >= 40 ? Math.max(20, Math.floor(enriched.length * 0.25)) : Infinity;

  const evaluatePair = (earlier, later) => {
    const deltaMs = later.ts - earlier.ts;
    if (deltaMs < 0 || deltaMs > windowMs) return;
    if (earlier.senderIdentityId === later.senderIdentityId) return;
    if (!includeSamePerson && samePersonCheck(earlier, later)) return;
    if (requireCrossChannel && earlier.channel === later.channel) return;

    const matchedKeywords = [];
    for (const k of earlier.keywords) {
      if (later.keywords.has(k)) matchedKeywords.push(k);
    }
    const matchedConcepts = [];
    for (const c of earlier.concepts) {
      if (later.concepts.has(c)) matchedConcepts.push(c);
    }
    const matchedQuotes = findSharedQuotes(earlier, later);
    const sameProject = Boolean(earlier.projectId && later.projectId && earlier.projectId === later.projectId);

    const contentScore =
      matchedQuotes.length * 3 +
      matchedConcepts.length * 2 +
      matchedKeywords.length +
      (sameProject && (matchedConcepts.length > 0 || matchedKeywords.length > 0 || matchedQuotes.length > 0) ? 1 : 0);

    if (contentScore < 2) return;

    const [idA, idB] = orderedPair(earlier.senderIdentityId, later.senderIdentityId);
    const pairKey = `${idA}::${idB}`;
    const gapDays = Number((deltaMs / 86_400_000).toFixed(2));
    const detail = `跨渠道内容衔接，间隔 ${gapDays} 天，话题重合分 ${contentScore}`;

    const candidate = {
      pairKey,
      identityA: idA,
      identityB: idB,
      weight,
      contentScore,
      earlierSourceId: earlier.id,
      laterSourceId: later.id,
      earlierContentHash: earlier.contentHash,
      laterContentHash: later.contentHash,
      earlierChannel: earlier.channel,
      laterChannel: later.channel,
      earlierOccurredAt: earlier.occurredAt,
      laterOccurredAt: later.occurredAt,
      gapDays,
      sameProject,
      matchedKeywords,
      matchedConcepts,
      matchedQuotes,
      detail,
    };

    const prev = bestByPair.get(pairKey);
    if (!prev || candidate.contentScore > prev.contentScore || (candidate.contentScore === prev.contentScore && candidate.gapDays < prev.gapDays)) {
      bestByPair.set(pairKey, candidate);
    }
  };

  if (enriched.length <= 40) {
    for (let i = 0; i < enriched.length; i += 1) {
      const earlier = enriched[i];
      for (let j = i + 1; j < enriched.length; j += 1) {
        const later = enriched[j];
        if (later.ts - earlier.ts > windowMs) break;
        evaluatePair(earlier, later);
      }
    }
  } else {
    const visitedPairs = new Set();
    for (const [token, indices] of tokenPostings.entries()) {
      if (indices.length < 2) continue;
      if (token !== '__has_quotes__' && indices.length > dfCap) continue;
      for (let a = 0; a < indices.length; a += 1) {
        const i = indices[a];
        const earlier = enriched[i];
        for (let b = a + 1; b < indices.length; b += 1) {
          const j = indices[b];
          const later = enriched[j];
          if (later.ts - earlier.ts > windowMs) break;
          const idxKey = i * enriched.length + j;
          if (visitedPairs.has(idxKey)) continue;
          visitedPairs.add(idxKey);
          evaluatePair(earlier, later);
        }
      }
    }
  }

  const signals = [...bestByPair.values()].sort((a, b) => b.contentScore - a.contentScore || a.gapDays - b.gapDays);
  return { signals, pairMap: bestByPair };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Weight Calibration & High-Confidence Auto-Merge Guard (§4.4, §8, §10 P2)
// ═══════════════════════════════════════════════════════════════════════════

const CALIBRATABLE_SIGNAL_KEYS = Object.freeze(Object.keys(DEFAULT_SIGNAL_WEIGHTS));

const SIGNAL_SAFETY_BOUNDS = Object.freeze({
  phone_match: { min: 2, max: 14 },
  signature_or_email_match: { min: 2, max: 12 },
  name_exact: { min: 0.5, max: 8 },
  name_pinyin_or_bilingual: { min: 0.25, max: 6 },
  name_same_surname: { min: -2, max: 3 },
  name_mismatch: { min: -10, max: -1 },
  company_match: { min: 0.5, max: 8 },
  company_conflict: { min: -10, max: -0.5 },
  company_conflict_non_overlapping: { min: -6, max: -0.25 },
  title_match: { min: -1, max: 5 },
  same_project_or_thread: { min: -1, max: 5 },
  content_continuity: { min: 0.25, max: 6 },
  co_participant_interaction: { min: -12, max: -4 },
});

function sigmoid(z) {
  if (z >= 35) return 1;
  if (z <= -35) return 0;
  return 1 / (1 + Math.exp(-z));
}

/**
 * §4.4 P2 Regularized Logistic Regression Weight Calibration (pure JS, zero dependencies).
 * Learns calibrated signal weights from historical confirmed ('same') and rejected ('different') decisions,
 * anchored via L2 prior regularization to DEFAULT_SIGNAL_WEIGHTS.
 * Requires `minSamples` before overriding defaults.
 */
export function calibrateScoringWeights(
  storeOrSamples,
  {
    minSamples = 50,
    iterations = 400,
    learningRate = 1.5,
    l2Lambda = 0.02,
    temperatureScale = 0.25,
    initialBias = -6.0,
    baseWeights = DEFAULT_SIGNAL_WEIGHTS,
  } = {},
) {
  const { dataset, decisionStats } = collectIdentityCalibrationData(storeOrSamples, minSamples);
  const { sampleCount, positiveCount, negativeCount } = decisionStats;
  const priorWeights = { ...DEFAULT_SIGNAL_WEIGHTS, ...baseWeights };

  if (sampleCount < decisionStats.minSamples || positiveCount === 0 || negativeCount === 0) {
    return {
      calibrated: false,
      reason: sampleCount < decisionStats.minSamples ? 'insufficient_samples' : 'single_class_history',
      ...decisionStats,
      decisionStats,
      weights: { ...priorWeights },
      defaultWeights: { ...priorWeights },
      trainingMetrics: null,
    };
  }

  // Initialize weights at prior (DEFAULT_SIGNAL_WEIGHTS)
  const w = { ...priorWeights };
  let bias = Number(initialBias);
  const scale = Number(temperatureScale) || 0.25;

  const computeLogLoss = (weightsObj, bVal) => {
    let sum = 0;
    for (const { y, x } of dataset) {
      let linear = bVal;
      for (const k of Object.keys(x)) {
        linear += (weightsObj[k] ?? 0) * x[k];
      }
      const p = Math.min(1 - 1e-12, Math.max(1e-12, sigmoid(scale * linear)));
      sum += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    }
    return sum / sampleCount;
  };

  const initialLogLoss = computeLogLoss(w, bias);

  for (let iter = 0; iter < iterations; iter += 1) {
    const gradW = {};
    for (const k of CALIBRATABLE_SIGNAL_KEYS) gradW[k] = 0;
    let gradB = 0;

    for (const { y, x } of dataset) {
      let linear = bias;
      for (const k of Object.keys(x)) {
        linear += (w[k] ?? 0) * x[k];
      }
      const p = sigmoid(scale * linear);
      const err = (p - y) * scale;
      gradB += err;
      for (const k of Object.keys(x)) {
        gradW[k] += err * x[k];
      }
    }

    const lr = learningRate / (1 + 0.002 * iter);
    for (const k of CALIBRATABLE_SIGNAL_KEYS) {
      const regGrad = l2Lambda * (w[k] - priorWeights[k]);
      const step = (gradW[k] / sampleCount) + regGrad;
      let next = w[k] - lr * step;
      const bounds = SIGNAL_SAFETY_BOUNDS[k];
      if (bounds) {
        next = Math.min(bounds.max, Math.max(bounds.min, next));
      }
      w[k] = next;
    }
    bias -= lr * (gradB / sampleCount);
  }

  const finalLogLoss = computeLogLoss(w, bias);

  let correct = 0;
  let calTp = 0;
  let calFp = 0;
  for (const { y, x } of dataset) {
    let linear = bias;
    for (const k of Object.keys(x)) {
      linear += (w[k] ?? 0) * x[k];
    }
    const pred = sigmoid(scale * linear) >= 0.5 ? 1 : 0;
    if (pred === y) correct += 1;
    if (pred === 1 && y === 1) calTp += 1;
    if (pred === 1 && y === 0) calFp += 1;
  }

  const roundedWeights = {};
  for (const k of CALIBRATABLE_SIGNAL_KEYS) {
    const { min, max } = SIGNAL_SAFETY_BOUNDS[k];
    roundedWeights[k] = Number(Math.max(min, Math.min(max, w[k])).toFixed(3));
  }

  return {
    calibrated: true,
    reason: null,
    ...decisionStats,
    decisionStats,
    weights: roundedWeights,
    defaultWeights: { ...priorWeights },
    trainingMetrics: {
      initialLogLoss: Number(initialLogLoss.toFixed(6)),
      finalLogLoss: Number(finalLogLoss.toFixed(6)),
      accuracy: Number((correct / sampleCount).toFixed(4)),
      calibratedPrecision: calTp + calFp > 0 ? Number((calTp / (calTp + calFp)).toFixed(6)) : 0,
      iterations,
      bias: Number(bias.toFixed(4)),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. Async P2 Orchestrator (Convenience wrapper around matcher.mjs)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * End-to-end async P2 recompute helper:
 *  1. Detects cross-channel content continuity signals
 *  2. Optionally calibrates weights from decision history
 *  3. Runs async mid-zone LLM evaluation on mid-zone candidate pairs (strictly bounded, never auto-merging)
 *  4. Feeds calibrated weights, continuity pairs, mid-zone verdicts, and optional auto-merge guard
 *     into synchronous `recomputeIdentitySuggestions`.
 */
export async function recomputeIdentitySuggestionsWithP2(
  store,
  {
    weeklyCap = 5,
    minScore = 6,
    pinyinMap = null,
    nowMs = Date.now(),
    windowDays = 14,
    enableContentContinuity = true,
    enableWeightCalibration = false,
    calibrationOptions = {},
    provider = null,
    outboundPolicy = null,
    midZoneRange = DEFAULT_MID_ZONE_RANGE,
    highConfidenceAutoMerge = null,
    maxMidZonePairs = 12,
  } = {},
) {
  const continuity = enableContentContinuity
    ? detectContentContinuitySignals(store, { windowDays })
    : { signals: [], pairMap: new Map() };

  const calibration = enableWeightCalibration
    ? calibrateScoringWeights(store, calibrationOptions)
    : null;

  const activeWeights = calibration?.calibrated ? calibration.weights : null;
  const sharedScoringState = loadIdentityScoringState(store, pinyinMap);

  // Probe pass (read-only) to discover mid-zone candidate pairs when a provider is configured
  const midZoneResults = new Map();
  if (provider) {
    const probed = [];
    recomputeIdentitySuggestions(store, {
      weeklyCap: 0, // Do not insert new links during probe
      minScore: 9999,
      pinyinMap,
      nowMs,
      weights: activeWeights,
      continuityPairs: continuity.pairMap,
      midZoneRange,
      scoringState: sharedScoringState,
      midZoneJudge: ({ pairKey, profA, profB, scored }) => {
        probed.push({ pairKey, profA, profB, scored });
        return null;
      },
    });

    const cappedProbed = probed
      .sort((a, b) => Math.abs((b.scored?.score ?? 0) - minScore) - Math.abs((a.scored?.score ?? 0) - minScore))
      .reverse()
      .slice(0, Math.max(1, Number(maxMidZonePairs) || 12));

    const verdicts = await mapWithConcurrency(cappedProbed, 3, async (item) => {
      const verdict = await evaluateMidZonePairWithModel({
        store,
        identityIdA: item.profA.identity.id,
        identityIdB: item.profB.identity.id,
        baseScore: item.scored.score,
        breakdown: item.scored.breakdown,
        midZoneRange,
        outboundPolicy,
        provider,
      });
      return { pairKey: item.pairKey, verdict };
    });

    for (const { pairKey, verdict } of verdicts) {
      if (!verdict.skipped) {
        midZoneResults.set(pairKey, verdict);
      }
    }
  }

  const autoMergeConfig = highConfidenceAutoMerge?.adminEnabled === true
    ? { ...highConfidenceAutoMerge, calibrationMinSamples: calibrationOptions.minSamples }
    : null;

  const result = recomputeIdentitySuggestions(store, {
    weeklyCap,
    minScore,
    pinyinMap,
    nowMs,
    weights: activeWeights,
    continuityPairs: continuity.pairMap,
    midZoneRange,
    midZoneJudge: midZoneResults.size > 0 ? midZoneResults : null,
    highConfidenceAutoMerge: autoMergeConfig,
    scoringState: sharedScoringState,
  });

  return {
    ...result,
    continuitySignals: continuity.signals,
    calibration,
    midZoneEvaluations: Object.fromEntries(midZoneResults.entries()),
  };
}
