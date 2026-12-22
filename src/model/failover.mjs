/**
 * Model Layer Resilience:
 *  1. Provider Failover: fast-fail on 401/403/429 (or 5xx/network outage) and fall through
 *     an ordered backup provider chain, while never silently failing over away from local
 *     Ollama/Mock or on caller AbortError cancellation.
 *  2. Utility Model Routing: route low-stakes / high-volume stages (such as per-source
 *     `extract`, classification, or dedupe) to a cheaper/faster utility model while keeping
 *     synthesis (`summarize`) and high-risk `review` on primary/review models.
 */

const FAST_FAILOVER_STATUSES = new Set([401, 403, 429]);
const FAILOVER_SERVER_STATUSES = new Set([408, 500, 502, 503, 504, 520, 522, 524, 529]);

export function classifyFailoverError(error, { callerSignal = null } = {}) {
  if (!error) {
    return { shouldFailover: false, fastFailover: false, status: null, reason: 'unknown' };
  }
  if (callerSignal?.aborted) {
    return { shouldFailover: false, fastFailover: false, status: null, reason: 'caller_aborted' };
  }

  const name = String(error.name || '');
  const code = String(error.code || error.cause?.code || '');
  const msg = String(error.message || error || '');
  const lower = msg.toLowerCase();

  // Caller-initiated AbortError (not TimeoutError) never triggers failover
  if (name === 'AbortError') {
    return { shouldFailover: false, fastFailover: false, status: null, reason: 'aborted' };
  }

  let status = Number(error.status ?? error.statusCode ?? 0) || null;
  if (!status) {
    const match = msg.match(/\bHTTP\s+(\d{3})\b/i);
    if (match) status = Number(match[1]);
  }

  if (status && FAST_FAILOVER_STATUSES.has(status)) {
    return {
      shouldFailover: true,
      fastFailover: true,
      status,
      reason: status === 429 ? 'rate_limited_429' : `auth_or_quota_${status}`,
    };
  }

  if (status && FAILOVER_SERVER_STATUSES.has(status)) {
    return {
      shouldFailover: true,
      fastFailover: false,
      status,
      reason: `upstream_http_${status}`,
    };
  }

  if (
    name === 'TimeoutError' ||
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR/.test(code) ||
    /fetch failed|timeout|timed out|socket|network|缺少.*API_KEY/i.test(lower)
  ) {
    return {
      shouldFailover: true,
      fastFailover: /缺少.*API_KEY/i.test(lower),
      status,
      reason: name === 'TimeoutError' || /timeout|timed out/i.test(lower) ? 'timeout' : 'network_or_config_error',
    };
  }

  // HTTP 400/422 bad request or schema errors should not mask caller bugs
  if (status && status >= 400 && status < 500) {
    return { shouldFailover: false, fastFailover: false, status, reason: `client_http_${status}` };
  }

  return { shouldFailover: false, fastFailover: false, status, reason: 'non_failover_error' };
}

function providerLabel(provider) {
  if (!provider) return 'unknown';
  return `${provider.name || 'unknown'}:${provider.model || 'default'}`;
}

/**
 * Wrap a primary provider with an ordered backup chain.
 *
 * Guarantees:
 *  - Local `ollama` and offline `mock` primaries NEVER silently fail over to cloud backups
 *    (preserves strict private/air-gapped data boundaries).
 *  - On 401/403/429, fast-fails over without wasting inner retry loops.
 *  - Preserves caller AbortSignal cancellation without failing over.
 *  - Tracks structured failover metrics (`getFailoverStats()`) for observability.
 */
export function createFailoverProvider({
  primary,
  backups = [],
  enabled = true,
  onFailover = null,
  now = () => Date.now(),
} = {}) {
  if (!primary || typeof primary.generate !== 'function') {
    throw new Error('createFailoverProvider requires a primary provider with generate()');
  }

  const backupList = (Array.isArray(backups) ? backups : []).filter(
    (p) => p && typeof p.generate === 'function',
  );

  // Never silently leave local-only providers (ollama / mock)
  const canFailoverPrimary =
    Boolean(enabled) &&
    backupList.length > 0 &&
    primary.name !== 'ollama' &&
    primary.name !== 'mock';

  const stats = {
    total: 0,
    byTransition: Object.create(null),
    lastFailoverAt: null,
    lastFrom: null,
    lastTo: null,
    lastReason: null,
  };

  function recordFailover(from, to, reason) {
    stats.total += 1;
    const key = `${from}->${to}`;
    stats.byTransition[key] = (stats.byTransition[key] || 0) + 1;
    stats.lastFailoverAt = new Date(now()).toISOString();
    stats.lastFrom = from;
    stats.lastTo = to;
    stats.lastReason = reason;
  }

  function getFailoverStats() {
    return {
      enabled: canFailoverPrimary,
      backupsCount: backupList.length,
      total: stats.total,
      byTransition: { ...stats.byTransition },
      lastFailoverAt: stats.lastFailoverAt,
      lastFrom: stats.lastFrom,
      lastTo: stats.lastTo,
      lastReason: stats.lastReason,
    };
  }

  return {
    name: primary.name,
    endpoint: primary.endpoint,
    model: primary.model,
    failoverEnabled: canFailoverPrimary,
    backupsCount: backupList.length,
    getFailoverStats,
    async generate(args = {}) {
      if (!canFailoverPrimary) {
        return primary.generate(args);
      }

      const primaryArgs = { ...args, fastFailOnRateLimit: true };
      const attempts = [];

      try {
        return await primary.generate(primaryArgs);
      } catch (primaryErr) {
        const cls = classifyFailoverError(primaryErr, { callerSignal: args.signal });
        if (!cls.shouldFailover) {
          throw primaryErr;
        }

        const primaryTag = providerLabel(primary);
        attempts.push(`${primaryTag} (${cls.reason}: ${primaryErr?.message || String(primaryErr)})`);

        for (let idx = 0; idx < backupList.length; idx += 1) {
          const backup = backupList[idx];
          const backupTag = providerLabel(backup);
          try {
            const response = await backup.generate({ ...args, fastFailOnRateLimit: true });
            recordFailover(primaryTag, backupTag, cls.reason);
            try {
              onFailover?.({
                from: primaryTag,
                to: backupTag,
                reason: cls.reason,
                stage: args.stage || null,
                backupIndex: idx,
              });
            } catch {
              // observability callbacks must never break inference
            }
            return {
              ...response,
              failover: {
                from: primaryTag,
                to: backupTag,
                reason: cls.reason,
              },
            };
          } catch (backupErr) {
            const backupCls = classifyFailoverError(backupErr, { callerSignal: args.signal });
            attempts.push(`${backupTag} (${backupCls.reason}: ${backupErr?.message || String(backupErr)})`);
            if (args.signal?.aborted || backupErr?.name === 'AbortError') {
              throw backupErr;
            }
          }
        }

        const aggregate = new Error(`主模型与所有降级备选模型均调用失败: ${attempts.join(' | ')}`);
        aggregate.code = 'all_failover_providers_failed';
        aggregate.attempts = attempts;
        aggregate.cause = primaryErr;
        throw aggregate;
      }
    },
  };
}

/**
 * Optional stage router that sends lightweight stages (`extract`, `classify`, `dedupe`)
 * to a dedicated cheap/fast utility model while keeping synthesis/review on primary.
 */
export function createUtilityStageRouter({
  primary,
  utility = null,
  utilityStages = ['extract'],
} = {}) {
  if (!primary || typeof primary.generate !== 'function') {
    throw new Error('createUtilityStageRouter requires a primary provider');
  }
  if (!utility || typeof utility.generate !== 'function' || utility === primary) {
    return primary;
  }

  const stageSet = new Set((utilityStages || ['extract']).map((s) => String(s || '').trim().toLowerCase()));

  return {
    name: primary.name,
    endpoint: primary.endpoint,
    model: primary.model,
    utilityModel: utility.model,
    utilityProviderName: utility.name,
    getFailoverStats: primary.getFailoverStats,
    async generate(args = {}) {
      const stage = String(args?.stage || '').trim().toLowerCase();
      if (stageSet.has(stage)) {
        const res = await utility.generate(args);
        return {
          ...res,
          routedRole: 'utility',
        };
      }
      return primary.generate(args);
    },
  };
}
