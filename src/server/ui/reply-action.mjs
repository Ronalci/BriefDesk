const REPLYABLE_CHANNELS = new Set(['email', 'msgraph', 'feishu', 'dingtalk', 'wecom']);
const AWAITING_REPLY_STATUS = /^(?:awaiting_reply|pending_reply|needs_reply|waiting_for_reply|待回复|待我回复)$/iu;
const REPLY_STATUS_CHECK = /(?:确认|核对|核实|检查|查明)[^，。；;]{0,16}(?:是否|有没有)[^，。；;]{0,8}(?:回复|答复|回信)/gu;
const REPLY_STATUS_UNKNOWN = /回复状态(?:待确认|不明|未知)?/gu;
const NO_REPLY_INTENT = /(?:无需|不需要|不必|暂不|先不|不要)[^，。；;]{0,10}(?:回复|答复|回信)/u;
const REPLY_INTENT = /(?:回复|答复|回信|草拟[^，。；;]{0,16}(?:回复|答复)|draft(?:ing)?\s+(?:a\s+)?(?:reply|response)|reply to|respond to)/iu;

export function hasReplyIntent(item) {
  const candidate = item?.candidate || {};
  if (AWAITING_REPLY_STATUS.test(String(candidate.replyStatus || '').trim())) return true;

  const actionText = [candidate.nextStep, candidate.recommendation]
    .filter((value) => typeof value === 'string' && value.trim())
    .join(' ')
    .trim();
  if (!actionText) return false;

  const replyDirective = actionText
    .replace(REPLY_STATUS_CHECK, '')
    .replace(REPLY_STATUS_UNKNOWN, '')
    .trim();
  if (!replyDirective || NO_REPLY_INTENT.test(replyDirective)) return false;
  return REPLY_INTENT.test(replyDirective);
}

export function isAuthorizedReplySource(evidence) {
  return Boolean(
    evidence &&
    evidence.authorized !== false &&
    evidence.availability !== 'unauthorized' &&
    evidence.availability !== 'missing' &&
    REPLYABLE_CHANNELS.has(evidence.channel),
  );
}

export function shouldOfferReplyDraft(item) {
  if (!item || item.status !== 'published' || !hasReplyIntent(item)) return false;
  const evidenceList = Array.isArray(item.evidence) ? item.evidence : [];
  return evidenceList.some(isAuthorizedReplySource);
}

export function hasReusableSavedDraft(item) {
  return Boolean(item?.draft?.content && !item.draft.redacted);
}
