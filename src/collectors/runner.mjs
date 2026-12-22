import { mapWithConcurrency } from '../db/store/shared.mjs';
import { resolveConnectionSyncSchedule } from '../db/sync-settings.mjs';
import './builtin-channels.mjs';
import { defaultChannelRegistry, formatMissingConfigLog } from './channel-registry.mjs';
import { claimMailSync, mailDriver } from './mail-connections.mjs';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeConnectionsInput(connections) {
  const map = new Map();
  if (!connections) return map;

  if (connections instanceof Map) {
    for (const [id, cfg] of connections.entries()) {
      if (id && cfg) map.set(id, { id, ...cfg });
    }
    return map;
  }

  if (Array.isArray(connections)) {
    for (const cfg of connections) {
      if (cfg?.id) map.set(cfg.id, { ...cfg });
    }
    return map;
  }

  if (typeof connections === 'object') {
    for (const [id, cfg] of Object.entries(connections)) {
      if (id && cfg) map.set(id, { id, ...cfg });
    }
  }
  return map;
}

function classifyUnexpectedError(error) {
  if (!error) return { revoked: false, message: 'unknown_error' };
  const status = Number(error.status ?? error.statusCode ?? 0);
  const code = String(error.code || '');
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  const revoked =
    Boolean(error.revoked) ||
    status === 401 ||
    status === 403 ||
    code === 'credential_revoked' ||
    lower.includes('revoked') ||
    lower.includes('invalid_grant') ||
    lower.includes('authenticationfailed');
  return { revoked, message: msg };
}

const NEUTRAL_PROVIDER_TOKENS = new Set(['', 'default', 'email', 'oauth', 'oauth2']);

function classifyProviderHint(raw, registry = defaultChannelRegistry) {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim().toLowerCase();
  if (NEUTRAL_PROVIDER_TOKENS.has(value)) return null;
  const resolved = registry?.resolveToken?.(value);
  if (resolved) return resolved;
  return 'unsupported';
}

function classifyTokenUrlProvider(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return 'unsupported';
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'oauth2.googleapis.com' ||
    host === 'accounts.google.com' ||
    host.endsWith('.googleapis.com')
  ) {
    return 'gmail';
  }
  if (
    host === 'login.microsoftonline.com' ||
    host === 'login.microsoftonline.us' ||
    host === 'login.partner.microsoftonline.cn' ||
    host === 'login.live.com' ||
    host === 'login.windows.net' ||
    host.endsWith('.microsoftonline.com')
  ) {
    return 'msgraph';
  }
  return 'unsupported';
}

export function resolveCollectorType(
  spec,
  credData = null,
  credMeta = null,
  channelRegistry = defaultChannelRegistry,
) {
  const channel = String(spec?.channel || '').trim().toLowerCase();
  const explicitHints = [
    spec?.collectorType,
    spec?.adapter,
    spec?.provider,
    spec?.type,
    spec?.scope?.provider,
    spec?.scope?.adapter,
    spec?.oauth?.provider,
    spec?.auth?.provider,
    credData?.provider,
    credMeta?.kind,
    credData?.kind,
    spec?.credentialKind,
    spec?.oauth?.kind,
    spec?.auth?.kind,
  ];
  const tokenUrl = credData?.tokenUrl || spec?.auth?.tokenUrl || spec?.oauth?.tokenUrl || null;

  const detected = new Set();
  let hasUnsupportedHint = false;

  if (channel && channel !== 'email') {
    const channelResolved = channelRegistry?.resolveToken?.(channel);
    if (channelResolved) {
      detected.add(channelResolved);
    }
  }

  for (const raw of explicitHints) {
    const cls = classifyProviderHint(raw, channelRegistry);
    if (cls === 'unsupported') hasUnsupportedHint = true;
    else if (cls) detected.add(cls);
  }

  const tokenUrlProvider = classifyTokenUrlProvider(tokenUrl);
  if (tokenUrlProvider === 'unsupported') hasUnsupportedHint = true;
  else if (tokenUrlProvider) detected.add(tokenUrlProvider);

  const hasImap = Boolean(spec?.imap || spec?.scope?.imap || credData?.imap || credData?.host);
  const hasGmailStruct = Boolean(
    spec?.gmail ||
      spec?.labelIds ||
      spec?.scope?.labelIds ||
      credData?.gmail,
  );
  const hasMsGraphStruct = Boolean(
    spec?.msgraph ||
      spec?.scope?.msgraph ||
      spec?.graphBaseUrl ||
      credData?.tenantId ||
      spec?.auth?.tenantId ||
      spec?.oauth?.tenantId,
  );
  const hasGenericOAuth = Boolean(
    spec?.oauth ||
      spec?.auth?.refreshToken ||
      spec?.auth?.accessToken ||
      spec?.auth?.clientId ||
      credData?.refreshToken ||
      credData?.accessToken ||
      credData?.clientId,
  );

  if (hasUnsupportedHint) {
    if (
      hasGenericOAuth ||
      channel === 'email' ||
      channel === 'gmail' ||
      channel === 'msgraph' ||
      detected.has('gmail') ||
      detected.has('msgraph')
    ) {
      return 'unsupported_oauth_provider';
    }
    return 'unknown';
  }

  if (detected.size > 1) {
    return 'unsupported_oauth_provider';
  }

  if (detected.size === 1) {
    const [only] = detected;
    if (only === 'msgraph' && (hasGmailStruct || hasImap)) return 'unsupported_oauth_provider';
    if (only === 'gmail' && (hasMsGraphStruct || hasImap)) return 'unsupported_oauth_provider';
    return only;
  }

  if (channel === 'email') {
    if (hasImap && !hasGmailStruct && !hasMsGraphStruct) return 'email';
    if (hasGmailStruct && hasMsGraphStruct) return 'unsupported_oauth_provider';
    if (hasGmailStruct) return 'gmail';
    if (hasMsGraphStruct) return 'msgraph';
    if (hasGenericOAuth) return 'unsupported_oauth_provider';
    return 'email';
  }

  return channel || 'unknown';
}

function summarizeCollectorOutcome(connectionId, channel, rawResult) {
  const results = Array.isArray(rawResult) ? rawResult : [rawResult];
  const validResults = results.filter(Boolean);

  const allOk = validResults.length > 0 && validResults.every((r) => r.ok !== false);
  const anyRevoked = validResults.some((r) => r.revoked === true);

  let coverageStatus = 'complete';
  if (anyRevoked || validResults.some((r) => r.coverageStatus === 'gap')) {
    coverageStatus = 'gap';
  } else if (!allOk || validResults.some((r) => r.coverageStatus === 'partial')) {
    coverageStatus = 'partial';
  }

  let fetchedCount = 0;
  let createdCount = 0;
  let deduplicatedCount = 0;
  let retractedCount = 0;
  let unavailableCount = 0;
  const coverageGaps = new Set();
  const errors = [];

  for (const r of validResults) {
    fetchedCount += Number(r.fetchedCount || 0);
    createdCount += Number(r.createdCount || 0);
    deduplicatedCount += Number(r.deduplicatedCount || 0);
    retractedCount += Number(r.retractedCount || 0);
    unavailableCount += Number(r.unavailableCount || 0);
    if (Array.isArray(r.coverageGaps)) {
      for (const gap of r.coverageGaps) {
        if (gap) coverageGaps.add(String(gap));
      }
    }
    if (r.ok === false && r.error) {
      errors.push(r.error);
    }
  }

  return {
    ok: allOk,
    found: true,
    connectionId,
    channel,
    revoked: anyRevoked,
    coverageStatus,
    coverageGaps: [...coverageGaps],
    fetchedCount,
    createdCount,
    deduplicatedCount,
    retractedCount,
    unavailableCount,
    results: validResults,
    error: errors.length ? errors.join('; ') : null,
  };
}

export function createCollectorRunner({
  store,
  connections = [],
  collectors = {},
  collectorFactories = {},
  channelRegistry = defaultChannelRegistry,
  logger = null,
  fetchRequest = fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
  onSyncConnection = null,
  onSyncAll = null,
} = {}) {
  if (!store) throw new Error('store is required');

  const configuredConnections = normalizeConnectionsInput(connections);
  const preBuiltCollectors = new Map(Object.entries(collectors || {}));
  const cachedCollectors = new Map();
  const inFlightConnections = new Set();
  const activeRealtimeStreams = new Map(); // connectionId -> { fingerprint, channel, collector, startedAt }
  const realtimeDiagnostics = new Map(); // connectionId -> { connectionId, channel, active, state, ... }
  const loggedMissingKeys = new Map(); // connectionId -> fingerprint
  let realtimeReconcilePromise = null;
  let realtimeStopPromise = null;

  let timer = null;
  let syncAllPromise = null;

  function collectorCacheKey(resolved) {
    const dbMeta = resolved.dbMeta;
    const credMeta = resolved.credMeta;
    const scopeFingerprint = dbMeta ? JSON.stringify(dbMeta.scope || {}) : '';
    return [
      resolved.collectorType || '',
      dbMeta?.displayName || resolved.spec?.displayName || '',
      dbMeta?.status || '',
      scopeFingerprint,
      credMeta?.id || '',
      credMeta?.updatedAt || '',
      credMeta?.keyVersion ?? '',
      credMeta?.status || '',
    ].join('|');
  }

  function getOrBuildCollector(connectionId, resolved) {
    if (preBuiltCollectors.has(connectionId)) {
      return preBuiltCollectors.get(connectionId);
    }
    const fingerprint = collectorCacheKey(resolved);
    const cached = cachedCollectors.get(connectionId);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.instance;
    }
    const instance = buildCollectorInstance(resolved);
    cachedCollectors.set(connectionId, { fingerprint, instance });
    return instance;
  }

  function registerConnection(config) {
    if (!config?.id) throw new Error('connection config id is required');
    configuredConnections.set(config.id, { ...config });
    cachedCollectors.delete(config.id);
  }

  function registerCollector(connectionId, collectorInstance) {
    if (!connectionId || !collectorInstance) throw new Error('connectionId and collectorInstance are required');
    preBuiltCollectors.set(connectionId, collectorInstance);
  }

  function removeConnection(connectionId) {
    configuredConnections.delete(connectionId);
    preBuiltCollectors.delete(connectionId);
  }

  function listTargetConnectionIds(filterIds = null) {
    if (Array.isArray(filterIds) && filterIds.length > 0) {
      return [...new Set(filterIds)];
    }
    const ids = new Set();
    for (const id of configuredConnections.keys()) ids.add(id);
    for (const id of preBuiltCollectors.keys()) ids.add(id);
    for (const conn of store.listConnections(now())) {
      ids.add(conn.id);
    }
    return [...ids];
  }

  function resolveConnectionSpec(connectionId, nowMs) {
    const configured = configuredConnections.get(connectionId) || null;
    const dbMeta = store.listConnectionMetadata({ connectionId, nowMs })[0] || null;
    const preBuilt = preBuiltCollectors.get(connectionId) || null;

    if (!configured && !dbMeta && !preBuilt) {
      return null;
    }

    let credMeta = null;
    let credData = null;
    let credLoadError = null;
    try {
      credMeta = store.getCredentialMetadata({ connectionId, nowMs });
      if (credMeta) {
        const loaded = store.loadConnectionCredential({
          connectionId,
          kind: credMeta.kind,
          allowNonActive: true,
          nowMs,
        });
        credData = loaded?.data || null;
        if (loaded?.status === 'revoked') {
          credLoadError = Object.assign(new Error('凭证已被吊销 (revoked)'), {
            revoked: true,
            code: 'credential_revoked',
          });
        } else if (loaded?.status === 'invalid') {
          credLoadError = Object.assign(new Error('凭证无效 (invalid)'), {
            revoked: false,
            code: 'credential_invalid',
          });
        }
      }
    } catch (error) {
      credLoadError = error;
    }

    const merged = {
      ...(dbMeta || {}),
      ...(configured || {}),
      id: connectionId,
      channel: configured?.channel || dbMeta?.channel || 'unknown',
      tenantKey: configured?.tenantKey ?? dbMeta?.tenantKey ?? '',
      displayName: configured?.displayName || dbMeta?.displayName || connectionId,
      scope: {
        ...(dbMeta?.scope || {}),
        ...(configured?.scope || {}),
      },
    };

    const collectorType = resolveCollectorType(merged, credData, credMeta, channelRegistry);
    return {
      spec: merged,
      dbMeta,
      credMeta,
      credData,
      credLoadError,
      preBuilt: merged.collector || preBuilt || null,
      collectorType,
    };
  }

  function buildCollectorInstance(resolved) {
    if (resolved.preBuilt) {
      return resolved.preBuilt;
    }

    const { spec, credData, collectorType } = resolved;
    const customFactory = collectorFactories?.[collectorType] || collectorFactories?.[spec.channel];
    if (typeof customFactory === 'function') {
      return customFactory({
        store,
        connectionConfig: spec,
        credential: credData,
        fetchRequest,
        sleep,
        now,
      });
    }

    if (collectorType === 'unsupported_oauth_provider') {
      throw Object.assign(
        new Error(`unsupported_oauth_provider: 连接 ${spec.id} 的 OAuth 提供商不受支持或与渠道配置不匹配`),
        { code: 'unsupported_oauth_provider', revoked: false },
      );
    }

    const descriptor = channelRegistry?.get?.(collectorType) || channelRegistry?.get?.(spec.channel);
    if (descriptor && typeof descriptor.buildCollector === 'function') {
      return descriptor.buildCollector({
        store,
        spec,
        credData,
        fetchRequest,
        sleep,
        now,
      });
    }

    throw new Error(`不支持的采集渠道类型: ${collectorType}`);
  }

  async function stopRealtimeStream(connectionId) {
    const active = activeRealtimeStreams.get(connectionId);
    activeRealtimeStreams.delete(connectionId);
    if (!active) return;
    try {
      if (typeof active.collector?.stopRealtime === 'function') {
        await active.collector.stopRealtime();
      }
    } catch {
      // ignore stream stop errors during reconcile/shutdown
    }
    realtimeDiagnostics.set(connectionId, {
      connectionId,
      channel: active.channel,
      active: false,
      state: 'stopped',
      startedAt: active.startedAt,
      lastEventAt: active.collector?.getRealtimeStatus?.()?.lastEventAt || null,
      lastError: null,
      missing: [],
    });
  }

  async function stopRealtimeStreams() {
    if (realtimeStopPromise) return realtimeStopPromise;
    realtimeStopPromise = (async () => {
      const ids = [...activeRealtimeStreams.keys()];
      await Promise.allSettled(ids.map((id) => stopRealtimeStream(id)));
    })().finally(() => {
      realtimeStopPromise = null;
    });
    return realtimeStopPromise;
  }

  async function reconcileRealtimeStreams({ nowMs = now(), backfillOnStart = false } = {}) {
    if (realtimeReconcilePromise) return realtimeReconcilePromise;
    realtimeReconcilePromise = (async () => {
      const targetIds = listTargetConnectionIds();
      const targetSet = new Set(targetIds);

      // Stop streams for deleted/removed connections
      for (const connId of [...activeRealtimeStreams.keys()]) {
        if (!targetSet.has(connId)) {
          await stopRealtimeStream(connId);
          realtimeDiagnostics.delete(connId);
          loggedMissingKeys.delete(connId);
        }
      }

      const summary = {
        started: [],
        kept: [],
        stopped: [],
        disabled: [],
        failed: [],
      };

      for (const connId of targetIds) {
        const resolved = resolveConnectionSpec(connId, nowMs);
        if (!resolved) continue;

        const descriptor =
          channelRegistry?.get?.(resolved.collectorType) || channelRegistry?.get?.(resolved.spec.channel);
        const supportsRealtime = Boolean(
          descriptor?.supportsRealtime || typeof resolved.preBuilt?.startRealtime === 'function',
        );
        if (!supportsRealtime) continue;

        const channelId = descriptor?.id || resolved.spec.channel;
        const status = resolved.dbMeta?.status || 'active';
        const realtimeOptOut = resolved.spec.scope?.realtime === false || resolved.spec.realtime === false;

        if (status === 'paused' || status === 'revoked' || realtimeOptOut) {
          if (activeRealtimeStreams.has(connId)) {
            await stopRealtimeStream(connId);
            summary.stopped.push(connId);
          }
          realtimeDiagnostics.set(connId, {
            connectionId: connId,
            channel: channelId,
            active: false,
            state: realtimeOptOut ? 'disabled' : status,
            startedAt: null,
            lastEventAt: null,
            lastError: null,
            missing: [],
          });
          continue;
        }

        const missing =
          !resolved.preBuilt && typeof descriptor?.missingRealtimeConfig === 'function'
            ? (descriptor.missingRealtimeConfig(resolved.spec, resolved.credData) || []).filter(Boolean)
            : [];

        if (missing.length > 0 || (resolved.credLoadError && !resolved.preBuilt)) {
          if (activeRealtimeStreams.has(connId)) {
            await stopRealtimeStream(connId);
            summary.stopped.push(connId);
          }
          const missingKey = `${channelId}:${missing.join(',')}:${resolved.credLoadError?.code || ''}`;
          if (loggedMissingKeys.get(connId) !== missingKey) {
            loggedMissingKeys.set(connId, missingKey);
            logger?.info?.(
              formatMissingConfigLog({
                scope: 'realtime',
                channel: channelId,
                connectionId: connId,
                missing: missing.length ? missing : [resolved.credLoadError?.code || 'credential_invalid'],
              }),
            );
          }
          realtimeDiagnostics.set(connId, {
            connectionId: connId,
            channel: channelId,
            active: false,
            state: 'disabled_missing_config',
            startedAt: null,
            lastEventAt: null,
            lastError: resolved.credLoadError ? resolved.credLoadError.message : null,
            missing,
          });
          summary.disabled.push({ connectionId: connId, channel: channelId, missing });
          continue;
        }

        const fingerprint = collectorCacheKey(resolved);
        const existing = activeRealtimeStreams.get(connId);
        if (existing && existing.fingerprint === fingerprint) {
          const live = existing.collector?.getRealtimeStatus?.();
          if (!live || live.active) {
            summary.kept.push(connId);
            continue;
          }
        }

        if (existing) {
          await stopRealtimeStream(connId);
          summary.stopped.push(connId);
        }

        try {
          const collector = getOrBuildCollector(connId, resolved);
          if (typeof collector?.startRealtime !== 'function') continue;
          await collector.startRealtime({ backfillOnStart });
          const startedAt = new Date(nowMs).toISOString();
          activeRealtimeStreams.set(connId, {
            fingerprint,
            channel: channelId,
            collector,
            startedAt,
          });
          loggedMissingKeys.delete(connId);
          realtimeDiagnostics.set(connId, {
            connectionId: connId,
            channel: channelId,
            active: true,
            state: collector.getRealtimeStatus?.()?.state || 'connected',
            startedAt,
            lastEventAt: collector.getRealtimeStatus?.()?.lastEventAt || null,
            lastError: null,
            missing: [],
          });
          logger?.info?.(`[realtime] stream connected channel=${channelId} connection=${connId}`);
          summary.started.push(connId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          realtimeDiagnostics.set(connId, {
            connectionId: connId,
            channel: channelId,
            active: false,
            state: 'error',
            startedAt: null,
            lastEventAt: null,
            lastError: msg,
            missing: [],
          });
          logger?.warn?.(`[realtime] stream start failed channel=${channelId} connection=${connId}: ${msg}`);
          summary.failed.push({ connectionId: connId, channel: channelId, error: msg });
        }
      }

      return summary;
    })().finally(() => {
      realtimeReconcilePromise = null;
    });
    return realtimeReconcilePromise;
  }

  function getRealtimeStatus(connectionId) {
    const active = activeRealtimeStreams.get(connectionId);
    if (active) {
      const live = active.collector?.getRealtimeStatus?.() || {};
      return {
        connectionId,
        channel: active.channel,
        active: live.active ?? true,
        state: live.state || 'connected',
        startedAt: live.startedAt || active.startedAt,
        lastEventAt: live.lastEventAt || null,
        lastPingAt: live.lastPingAt || null,
        lastError: live.lastError || null,
        missing: [],
      };
    }
    return realtimeDiagnostics.get(connectionId) || null;
  }

  function getRealtimeStatuses() {
    const ids = new Set([...activeRealtimeStreams.keys(), ...realtimeDiagnostics.keys()]);
    const out = {};
    for (const id of ids) {
      const st = getRealtimeStatus(id);
      if (st) out[id] = st;
    }
    return out;
  }

  function diagnoseChannels(env = process.env) {
    return {
      registered: channelRegistry.describeChannels(),
      notify: channelRegistry.diagnoseNotifyEnv(env),
      connections: channelRegistry.diagnoseConnections({
        store,
        nowMs: now(),
        realtimeStatuses: getRealtimeStatuses(),
      }),
    };
  }

  async function syncConnection(connectionId, options = {}) {
    const nowMs = options.nowMs ?? now();
    const resolved = resolveConnectionSpec(connectionId, nowMs);
    if (!resolved) {
      return {
        ok: false,
        found: false,
        connectionId,
        error: 'connection_not_found',
      };
    }

    if (resolved.dbMeta?.status === 'paused' && !options.force) {
      return {
        ok: true,
        found: true,
        skipped: true,
        reason: 'connection_paused',
        connectionId,
        channel: resolved.spec.channel,
      };
    }

    const descriptor = channelRegistry?.get?.(resolved.collectorType) || channelRegistry?.get?.(resolved.spec.channel);
    if (!resolved.preBuilt && descriptor && descriptor.supportsPolling === false) {
      return {
        ok: true,
        found: true,
        skipped: true,
        reason: 'push_only_channel',
        connectionId,
        channel: resolved.spec.channel,
      };
    }

    if (inFlightConnections.has(connectionId)) {
      return {
        ok: false,
        found: true,
        skipped: true,
        reason: 'sync_in_progress',
        connectionId,
        channel: resolved.spec.channel,
      };
    }

    inFlightConnections.add(connectionId);
    let releaseMailSync;
    let outcome;
    try {
      if (resolved.dbMeta && mailDriver(resolved.collectorType)) {
        releaseMailSync = claimMailSync(store, connectionId);
        if (!releaseMailSync) {
          return { ok: false, found: true, skipped: true, reason: 'sync_in_progress', connectionId, channel: resolved.spec.channel };
        }
      }
      // Allow msgraph/gmail/wecom collectors to handle expired credentials via refresh_token,
      // while failing fast on revoked/tampered credentials if no collector overrides it.
      if (resolved.credLoadError && (resolved.credLoadError.code === 'credential_decryption_failed' || resolved.credLoadError.revoked)) {
        throw resolved.credLoadError;
      }

      const collector = getOrBuildCollector(connectionId, resolved);
      let rawResult;
      if (typeof collector.syncAll === 'function') {
        rawResult = await collector.syncAll({ ...options, nowMs, endMs: options.endMs ?? nowMs });
      } else if (typeof collector.sync === 'function') {
        rawResult = await collector.sync({ ...options, nowMs });
      } else {
        throw new Error(`采集器 ${connectionId} 缺少 syncAll/sync 方法`);
      }

      const summary = summarizeCollectorOutcome(connectionId, resolved.spec.channel, rawResult);
      outcome = summary;
      if (typeof onSyncConnection === 'function') {
        await onSyncConnection(summary);
      }
      return summary;
    } catch (error) {
      const { revoked, message } = classifyUnexpectedError(error);
      const nextStatus = revoked ? 'revoked' : 'error';

      if (resolved.dbMeta) {
        const liveMeta = store.listConnectionMetadata({ connectionId, nowMs })[0] || resolved.dbMeta;
        const preserveTerminalStatus =
          !revoked && (liveMeta?.status === 'revoked' || liveMeta?.status === 'paused');
        const effectiveStatus = preserveTerminalStatus ? liveMeta.status : nextStatus;

        if (revoked && resolved.credMeta) {
          store.markCredentialStatus({
            connectionId,
            kind: resolved.credMeta.kind,
            status: 'revoked',
            connectionStatus: 'revoked',
            touchLastSyncedAt: false,
            nowMs,
          });
        } else if (!preserveTerminalStatus) {
          store.updateConnectionStatus({
            connectionId,
            status: nextStatus,
            touchLastSyncedAt: false,
            nowMs,
          });
        }
        if ((liveMeta?.cursors || []).length === 0) {
          store.setSyncCursor({
            connectionId,
            scopeKey: 'default',
            value: JSON.stringify({ connectionId, lastError: message }),
            coverageStatus: 'gap',
            connectionStatus: effectiveStatus,
            nowMs,
          });
        }
      }

      const failureSummary = {
        ok: false,
        found: true,
        connectionId,
        channel: resolved.spec.channel,
        revoked,
        code: error?.code || null,
        coverageStatus: 'gap',
        fetchedCount: 0,
        createdCount: 0,
        deduplicatedCount: 0,
        retractedCount: 0,
        results: [],
        error: message,
      };
      if (typeof onSyncConnection === 'function') {
        await onSyncConnection(failureSummary);
      }
      return failureSummary;
    } finally {
      inFlightConnections.delete(connectionId);
      releaseMailSync?.(outcome);
    }
  }

  const lastAutoAttemptByConn = new Map();

  async function syncAll(options = {}) {
    if (syncAllPromise) return syncAllPromise;

    syncAllPromise = (async () => {
      const nowMs = options.nowMs ?? now();
      const targetIds = listTargetConnectionIds(options.connectionIds || null);
      const respectSchedule = Boolean(options.respectSchedule);

      let idsToSync = targetIds;
      const preSkipped = [];

      if (respectSchedule) {
        const globalSettings = typeof store?.getSyncSettings === 'function'
          ? store.getSyncSettings({ fallbackIntervalMs: options.fallbackIntervalMs ?? null })
          : { enabled: true, defaultIntervalMs: options.fallbackIntervalMs ?? 60_000 };

        if (!globalSettings.enabled) {
          return {
            ok: true,
            autoSyncDisabled: true,
            total: targetIds.length,
            succeeded: 0,
            failed: 0,
            skipped: targetIds.length,
            revokedCount: 0,
            fetchedCount: 0,
            createdCount: 0,
            deduplicatedCount: 0,
            retractedCount: 0,
            results: targetIds.map((connId) => ({
              ok: true,
              found: true,
              skipped: true,
              reason: 'auto_sync_disabled',
              connectionId: connId,
            })),
          };
        }

        const metaById = new Map(
          (store?.listConnectionMetadata ? store.listConnectionMetadata({ nowMs }) : []).map((m) => [m.id, m]),
        );
        idsToSync = [];
        for (const connId of targetIds) {
          const meta = metaById.get(connId) || null;
          if (!meta) {
            idsToSync.push(connId);
            continue;
          }
          const schedule = resolveConnectionSyncSchedule(
            meta,
            globalSettings,
            nowMs,
            lastAutoAttemptByConn.get(connId) ?? null,
          );
          if (!schedule.autoSyncActive) {
            preSkipped.push({
              ok: true,
              found: true,
              skipped: true,
              reason: schedule.paused ? 'connection_paused' : schedule.mode === 'manual' ? 'manual_only' : 'schedule_inactive',
              connectionId: connId,
              channel: meta.channel,
              nextSyncDueAt: null,
            });
            continue;
          }
          if (!schedule.due) {
            preSkipped.push({
              ok: true,
              found: true,
              skipped: true,
              reason: 'not_due',
              connectionId: connId,
              channel: meta.channel,
              nextSyncDueAt: schedule.nextSyncDueAt,
            });
            continue;
          }
          lastAutoAttemptByConn.set(connId, nowMs);
          idsToSync.push(connId);
        }
      }

      const concurrency = Math.max(1, Number(options.concurrency) || 3);
      const syncedResults = await mapWithConcurrency(
        idsToSync,
        concurrency,
        (connId) => syncConnection(connId, { ...options, nowMs }),
      );
      const results = [...syncedResults, ...preSkipped];

      const summary = {
        ok: results.every((r) => r.ok || r.skipped),
        total: results.length,
        succeeded: results.filter((r) => r.ok && !r.skipped).length,
        failed: results.filter((r) => !r.ok && !r.skipped).length,
        skipped: results.filter((r) => r.skipped).length,
        revokedCount: results.filter((r) => r.revoked).length,
        fetchedCount: results.reduce((sum, r) => sum + Number(r.fetchedCount || 0), 0),
        createdCount: results.reduce((sum, r) => sum + Number(r.createdCount || 0), 0),
        deduplicatedCount: results.reduce((sum, r) => sum + Number(r.deduplicatedCount || 0), 0),
        retractedCount: results.reduce((sum, r) => sum + Number(r.retractedCount || 0), 0),
        results,
      };

      if (typeof onSyncAll === 'function') {
        await onSyncAll(summary);
      }
      return summary;
    })().finally(() => {
      syncAllPromise = null;
    });

    return syncAllPromise;
  }

  function start({
    intervalMs = 60_000,
    runImmediately = true,
    respectSchedule = false,
    enableRealtime = false,
    tickMs = null,
    fallbackIntervalMs = intervalMs,
  } = {}) {
    if (timer) return { running: true, intervalMs };
    const effectiveTickMs = Math.max(
      1_000,
      Number(tickMs ?? (respectSchedule ? Math.min(15_000, intervalMs) : intervalMs)),
    );
    const runTick = () => {
      if (enableRealtime) {
        void reconcileRealtimeStreams({ backfillOnStart: false }).catch(() => {});
      }
      return syncAll(
        respectSchedule
          ? { respectSchedule: true, fallbackIntervalMs }
          : {},
      ).catch(() => {});
    };

    if (runImmediately) {
      runTick();
    } else if (enableRealtime) {
      void reconcileRealtimeStreams({ backfillOnStart: false }).catch(() => {});
    }
    timer = setInterval(runTick, effectiveTickMs);
    timer.unref?.();
    return { running: true, intervalMs, tickMs: effectiveTickMs, respectSchedule, enableRealtime };
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    void stopRealtimeStreams().catch(() => {});
    return { running: false };
  }

  return {
    registerConnection,
    registerCollector,
    removeConnection,
    syncConnection,
    syncAll,
    reconcileRealtimeStreams,
    stopRealtimeStreams,
    getRealtimeStatus,
    getRealtimeStatuses,
    diagnoseChannels,
    start,
    stop,
    whenIdle: () => Promise.allSettled([syncAllPromise, realtimeReconcilePromise, realtimeStopPromise]).then(() => undefined),
    isRunning: () => Boolean(timer),
    listConfiguredConnections: () => [...configuredConnections.values()],
  };
}
