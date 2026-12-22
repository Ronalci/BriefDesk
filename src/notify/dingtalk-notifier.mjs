import { dingtalkClient } from '../dingtalk.mjs';
import {
  buildInstanceWorkItemUrl,
  derivePlatformUuid,
  intersectAllowSets,
} from './feishu-notifier.mjs';

const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

function makeNotifierError(code, message, statusCode = 400) {
  const err = new Error(message || code);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function normalizeStringSet(input) {
  if (input === undefined || input === null) return null;
  if (input instanceof Set) return new Set([...input].map((v) => String(v ?? '').trim()).filter(Boolean));
  if (Array.isArray(input)) return new Set(input.map((v) => String(v ?? '').trim()).filter(Boolean));
  if (typeof input === 'string') {
    return new Set(input.split(',').map((v) => v.trim()).filter(Boolean));
  }
  return null;
}

function truncateText(text, maxLen) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length <= maxLen) return normalized;
  if (maxLen <= 1) return normalized.slice(0, maxLen);
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Read-only-safe DingTalk private DM notifier (matching FeishuNotifier's exact governance contract).
 * Delivers concise daily brief summaries & reminders via DingTalk oToMessages/batchSend with a
 * deep link back to the user's private BriefDesk instance.
 */
export function createDingTalkNotifier({
  store,
  clientId,
  clientSecret,
  robotCode = clientId,
  apiOrigin = 'https://api.dingtalk.com',
  instanceBaseUrl = 'https://briefdesk.local',
  approvedUserIds = null,
  defaultRecipientUserId = null,
  allowedScopes = null,
  allowedConnectionIds = null,
  dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
  requestTimeoutMs = 8_000,
  fetchRequest = fetch,
  client = null,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('store is required');

  const approvedSet = normalizeStringSet(approvedUserIds);
  const defaultScopesSet = normalizeStringSet(allowedScopes);
  const defaultConnSet = normalizeStringSet(allowedConnectionIds);
  const resolvedClient =
    client ||
    dingtalkClient({
      clientId,
      clientSecret,
      apiOrigin,
      fetchRequest,
      requestTimeoutMs,
      now,
    });

  async function send({
    idempotencyKey,
    recipientOpenId = defaultRecipientUserId,
    recipientUserId = recipientOpenId,
    workItemId = null,
    ruleKey = null,
    title,
    bodyPreview = '',
    allowedScopes: overrideScopes = null,
    allowedConnectionIds: overrideConns = null,
    instanceBaseUrl: overrideBaseUrl = instanceBaseUrl,
    allowOutsideDedupeWindow = false,
    onClaim = null,
    nowMs = now(),
  } = {}) {
    const normKey = String(idempotencyKey || '').trim();
    if (!normKey) {
      throw makeNotifierError('idempotency_key_required', 'idempotencyKey is required', 400);
    }

    const normUserId = String(recipientUserId || '').trim();
    if (!normUserId) {
      throw makeNotifierError('recipient_user_id_required', 'recipientUserId is required', 400);
    }

    if (approvedSet && !approvedSet.has(normUserId)) {
      throw makeNotifierError(
        'recipient_not_approved',
        `钉钉收件人 userId (${normUserId}) 未在批准绑定名单内`,
        403,
      );
    }

    const effectiveScopes = intersectAllowSets(defaultScopesSet, normalizeStringSet(overrideScopes));
    const effectiveConns = intersectAllowSets(defaultConnSet, normalizeStringSet(overrideConns));
    const instanceUrl = buildInstanceWorkItemUrl(overrideBaseUrl, workItemId);
    const safeTitle = truncateText(title || 'BriefDesk 每日简报提醒', 120);
    const safePreview = truncateText(bodyPreview || '请在私有实例中核对原文与完整建议。', 400);
    const platformUuid = derivePlatformUuid(normKey);

    const prep = store.prepareNotificationDelivery({
      idempotencyKey: normKey,
      platformUuid,
      channel: 'dingtalk',
      recipientOpenId: normUserId,
      workItemId,
      ruleKey,
      title: safeTitle,
      bodyPreview: safePreview,
      instanceUrl,
      dedupeWindowMs,
      allowOutsideDedupeWindow,
      inFlightTimeoutMs: Math.max(requestTimeoutMs * 2, 30_000),
      claim: true,
      onClaim,
      nowMs,
    });

    const scopeSummary = {
      allowedScopes: effectiveScopes ? [...effectiveScopes] : null,
      allowedConnectionIds: effectiveConns ? [...effectiveConns] : null,
    };

    if (prep.idempotentReplay || (!prep.shouldSend && prep.record?.status === 'delivered')) {
      return {
        ok: true,
        status: 'delivered',
        delivered: true,
        idempotentReplay: true,
        delivery: prep.record,
        scopeSummary,
      };
    }

    if (prep.outsideDedupeWindow) {
      return {
        ok: false,
        status: 'unknown',
        delivered: false,
        uncertain: true,
        outsideDedupeWindow: true,
        needsManualCheck: true,
        idempotentReplay: false,
        error: 'outside_dedupe_window_manual_check_required',
        delivery: prep.record,
        scopeSummary,
      };
    }

    if (prep.inFlight || !prep.shouldSend) {
      return {
        ok: false,
        status: 'pending',
        delivered: false,
        inFlight: true,
        idempotentReplay: false,
        error: 'delivery_already_in_flight',
        delivery: prep.record,
        scopeSummary,
      };
    }

    if (!prep.claimed) {
      store.beginNotificationAttempt({ idempotencyKey: normKey, nowMs });
    }

    let status = 'failed';
    let platformMessageId = null;
    let errorMessage = null;

    try {
      const markdownText = [
        `### ${safeTitle}`,
        '',
        safePreview,
        '',
        `[在 BriefDesk 私有实例中核对原文](${instanceUrl})`,
      ].join('\n');

      const res = await resolvedClient.sendOtoMessage({
        robotCode: robotCode || clientId,
        userIds: [normUserId],
        msgKey: 'sampleMarkdown',
        msgParam: {
          title: safeTitle,
          text: markdownText,
        },
      });
      status = 'delivered';
      platformMessageId = res?.processQueryKey || platformUuid;
    } catch (error) {
      const isUncertain =
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' ||
        /timeout|timed out|socket|network/i.test(String(error?.message || ''));
      status = isUncertain ? 'unknown' : 'failed';
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const finalRecord = store.finalizeNotificationDelivery({
      idempotencyKey: normKey,
      status,
      platformMessageId,
      lastError: errorMessage,
      nowMs: Math.max(nowMs, now()),
    });

    const effectiveStatus = finalRecord?.status || status;
    return {
      ok: effectiveStatus === 'delivered',
      status: effectiveStatus,
      delivered: effectiveStatus === 'delivered',
      uncertain: effectiveStatus === 'unknown',
      idempotentReplay: false,
      error: effectiveStatus === 'delivered' ? null : errorMessage,
      delivery: finalRecord,
      scopeSummary,
    };
  }

  return {
    channel: 'dingtalk',
    send,
    derivePlatformUuid,
    isRecipientApproved: (userId) => (!approvedSet ? Boolean(userId) : approvedSet.has(String(userId || '').trim())),
    getApprovedOpenIds: () => (approvedSet ? [...approvedSet] : null),
    getPolicy: () => ({
      approvedOpenIds: approvedSet ? [...approvedSet] : null,
      allowedScopes: defaultScopesSet ? [...defaultScopesSet] : null,
      allowedConnectionIds: defaultConnSet ? [...defaultConnSet] : null,
    }),
  };
}
