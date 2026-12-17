import { createHash } from 'node:crypto';
import { readEvidenceFile } from '../db/vault.mjs';

const DEFAULT_API_ORIGIN = 'https://open.feishu.cn';
const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const AUTH_ERROR_CODES = new Set([99991661, 99991663, 99991664, 99991668, 99991671]);
const RETRY_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function makeNotifierError(code, message, statusCode = 400) {
  const err = new Error(message || code);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Derive a deterministic 32-character lowercase hexadecimal uuid for Feishu IM deduplication.
 */
export function derivePlatformUuid(idempotencyKey) {
  const key = String(idempotencyKey || '').trim();
  if (!key) throw makeNotifierError('idempotency_key_required', 'idempotencyKey is required', 400);
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32);
}

export function buildInstanceWorkItemUrl(instanceBaseUrl, workItemId = null) {
  const rawBase = String(instanceBaseUrl || 'https://briefdesk.local').trim() || 'https://briefdesk.local';
  const cleanBase = rawBase.replace(/\/+$/, '');
  if (!workItemId) return `${cleanBase}/`;
  return `${cleanBase}/?workItem=${encodeURIComponent(String(workItemId))}`;
}

function normalizeStringSet(input) {
  if (input === undefined || input === null) return null;
  if (input instanceof Set) return new Set([...input].map((v) => String(v ?? '').trim()).filter(Boolean));
  if (Array.isArray(input)) return new Set(input.map((v) => String(v ?? '').trim()).filter(Boolean));
  if (typeof input === 'string') {
    return new Set(
      input
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    );
  }
  return null;
}

export function intersectAllowSets(baseSet, overrideSet) {
  if (baseSet === null && overrideSet === null) return null;
  if (baseSet === null) return new Set(overrideSet);
  if (overrideSet === null) return new Set(baseSet);
  return new Set([...baseSet].filter((item) => overrideSet.has(item)));
}

function safeParseJson(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function truncateText(text, maxLen) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length <= maxLen) return normalized;
  if (maxLen <= 1) return normalized.slice(0, maxLen);
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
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
  for (const token of raw.match(/[A-Z0-9_]{8,}/g) || []) {
    outSet.add(token);
  }
}

function redactBlockedFragments(text, blockedFragments, fallback = '') {
  let result = String(text || '');
  const sorted = [...blockedFragments].sort((a, b) => b.length - a.length);
  let redactedAny = false;
  for (const fragment of sorted) {
    if (fragment && result.includes(fragment)) {
      result = result.split(fragment).join('');
      redactedAny = true;
    }
  }
  result = result.replace(/\s+/g, ' ').replace(/^[，,、；;：:\s]+|[，,、；;：:\s]+$/g, '').trim();
  if (!result || (redactedAny && result.length < 4)) {
    return fallback;
  }
  return redactedAny && fallback ? `${result}（部分受限内容已过滤）` : result;
}

function isUnknownOutcomeError(error) {
  if (!error) return false;
  if (error.uncertain === true) return true;
  if (error.definiteFailure === true) return false;

  const name = String(error.name || '');
  if (name === 'AbortError' || name === 'TimeoutError') return true;

  const code = String(error.code || '').toUpperCase();
  if (RETRY_NETWORK_CODES.has(code)) return true;

  const status = Number(error.status ?? error.statusCode ?? 0);
  if (status === 408 || status >= 500) return true;
  if (status >= 400 && status < 500) return false;

  const msg = String(error.message || '').toLowerCase();
  if (
    /timeout|timed out|abort|etimedout|econnreset|econnrefused|epipe|enotfound|socket|hang up|fetch failed|network|bad gateway|gateway timeout/.test(
      msg,
    )
  ) {
    return true;
  }
  return false;
}

const STATUS_LABELS = Object.freeze({
  published: '待处理',
  pending_verification: '待核实',
  stale: '需重算',
  completed: '已完成',
  muted: '已静音',
});

export function createFeishuNotifier({
  store,
  appId = null,
  appSecret = null,
  tenantAccessToken: staticAccessToken = null,
  apiOrigin = DEFAULT_API_ORIGIN,
  instanceBaseUrl = 'https://briefdesk.local',
  approvedOpenIds = null,
  defaultRecipientOpenId = null,
  allowedScopes = null,
  allowedConnectionIds = null,
  sendFeishuMessage = null,
  fetchRequest = fetch,
  requestTimeoutMs = 5_000,
  dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
  maxPreviewLength = 120,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('store is required');

  const approvedSet = normalizeStringSet(approvedOpenIds);
  const defaultScopesSet = normalizeStringSet(allowedScopes);
  const defaultConnSet = normalizeStringSet(allowedConnectionIds);

  let cachedToken = staticAccessToken
    ? { value: staticAccessToken, expiresAt: Infinity }
    : null;
  let pendingTokenPromise = null;

  async function fetchTenantAccessToken(forceRefresh = false) {
    if (staticAccessToken && !forceRefresh) return staticAccessToken;
    const nowMs = now();
    if (!forceRefresh && cachedToken && cachedToken.expiresAt - nowMs >= 60_000) {
      return cachedToken.value;
    }
    if (!appId || !appSecret) {
      throw makeNotifierError(
        'feishu_notifier_credentials_missing',
        'Feishu notifier requires independent appId and appSecret or sendFeishuMessage',
        503,
      );
    }
    if (!pendingTokenPromise) {
      const tokenUrl = new URL('/open-apis/auth/v3/tenant_access_token/internal', apiOrigin);
      pendingTokenPromise = fetchRequest(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
        .then(async (res) => {
          let data = null;
          try {
            data = await res.json();
          } catch {
            data = null;
          }
          if (!res.ok || !data || Number(data.code) !== 0 || !data.tenant_access_token) {
            const err = makeNotifierError(
              'feishu_auth_failed',
              `飞书通知令牌获取失败: HTTP ${res.status}${data?.code !== undefined ? ` (code ${data.code})` : ''}`,
              res.status >= 500 ? 502 : 401,
            );
            err.definiteFailure = res.status < 500;
            throw err;
          }
          const expireSec = Number(data.expire) || 7200;
          cachedToken = {
            value: data.tenant_access_token,
            expiresAt: now() + expireSec * 1000,
          };
          return cachedToken.value;
        })
        .finally(() => {
          pendingTokenPromise = null;
        });
    }
    return pendingTokenPromise;
  }

  async function buildScopeFilteredContent({
    workItemId = null,
    digestWorkItemIds = null,
    title = null,
    bodyPreview = null,
    allowedSourceIds = null,
    allowedScopes: overrideScopes = null,
    allowedConnectionIds: overrideConns = null,
    instanceBaseUrl: overrideBaseUrl = null,
    strictMixedRedaction = false,
  }) {
    const baseUrl = overrideBaseUrl || instanceBaseUrl;
    const instanceUrl = buildInstanceWorkItemUrl(baseUrl, workItemId);
    // Strictly intersect instance notifier defaults with per-call overrides; empty set = deny-all
    const scopesSet = intersectAllowSets(defaultScopesSet, normalizeStringSet(overrideScopes));
    const connsSet = intersectAllowSets(defaultConnSet, normalizeStringSet(overrideConns));
    const sourceIdsSet = normalizeStringSet(allowedSourceIds);

    let workItem = null;
    const blockedFragments = new Set();
    let totalEvidence = 0;
    let authorizedEvidence = 0;
    let blockedEvidence = 0;

    async function evaluateSourceRow(row, { countTowardWorkItem = true } = {}) {
      const isRevoked =
        !row ||
        row.connection_status === 'revoked' ||
        row.allowed_scope === 'revoked' ||
        Boolean(row.retracted);
      // Restricted/confidential scopes can NEVER be unlocked unless instance notifier defaults explicitly allow them
      const isRestricted =
        Boolean(row) &&
        (row.allowed_scope === 'restricted' || row.allowed_scope === 'confidential') &&
        (!defaultScopesSet || !defaultScopesSet.has(row.allowed_scope) || (scopesSet && !scopesSet.has(row.allowed_scope)));
      const outOfScope = Boolean(scopesSet && (!row || !scopesSet.has(row.allowed_scope)));
      const outOfSourceAllowlist = Boolean(sourceIdsSet && (!row || !sourceIdsSet.has(row.source_version_id)));
      const outOfConnAllowlist = Boolean(connsSet && (!row || !connsSet.has(row.connection_id)));

      const authorized =
        !isRevoked && !isRestricted && !outOfScope && !outOfSourceAllowlist && !outOfConnAllowlist;

      if (authorized) {
        if (countTowardWorkItem) authorizedEvidence += 1;
        return true;
      }

      if (countTowardWorkItem) blockedEvidence += 1;
      collectBlockedTokens(row?.quote, blockedFragments);
      if (row?.file_path) {
        try {
          const vaultData = await readEvidenceFile(store.vaultDir, row.file_path, row.content_hash);
          collectBlockedTokens(vaultData?.text, blockedFragments);
          collectBlockedTokens(vaultData?.metadata?.subject, blockedFragments);
        } catch {
          // ignore unreadable/missing file when collecting scrub tokens
        }
      }
      return false;
    }

    const svLookupStmt = store.db.prepare(
      `SELECT sv.id AS source_version_id, sv.connection_id, sv.file_path, sv.content_hash,
              sv.allowed_scope, sv.retracted, c.status AS connection_status
       FROM source_version sv
       JOIN connection c ON c.id = sv.connection_id
       WHERE sv.id = ?`,
    );

    const evidenceByWorkItemStmt = store.db.prepare(
      `SELECT e.id AS evidence_id, e.quote,
              sv.id AS source_version_id, sv.connection_id, sv.file_path, sv.content_hash,
              sv.allowed_scope, sv.retracted,
              c.status AS connection_status
       FROM evidence e
       JOIN source_version sv ON sv.id = e.source_version_id
       JOIN connection c ON c.id = sv.connection_id
       WHERE e.work_item_id = ?`,
    );
    const latestRunByWorkItemStmt = store.db.prepare(
      `SELECT evidence_versions_json, allowed_source_ids_json
       FROM judgment_run
       WHERE work_item_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    );

    async function inspectWorkItemSources(targetWorkItemId, { countTowardPrimary = true } = {}) {
      const evidenceRows = evidenceByWorkItemStmt.all(targetWorkItemId);

      const seenSvIds = new Set();
      if (countTowardPrimary) totalEvidence = evidenceRows.length;

      for (const row of evidenceRows) {
        seenSvIds.add(row.source_version_id);
        await evaluateSourceRow(row, { countTowardWorkItem: countTowardPrimary });
      }

      // Also inspect latest judgment_run inputs (even if omitted from final evidence citations)
      const latestRun = latestRunByWorkItemStmt.get(targetWorkItemId);

      if (latestRun) {
        const runIds = new Set();
        for (const ev of safeParseJson(latestRun.evidence_versions_json, []) || []) {
          if (ev?.id) runIds.add(String(ev.id));
        }
        for (const sid of safeParseJson(latestRun.allowed_source_ids_json, []) || []) {
          if (sid) runIds.add(String(sid));
        }
        for (const svId of runIds) {
          if (seenSvIds.has(svId)) continue;
          seenSvIds.add(svId);
          const svRow = svLookupStmt.get(svId);
          const ok = await evaluateSourceRow(svRow, { countTowardWorkItem: false });
          if (!ok && countTowardPrimary) {
            blockedEvidence += 1;
          }
        }
      }
    }

    if (workItemId) {
      workItem = store.db
        .prepare(
          `SELECT wi.*, p.display_name AS person_name
           FROM work_item wi
           LEFT JOIN person p ON p.id = wi.person_id
           WHERE wi.id = ?`,
        )
        .get(workItemId);
      if (!workItem) {
        throw makeNotifierError('work_item_not_found', `Work item not found: ${workItemId}`, 404);
      }

      await inspectWorkItemSources(workItemId, { countTowardPrimary: true });
    } else if (Array.isArray(digestWorkItemIds) && digestWorkItemIds.length > 0) {
      for (const wiId of digestWorkItemIds) {
        await inspectWorkItemSources(wiId, { countTowardPrimary: false });
      }
    }

    const candidate = workItem?.candidate_json ? safeParseJson(workItem.candidate_json, null) : null;
    const allSourcesBlocked = Boolean(workItem && totalEvidence > 0 && authorizedEvidence === 0);
    const suppressDerivedForMixed = Boolean(workItem && strictMixedRedaction && blockedEvidence > 0);

    let rawTitle = title != null ? String(title) : workItem?.title || 'BriefDesk 提醒';
    let rawPreview;
    if (suppressDerivedForMixed) {
      rawTitle = 'BriefDesk 提醒：有事项待核实';
      rawPreview = '该事项涉及未授权或受限来源，请打开私有实例完成鉴权后查看。';
    } else if (allSourcesBlocked) {
      rawTitle = workItem?.person_name
        ? `BriefDesk 提醒：${workItem.person_name} 相关事项待核实`
        : 'BriefDesk 提醒：有事项待核实';
      rawPreview = '该事项涉及未授权或已撤权来源，请打开私有实例完成鉴权后查看。';
    } else if (bodyPreview != null) {
      rawPreview = String(bodyPreview);
    } else if (workItem) {
      const statusLabel = STATUS_LABELS[workItem.status] || workItem.status;
      const hint = candidate?.nextStep || workItem.summary || '请前往私有实例查看详情。';
      rawPreview = `${statusLabel} · ${hint}`;
    } else {
      rawPreview = '请前往 BriefDesk 私有实例查看详情。';
    }

    const sanitizedTitle = truncateText(
      redactBlockedFragments(rawTitle, blockedFragments, 'BriefDesk 提醒：有事项待核实'),
      80,
    );
    const sanitizedPreview = truncateText(
      redactBlockedFragments(
        rawPreview,
        blockedFragments,
        '受限内容已过滤，请打开私有实例完成鉴权后查看详情。',
      ),
      maxPreviewLength,
    );

    const lines = [
      `【BriefDesk 提醒】${sanitizedTitle}`,
      sanitizedPreview,
      `查看详情：${instanceUrl}`,
    ].filter(Boolean);

    return {
      title: sanitizedTitle,
      bodyPreview: sanitizedPreview,
      instanceUrl,
      messageText: lines.join('\n'),
      scopeSummary: {
        totalEvidence,
        authorizedEvidence,
        blockedEvidence,
        allSourcesBlocked,
        redactedBlockedFragments: blockedFragments.size > 0 || suppressDerivedForMixed,
      },
    };
  }

  async function dispatchToFeishu({
    recipientOpenId,
    platformUuid,
    filtered,
    workItemId,
    idempotencyKey,
    ruleKey,
  }) {
    const endpointPath = '/open-apis/im/v1/messages?receive_id_type=open_id';
    const url = new URL(endpointPath, apiOrigin).toString();
    const requestPayload = {
      receive_id: recipientOpenId,
      msg_type: 'text',
      content: JSON.stringify({ text: filtered.messageText }),
      uuid: platformUuid,
    };

    if (typeof sendFeishuMessage === 'function') {
      try {
        const res = await sendFeishuMessage({
          url,
          receiveId: recipientOpenId,
          receiveIdType: 'open_id',
          msgType: 'text',
          content: requestPayload.content,
          text: filtered.messageText,
          uuid: platformUuid,
          payload: requestPayload,
          title: filtered.title,
          bodyPreview: filtered.bodyPreview,
          instanceUrl: filtered.instanceUrl,
          workItemId,
          idempotencyKey,
          ruleKey,
        });
        const msgId = res?.data?.message_id || res?.message_id || res?.messageId || null;
        if (res && res.ok === false) {
          const err = new Error(res.error || 'feishu_send_rejected');
          err.status = res.status;
          err.code = res.code;
          err.uncertain = Boolean(res.uncertain);
          err.definiteFailure = res.definiteFailure ?? (!res.uncertain && Number(res.status || 400) < 500);
          throw err;
        }
        if (!msgId) {
          const err = new Error('feishu_missing_message_id');
          err.uncertain = true;
          throw err;
        }
        return { ok: true, status: 'delivered', platformMessageId: String(msgId), error: null };
      } catch (error) {
        const isUnknown = isUnknownOutcomeError(error);
        return {
          ok: false,
          status: isUnknown ? 'unknown' : 'failed',
          platformMessageId: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
      let accessToken;
      try {
        accessToken = await fetchTenantAccessToken(authAttempt > 0);
      } catch (authErr) {
        return {
          ok: false,
          status: 'failed',
          platformMessageId: null,
          error: authErr instanceof Error ? authErr.message : String(authErr),
        };
      }

      let response;
      try {
        response = await fetchRequest(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(requestPayload),
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (networkErr) {
        return {
          ok: false,
          status: 'unknown',
          platformMessageId: null,
          error: networkErr instanceof Error ? networkErr.message : String(networkErr),
        };
      }

      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }

      const apiCode = parsed && parsed.code !== undefined ? Number(parsed.code) : null;
      const tokenExpired =
        response.status === 401 || (apiCode !== null && AUTH_ERROR_CODES.has(apiCode));
      if (tokenExpired && authAttempt === 0) {
        cachedToken = null;
        continue;
      }

      if (response.status === 408 || response.status >= 500) {
        return {
          ok: false,
          status: 'unknown',
          platformMessageId: null,
          error: `飞书通知超时或网关未知状态: HTTP ${response.status}${apiCode !== null ? ` (code ${apiCode})` : ''}`,
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          status: 'failed',
          platformMessageId: null,
          error: `飞书通知拒绝: HTTP ${response.status}${apiCode !== null ? ` (code ${apiCode})` : ''}`,
        };
      }

      if (!parsed) {
        return {
          ok: false,
          status: 'unknown',
          platformMessageId: null,
          error: '飞书通知响应解析失败，投递结果未知',
        };
      }

      if (Number(parsed.code) !== 0) {
        return {
          ok: false,
          status: 'failed',
          platformMessageId: null,
          error: `飞书业务拒绝: code ${parsed.code}${parsed.msg ? ` (${parsed.msg})` : ''}`,
        };
      }

      const msgId = parsed.data?.message_id || parsed.message_id || null;
      if (!msgId) {
        return {
          ok: false,
          status: 'unknown',
          platformMessageId: null,
          error: '飞书未返回 message_id，投递结果未知',
        };
      }

      return {
        ok: true,
        status: 'delivered',
        platformMessageId: String(msgId),
        error: null,
      };
    }

    return {
      ok: false,
      status: 'failed',
      platformMessageId: null,
      error: '飞书通知鉴权重试后仍失败',
    };
  }

  async function send({
    idempotencyKey,
    recipientOpenId = defaultRecipientOpenId,
    workItemId = null,
    digestWorkItemIds = null,
    onClaim = null,
    ruleKey = 'manual',
    title = null,
    bodyPreview = null,
    instanceBaseUrl: overrideBaseUrl = null,
    allowedSourceIds = null,
    allowedScopes: overrideScopes = null,
    allowedConnectionIds: overrideConns = null,
    allowOutsideDedupeWindow = false,
    strictMixedRedaction = false,
    nowMs = now(),
  } = {}) {
    const normKey = String(idempotencyKey || '').trim();
    if (!normKey) {
      throw makeNotifierError('idempotency_key_required', 'idempotencyKey is required', 400);
    }

    const normOpenId = String(recipientOpenId || '').trim();
    if (!normOpenId) {
      throw makeNotifierError('recipient_open_id_required', 'recipientOpenId is required', 400);
    }

    if (approvedSet && !approvedSet.has(normOpenId)) {
      throw makeNotifierError(
        'recipient_not_approved',
        `收件人 open_id (${normOpenId}) 未在批准绑定名单内`,
        403,
      );
    }

    const platformUuid = derivePlatformUuid(normKey);
    const filtered = await buildScopeFilteredContent({
      workItemId,
      digestWorkItemIds,
      title,
      bodyPreview,
      allowedSourceIds,
      allowedScopes: overrideScopes,
      allowedConnectionIds: overrideConns,
      instanceBaseUrl: overrideBaseUrl,
      strictMixedRedaction,
    });

    const prep = store.prepareNotificationDelivery({
      idempotencyKey: normKey,
      platformUuid,
      channel: 'feishu',
      recipientOpenId: normOpenId,
      workItemId,
      ruleKey,
      title: filtered.title,
      bodyPreview: filtered.bodyPreview,
      instanceUrl: filtered.instanceUrl,
      dedupeWindowMs,
      allowOutsideDedupeWindow,
      inFlightTimeoutMs: Math.max(requestTimeoutMs * 2, 30_000),
      claim: true,
      onClaim,
      nowMs,
    });

    if (prep.idempotentReplay || (!prep.shouldSend && prep.record?.status === 'delivered')) {
      return {
        ok: true,
        status: 'delivered',
        delivered: true,
        idempotentReplay: true,
        delivery: prep.record,
        scopeSummary: filtered.scopeSummary,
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
        scopeSummary: filtered.scopeSummary,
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
        scopeSummary: filtered.scopeSummary,
      };
    }

    if (!prep.claimed) {
      store.beginNotificationAttempt({ idempotencyKey: normKey, nowMs });
    }

    const dispatchRes = await dispatchToFeishu({
      recipientOpenId: normOpenId,
      platformUuid: prep.record.platformUuid,
      filtered,
      workItemId,
      idempotencyKey: normKey,
      ruleKey,
    });

    const finalRecord = store.finalizeNotificationDelivery({
      idempotencyKey: normKey,
      status: dispatchRes.status,
      platformMessageId: dispatchRes.platformMessageId,
      lastError: dispatchRes.error,
      nowMs: Math.max(nowMs, now()),
    });

    const effectiveStatus = finalRecord?.status || dispatchRes.status;
    return {
      ok: effectiveStatus === 'delivered',
      status: effectiveStatus,
      delivered: effectiveStatus === 'delivered',
      uncertain: effectiveStatus === 'unknown',
      idempotentReplay: false,
      error: effectiveStatus === 'delivered' ? null : dispatchRes.error,
      delivery: finalRecord,
      scopeSummary: filtered.scopeSummary,
    };
  }

  return {
    send,
    buildScopeFilteredContent,
    derivePlatformUuid,
    isRecipientApproved: (openId) => (!approvedSet ? Boolean(openId) : approvedSet.has(String(openId || '').trim())),
    getApprovedOpenIds: () => (approvedSet ? [...approvedSet] : null),
    getPolicy: () => ({
      approvedOpenIds: approvedSet ? [...approvedSet] : null,
      allowedScopes: defaultScopesSet ? [...defaultScopesSet] : null,
      allowedConnectionIds: defaultConnSet ? [...defaultConnSet] : null,
    }),
  };
}
