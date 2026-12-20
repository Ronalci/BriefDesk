import { randomUUID } from 'node:crypto';
import { resolveCollectorType } from '../../collectors/runner.mjs';
import { describeMailConnection, mailDriver, normalizeMailRegistration } from '../../collectors/mail-connections.mjs';
import { normalizeFeishuRegistration, normalizeWecomRegistration } from '../../collectors/source-connections.mjs';
import { hasSensitiveData, redactSecrets } from '../../db/credentials.mjs';
import { normalizeSyncIntervalMs, resolveConnectionSyncSchedule } from '../../db/sync-settings.mjs';
import { feishuClient } from '../../feishu.mjs';
import { getLocalTimeParts } from '../../notify/scheduler.mjs';
import { runConnectionProbe, runModelPreflight } from '../preflight.mjs';

const INLINE_CREDENTIAL_FIELDS = [
  'appId',
  'appSecret',
  'app_secret',
  'clientId',
  'client_id',
  'clientSecret',
  'client_secret',
  'tenantId',
  'tenant_id',
  'corpId',
  'corp_id',
  'corpSecret',
  'corp_secret',
  'archiveSecret',
  'archive_secret',
  'agentId',
  'agent_id',
  'secret',
  'secretKey',
  'secret_key',
  'pass',
  'password',
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'tenantAccessToken',
  'tenant_access_token',
  'apiKey',
  'api_key',
  'privateKey',
  'private_key',
  'encryptKey',
  'encrypt_key',
  'verificationToken',
  'verification_token',
  'tokenUrl',
  'token_url',
  'sidecarUrl',
  'sidecar_url',
  'sidecarToken',
  'sidecar_token',
  'user',
  'host',
  'port',
  'secure',
  'doSTARTTLS',
  'baseUrl',
  'auth',
  'oauth',
  'imap',
  'feishu',
  'msgraph',
  'gmail',
  'wecom',
];

export function extractCredentialFromRequestBody(body, channel) {
  const explicit = body.credential !== undefined ? body.credential : body.credentials;
  if (explicit === null) return null;
  if (explicit !== undefined) {
    if (typeof explicit === 'object' && !Array.isArray(explicit)) {
      return {
        kind: explicit.kind || body.credentialKind || channel || 'default',
        expiresAt: explicit.expiresAt ?? body.expiresAt ?? null,
        status: explicit.status || 'active',
        ...explicit,
      };
    }
    return {
      kind: body.credentialKind || channel || 'default',
      expiresAt: body.expiresAt ?? null,
      secret: explicit,
    };
  }

  if (!hasSensitiveData(body)) {
    return undefined;
  }

  const inline = {};
  for (const field of INLINE_CREDENTIAL_FIELDS) {
    if (body[field] !== undefined) {
      inline[field] = body[field];
    }
  }
  if (body.scope && typeof body.scope === 'object' && hasSensitiveData(body.scope)) {
    inline.scopeSecrets = body.scope;
  }
  if (Object.keys(inline).length === 0) return undefined;

  return {
    kind: body.credentialKind || (body.imap ? 'imap' : channel || 'default'),
    expiresAt: body.expiresAt ?? null,
    ...inline,
  };
}

export function registerConnectionRoutes(app, {
  store,
  provider,
  reviewProvider,
  getActiveProviders = null,
  modelFetch = fetch,
  feishuDiscoveryFetch = fetch,
  probeConnection,
  connectionProbers,
  resolvedRunner,
}) {
  const resolveProviders = () =>
    typeof getActiveProviders === 'function'
      ? getActiveProviders()
      : { source: 'env', updatedAt: null, provider, reviewProvider };

  // ── Model Settings & Preflight Check (No .env Restart Required) ───────────
  app.get('/api/v1/model/settings', async () => {
    const settings = store.getModelSettings({
      fallbackProvider: provider,
      fallbackReviewProvider: reviewProvider,
    });
    return {
      ok: true,
      settings,
      latestPreflight: store.getLatestModelPreflight(),
      recentPreflights: store.listModelPreflights({ limit: 5 }),
    };
  });

  app.put('/api/v1/model/settings', async (request, reply) => {
    const body = request.body || {};
    try {
      const primary = body.primary && typeof body.primary === 'object' ? body.primary : body;
      const review = body.review !== undefined ? body.review : null;
      const settings = store.saveModelSettings({ primary, review });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'model_settings_updated',
        severity: 'info',
        actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
        targetType: 'model',
        targetId: settings.primary?.model || settings.primary?.provider || 'model',
        summary: `模型配置已更新：主模型 ${settings.primary?.provider}/${settings.primary?.model}${settings.review?.enabled ? `，独立复核 ${settings.review?.provider}/${settings.review?.model}` : ''}`,
        details: {
          primaryProvider: settings.primary?.provider,
          primaryModel: settings.primary?.model,
          reviewEnabled: Boolean(settings.review?.enabled),
        },
      });
      return reply.code(200).send({
        ok: true,
        settings,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error?.code || (error instanceof Error ? error.message : 'invalid_model_settings'),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/model/test', async (request, reply) => {
    const body = request.body || {};
    try {
      let targetProvider;
      if (body.provider || body.baseUrl || body.model || body.apiKey) {
        targetProvider = store.buildTestProvider({
          role: body.role === 'review' ? 'review' : 'primary',
          provider: body.provider,
          baseUrl: body.baseUrl,
          model: body.model,
          apiKey: body.apiKey,
          fetchImpl: modelFetch,
        });
      } else {
        const active = resolveProviders();
        targetProvider = body.role === 'review' ? active.reviewProvider : active.provider;
      }
      const result = await runModelPreflight({ store, provider: targetProvider });
      return reply.code(200).send({
        ok: result.ok,
        preflight: result.log,
        schemaValid: result.schemaValid,
        schemaErrors: result.schemaErrors,
        error: result.error,
        recentPreflights: store.listModelPreflights({ limit: 5 }),
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error?.code || (error instanceof Error ? error.message : 'model_test_failed'),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/preflight/model', async (request) => {
    const body = request.body || {};
    const active = resolveProviders();
    const targetProvider = body.role === 'review' ? active.reviewProvider : active.provider;
    const result = await runModelPreflight({ store, provider: targetProvider });
    const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 100);
    return {
      ok: result.ok,
      preflight: result.log,
      schemaValid: result.schemaValid,
      schemaErrors: result.schemaErrors,
      error: result.error,
      recent: store.listModelPreflights({ limit }),
    };
  });

  // ── Feishu Group Chat Discovery (Zero-Friction Chat Picker) ───────────────
  app.post('/api/v1/feishu/chats/discover', async (request, reply) => {
    const body = request.body || {};
    let appId = String(body.appId || '').trim();
    let appSecret = String(body.appSecret || '').trim();
    let baseUrl = String(body.baseUrl || '').trim();

    if ((!appId || !appSecret) && body.connectionId) {
      const loaded = store.loadConnectionCredential(String(body.connectionId));
      const creds = loaded?.credential || {};
      if (!appId) appId = String(creds.appId || creds.app_id || '').trim();
      if (!appSecret) appSecret = String(creds.appSecret || creds.app_secret || '').trim();
      if (!baseUrl && creds.baseUrl) baseUrl = String(creds.baseUrl).trim();
    }

    if (!appId || !appSecret) {
      return reply.code(400).send({
        ok: false,
        error: 'invalid_feishu_credentials',
        message: '请先填写飞书 App ID 和 App Secret。',
      });
    }
    if (baseUrl) {
      let parsed;
      try {
        parsed = new URL(baseUrl);
      } catch {
        return reply.code(400).send({ ok: false, error: 'invalid_feishu_base_url' });
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        return reply.code(400).send({ ok: false, error: 'invalid_feishu_base_url' });
      }
    }

    try {
      const client = feishuClient({
        appId,
        appSecret,
        ...(baseUrl ? { baseUrl } : {}),
        fetchRequest: feishuDiscoveryFetch,
        maxRetries: 1,
        requestTimeoutMs: 10_000,
      });
      const [{ chats, hasMore }, botInfo, tenantInfo] = await Promise.all([
        client.listChats({ pageSize: 50, maxChats: 200 }),
        client.getBotInfo().catch(() => null),
        client.getTenantInfo().catch(() => null),
      ]);
      return reply.code(200).send({
        ok: true,
        botName: botInfo?.app_name || null,
        orgName: tenantInfo?.displayName || tenantInfo?.name || null,
        chats,
        hasMore: Boolean(hasMore),
      });
    } catch (error) {
      const status = error?.status === 401 || error?.tokenInvalid ? 401 : error?.revoked ? 403 : 502;
      return reply.code(status).send({
        ok: false,
        error: error?.revoked ? 'feishu_permission_missing' : error?.tokenInvalid ? 'feishu_auth_failed' : 'feishu_discover_failed',
        message: error instanceof Error ? error.message : '无法拉取飞书群列表，请检查 App ID、App Secret 与 im:chat:readonly 权限。',
      });
    }
  });

  // ── Connections & Sync Coverage Status ────────────────────────────────────
  function presentConnection(conn, syncSettings = null) {
    if (!conn) return null;
    const settings = syncSettings || store.getSyncSettings();
    const driver = mailDriver(resolveCollectorType(conn, null, { kind: conn.credentialKind }));
    const mail = describeMailConnection(store, conn, driver);
    const syncSchedule = resolveConnectionSyncSchedule(conn, settings);
    return redactSecrets({ ...conn, ...(mail ? { mail } : {}), syncSchedule });
  }

  app.get('/api/v1/sync/settings', async () => {
    return {
      ok: true,
      settings: store.getSyncSettings(),
    };
  });

  app.put('/api/v1/sync/settings', async (request, reply) => {
    const body = request.body || {};
    try {
      const settings = store.saveSyncSettings({
        ...(Object.hasOwn(body, 'enabled') ? { enabled: Boolean(body.enabled) } : {}),
        ...(Object.hasOwn(body, 'defaultIntervalMs') ? { defaultIntervalMs: body.defaultIntervalMs } : {}),
      });
      return reply.code(200).send({
        ok: true,
        settings,
        connections: store.listConnections().map((conn) => presentConnection(conn, settings)),
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.patch('/api/v1/connections/:id/schedule', async (request, reply) => {
    const body = request.body || {};
    try {
      const updated = store.updateConnectionSchedule({
        connectionId: request.params.id,
        ...(Object.hasOwn(body, 'syncIntervalMs') ? { syncIntervalMs: body.syncIntervalMs } : {}),
        ...(Object.hasOwn(body, 'status') ? { status: body.status } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ ok: false, error: 'connection_not_found' });
      }
      return reply.code(200).send({
        ok: true,
        connection: presentConnection(updated),
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/mail-connections', async (request, reply) => {
    let entry;
    try {
      entry = normalizeMailRegistration(request.body);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error.message });
    }
    const conn = store.upsertConnectionConfig({ id: 'conn_' + randomUUID().slice(0, 12), ...entry });
    return reply.code(201).send({ ok: true, connection: presentConnection(conn) });
  });

  app.post('/api/v1/source-connections', async (request, reply) => {
    const body = request.body || {};
    const kind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : typeof body.channel === 'string' ? body.channel.trim().toLowerCase() : '';
    let entry;
    try {
      if (kind === 'feishu') {
        entry = normalizeFeishuRegistration(body);
      } else if (kind === 'wecom') {
        entry = normalizeWecomRegistration(body);
      } else {
        return reply.code(400).send({ ok: false, error: 'invalid_source_kind' });
      }
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    const conn = store.upsertConnectionConfig({ id: `conn_${kind}_${randomUUID().slice(0, 10)}`, ...entry });
    return reply.code(201).send({ ok: true, connection: presentConnection(conn) });
  });

  app.get('/api/v1/connections', async () => {
    const settings = store.getSyncSettings();
    return {
      ok: true,
      syncSettings: settings,
      connections: store.listConnections().map((conn) => presentConnection(conn, settings)),
    };
  });

  app.get('/api/v1/connections/:id', async (request, reply) => {
    const conn = store.listConnectionMetadata({ connectionId: request.params.id })[0] || null;
    if (!conn) return reply.code(404).send({ ok: false, error: 'connection_not_found' });
    return { ok: true, connection: presentConnection(conn) };
  });

  app.post('/api/v1/connections', async (request, reply) => {
    const body = request.body || {};
    const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
    const hasExplicitId = body.id !== undefined;
    const id = hasExplicitId
      ? (typeof body.id === 'string' ? body.id.trim() : '')
      : `conn_${randomUUID().slice(0, 12)}`;

    if (!channel || !id) {
      return reply.code(400).send({ ok: false, error: 'invalid_connection_payload' });
    }

    const baseScope = body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope)
      ? { ...body.scope }
      : {};
    for (const scopeField of [
      'folders',
      'labelIds',
      'pageSize',
      'imap',
      'chats',
      'chatIds',
      'chatId',
      'rooms',
      'approvedRooms',
      'chatlist',
      'approvedMembers',
      'userId',
      'lookbackDays',
      'provider',
      'calendar',
      'organizationName',
      'syncIntervalMs',
    ]) {
      if (body[scopeField] !== undefined && baseScope[scopeField] === undefined) {
        baseScope[scopeField] = body[scopeField];
      }
    }
    if (baseScope.syncIntervalMs !== undefined) {
      try {
        const normalizedInterval = normalizeSyncIntervalMs(baseScope.syncIntervalMs, { allowNull: true });
        if (normalizedInterval === null) delete baseScope.syncIntervalMs;
        else baseScope.syncIntervalMs = normalizedInterval;
      } catch (error) {
        return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (baseScope.organizationName !== undefined) {
      if (typeof baseScope.organizationName !== 'string' || baseScope.organizationName.length > 120) {
        return reply.code(400).send({ ok: false, error: 'invalid_organization_name' });
      }
      baseScope.organizationName = baseScope.organizationName.trim();
      if (!baseScope.organizationName) delete baseScope.organizationName;
    }

    const credential = extractCredentialFromRequestBody(body, channel);

    try {
      if (baseScope.calendar !== undefined) {
        const config = baseScope.calendar;
        if (!config || typeof config !== 'object' || Array.isArray(config) || typeof config.enabled !== 'boolean') {
          throw new Error('invalid_calendar_config');
        }
        if (config.enabled && resolveCollectorType({ channel, scope: baseScope }, credential) !== 'msgraph') {
          throw new Error('calendar_requires_msgraph');
        }
        if (config.timezone !== undefined) {
          if (typeof config.timezone !== 'string' || !config.timezone.trim()) throw new Error('invalid_calendar_timezone');
          config.timezone = getLocalTimeParts(Date.now(), config.timezone).timezone;
        }
      }
      const result = store.upsertConnectionConfig({
        id,
        channel,
        tenantKey: body.tenantKey || '',
        displayName: body.displayName || id,
        scope: baseScope,
        status: body.status || 'active',
        credential,
      });
      const { created, ...connection } = result;
      return reply.code(200).send({
        ok: true,
        created,
        connection: presentConnection(connection),
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/connections/:id/probe', async (request, reply) => {
    const body = request.body || {};
    const result = await runConnectionProbe({
      store,
      connectionId: request.params.id,
      kind: body.kind || null,
      probe: probeConnection,
      connectionProbers,
      request,
    });
    const { found: _found, statusCode, ...payload } = result;
    return reply.code(statusCode).send(redactSecrets(payload));
  });

  app.post('/api/v1/connections/:id/sync', async (request, reply) => {
    if (!resolvedRunner) {
      return reply.code(503).send({ ok: false, error: 'collector_runner_not_configured' });
    }
    const result = await resolvedRunner.syncConnection(request.params.id, request.body || {});
    if (result?.found === false || result?.error === 'connection_not_found') {
      return reply.code(404).send({
        ok: false,
        error: 'connection_not_found',
        connectionId: request.params.id,
      });
    }
    const connection = store.listConnectionMetadata({ connectionId: request.params.id })[0] || null;
    return reply.code(200).send(redactSecrets({ ...result, connection: presentConnection(connection) }));
  });

  app.post('/api/v1/sync', async (request, reply) => {
    if (!resolvedRunner) {
      return reply.code(503).send({ ok: false, error: 'collector_runner_not_configured' });
    }
    const summary = await resolvedRunner.syncAll(request.body || {});
    const settings = store.getSyncSettings();
    return reply.code(200).send(
      redactSecrets({
        ...summary,
        syncSettings: settings,
        connections: store.listConnections().map((conn) => presentConnection(conn, settings)),
      }),
    );
  });
}
