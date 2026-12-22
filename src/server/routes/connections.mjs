import { randomUUID } from 'node:crypto';
import '../../collectors/builtin-channels.mjs';
import { defaultChannelRegistry } from '../../collectors/channel-registry.mjs';
import { resolveCollectorType } from '../../collectors/runner.mjs';
import { describeMailConnection, mailDriver, normalizeMailRegistration } from '../../collectors/mail-connections.mjs';
import { hasSensitiveData, redactSecrets } from '../../db/credentials.mjs';
import { normalizeSyncIntervalMs, resolveConnectionSyncSchedule } from '../../db/sync-settings.mjs';
import { feishuClient } from '../../feishu.mjs';
import { getLocalTimeParts } from '../../notify/scheduler.mjs';
import { constantTimeEqual, extractBearerToken } from '../auth.mjs';
import { runConnectionProbe, runModelPreflight, testDraftConnection } from '../preflight.mjs';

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
  'dingtalk',
  'robotCode',
  'robot_code',
  'apiOrigin',
  'api_origin',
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
      const utility = body.utility !== undefined ? body.utility : null;
      const failover = body.failover !== undefined ? body.failover : null;
      const settings = store.saveModelSettings({ primary, review, utility, failover });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'model_settings_updated',
        severity: 'info',
        actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
        targetType: 'model',
        targetId: settings.primary?.model || settings.primary?.provider || 'model',
        summary: `模型配置已更新：主模型 ${settings.primary?.provider}/${settings.primary?.model}${settings.utility?.enabled ? `，辅助提取 ${settings.utility?.provider}/${settings.utility?.model}` : ''}${settings.review?.enabled ? `，独立复核 ${settings.review?.provider}/${settings.review?.model}` : ''}${settings.failover?.enabled ? `，已配置 ${settings.failover.providers.length} 个降级备选` : ''}`,
        details: {
          primaryProvider: settings.primary?.provider,
          primaryModel: settings.primary?.model,
          utilityEnabled: Boolean(settings.utility?.enabled),
          reviewEnabled: Boolean(settings.review?.enabled),
          failoverEnabled: Boolean(settings.failover?.enabled),
          failoverCount: settings.failover?.providers?.length || 0,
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

  // ── Pre-Save Connection Connectivity Test ─────────────────────────────────
  app.post('/api/v1/connections/test', async (request, reply) => {
    const body = request.body || {};
    const result = await testDraftConnection({
      kind: body.kind,
      body,
      fetchImpl: feishuDiscoveryFetch,
    });
    const { statusCode, ...payload } = result;
    return reply.code(statusCode || (result.ok ? 200 : 400)).send(redactSecrets(payload));
  });

  // ── Feishu Group Chat Discovery (Zero-Friction Chat Picker) ───────────────
  app.post('/api/v1/feishu/chats/discover', async (request, reply) => {
    const body = request.body || {};
    let appId = String(body.appId || '').trim();
    let appSecret = String(body.appSecret || '').trim();
    let baseUrl = String(body.baseUrl || '').trim();

    if ((!appId || !appSecret) && body.connectionId) {
      const loaded = store.loadConnectionCredential(String(body.connectionId));
      const creds = loaded?.data || loaded?.secret || {};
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
    const collectorType = resolveCollectorType(conn, null, { kind: conn.credentialKind });
    const driver = mailDriver(collectorType);
    const mail = describeMailConnection(store, conn, driver);
    const syncSchedule = resolveConnectionSyncSchedule(conn, settings);
    const webhookPath = conn.channel === 'webhook' ? `/api/v1/webhooks/${encodeURIComponent(conn.id)}/ingest` : null;
    const descriptor = defaultChannelRegistry.get(collectorType) || defaultChannelRegistry.get(conn.channel);
    const liveRealtime = resolvedRunner?.getRealtimeStatus?.(conn.id) || null;
    const realtime = descriptor?.supportsRealtime
      ? {
          supported: true,
          enabled: conn.scope?.realtime !== false && conn.status === 'active',
          active: Boolean(liveRealtime?.active),
          state: liveRealtime?.state || (conn.status === 'active' ? 'ready' : conn.status),
          startedAt: liveRealtime?.startedAt || null,
          lastEventAt: liveRealtime?.lastEventAt || null,
          lastError: liveRealtime?.lastError || null,
          missing: Array.isArray(liveRealtime?.missing) ? liveRealtime.missing : [],
        }
      : null;
    return redactSecrets({
      ...conn,
      ...(mail ? { mail } : {}),
      ...(webhookPath ? { webhookPath } : {}),
      ...(realtime ? { realtime } : {}),
      syncSchedule,
    });
  }

  app.get('/api/v1/channels', async () => {
    const realtimeStatuses = resolvedRunner?.getRealtimeStatuses?.() || {};
    return redactSecrets({
      ok: true,
      channels: defaultChannelRegistry.describeChannels(),
      notify: defaultChannelRegistry.diagnoseNotifyEnv(process.env),
      connections: defaultChannelRegistry.diagnoseConnections({
        store,
        realtimeStatuses,
      }),
    });
  });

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
    const descriptor = defaultChannelRegistry.get(kind);
    let entry;
    try {
      if (descriptor && typeof descriptor.normalizeRegistration === 'function') {
        entry = descriptor.normalizeRegistration(body);
      } else {
        return reply.code(400).send({ ok: false, error: 'invalid_source_kind' });
      }
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    const { generatedSecret, ...connEntry } = entry;
    const connId = `conn_${descriptor.id}_${randomUUID().slice(0, 10)}`;
    const conn = store.upsertConnectionConfig({ id: connId, ...connEntry });
    if (descriptor.id === 'webhook') {
      store.recordAuditEvent?.({
        category: 'config',
        action: 'webhook_source_created',
        severity: 'info',
        actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
        targetType: 'connection',
        targetId: connId,
        summary: `已创建通用 Agent / Webhook 接收端点（${connEntry.displayName}）`,
      });
      return reply.code(201).send({
        ok: true,
        connection: presentConnection(conn),
        webhook: {
          connectionId: connId,
          ingestPath: `/api/v1/webhooks/${encodeURIComponent(connId)}/ingest`,
          secretHeader: 'X-BriefDesk-Webhook-Secret',
          secret: generatedSecret,
        },
      });
    }
    return reply.code(201).send({ ok: true, connection: presentConnection(conn) });
  });

  // ── Generic Push Webhook / External Agent Report Ingest ───────────────────
  const MAX_WEBHOOK_ITEMS = 50;
  const MAX_WEBHOOK_TEXT_BYTES = 65_536;

  app.post('/api/v1/webhooks/:connectionId/ingest', async (request, reply) => {
    const connectionId = String(request.params.connectionId || '').trim();
    const connMeta = store.listConnectionMetadata({ connectionId })[0] || null;
    if (!connMeta || connMeta.channel !== 'webhook') {
      return reply.code(404).send({ ok: false, error: 'webhook_connection_not_found' });
    }
    if (connMeta.status === 'revoked') {
      return reply.code(403).send({ ok: false, error: 'webhook_connection_revoked' });
    }
    if (connMeta.status === 'paused') {
      return reply.code(403).send({ ok: false, error: 'webhook_connection_paused' });
    }

    const loaded = store.loadConnectionCredential(connectionId);
    const credData = loaded?.data || loaded?.secret || {};
    const expectedSecret = String(credData.webhookSecret || credData.secret || '').trim();
    const suppliedHeader = String(request.headers['x-briefdesk-webhook-secret'] || '').trim();
    const suppliedBearer = extractBearerToken(request.headers.authorization) || '';
    const suppliedSecret = suppliedHeader || suppliedBearer;

    if (!expectedSecret || !suppliedSecret || !constantTimeEqual(suppliedSecret, expectedSecret)) {
      store.recordAuditEvent?.({
        category: 'access',
        action: 'webhook_auth_failed',
        severity: 'block',
        actor: 'webhook',
        targetType: 'connection',
        targetId: connectionId,
        summary: `Webhook 推送鉴权失败（${connMeta.displayName || connectionId}）`,
      });
      return reply.code(401).send({ ok: false, error: 'invalid_webhook_secret' });
    }

    const body = request.body || {};
    const rawItems = Array.isArray(body.items)
      ? body.items
      : Array.isArray(body.events)
        ? body.events
        : Array.isArray(body)
          ? body
          : body && typeof body === 'object'
            ? [body]
            : [];

    if (rawItems.length === 0) {
      return reply.code(400).send({ ok: false, error: 'webhook_items_required' });
    }
    if (rawItems.length > MAX_WEBHOOK_ITEMS) {
      return reply.code(413).send({ ok: false, error: 'webhook_batch_too_large', maxItems: MAX_WEBHOOK_ITEMS });
    }

    const nowIsoStr = new Date().toISOString();
    const sources = [];
    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const item = rawItems[idx];
      if (!item || typeof item !== 'object') continue;
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
      let text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!text) {
        const parts = [];
        if (title) parts.push(title);
        if (summary) parts.push(summary);
        const structured = item.payload ?? item.data ?? item.metrics ?? null;
        if (structured !== null && structured !== undefined) {
          parts.push(typeof structured === 'string' ? structured : JSON.stringify(structured, null, 2));
        }
        text = parts.join('\n\n').trim() || JSON.stringify(item, null, 2);
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_WEBHOOK_TEXT_BYTES) {
        text = text.slice(0, 16_000) + '\n…[truncated]';
      }

      const nativeId = String(item.id || item.nativeId || `wh_${Date.now()}_${idx}_${randomUUID().slice(0, 6)}`).slice(0, 160);
      const senderName = String(item.sender || item.agentName || item.source || connMeta.displayName || 'Webhook Agent').trim().slice(0, 120);
      const senderNativeId = String(item.senderId || senderName.toLowerCase().replace(/\s+/g, '_')).slice(0, 120);
      const occurredAt =
        typeof item.occurredAt === 'string' && !Number.isNaN(Date.parse(item.occurredAt))
          ? item.occurredAt
          : nowIsoStr;

      sources.push({
        nativeId,
        version: 1,
        channel: 'webhook',
        occurredAt,
        allowedScope: 'default',
        sender: {
          channel: 'webhook',
          tenantKey: connectionId,
          nativeId: senderNativeId,
          displayName: senderName,
        },
        metadata: {
          ...(title ? { subject: title } : {}),
          ...(item.project ? { project: String(item.project).trim() } : {}),
          ...(item.metadata && typeof item.metadata === 'object' ? redactSecrets(item.metadata) : {}),
        },
        text,
      });
    }

    if (sources.length === 0) {
      return reply.code(400).send({ ok: false, error: 'webhook_items_required' });
    }

    const projectName = String(
      body.project || rawItems[0]?.project || connMeta.scope?.defaultProjectName || connMeta.displayName || 'Webhook 汇报',
    ).trim();

    const ingested = await store.ingestSources({
      connection: {
        id: connectionId,
        channel: 'webhook',
        tenantKey: connMeta.tenantKey || '',
        displayName: connMeta.displayName || connectionId,
      },
      project: projectName ? { id: `proj_wh_${connectionId}`, name: projectName } : null,
      sources,
      cursor: {
        scopeKey: 'webhook_push',
        value: nowIsoStr,
        coverageStatus: 'complete',
      },
      jobType: 'judge_case',
      enqueueIfAllDuplicate: false,
    });

    store.updateConnectionStatus({ connectionId, status: 'active', touchLastSyncedAt: true });
    store.recordAuditEvent?.({
      category: 'config',
      action: 'webhook_ingested',
      severity: 'info',
      actor: 'webhook',
      targetType: 'connection',
      targetId: connectionId,
      summary: `Webhook「${connMeta.displayName || connectionId}」接收 ${ingested.insertedCount ?? sources.length} 条外部汇报并入队审核`,
      details: {
        received: sources.length,
        inserted: ingested.insertedCount ?? sources.length,
        duplicate: ingested.duplicateCount ?? 0,
      },
    });

    return reply.code(200).send({
      ok: true,
      connectionId,
      receivedCount: sources.length,
      insertedCount: ingested.insertedCount ?? sources.length,
      duplicateCount: ingested.duplicateCount ?? 0,
      jobId: ingested.job?.id || null,
    });
  });

  // ── Webhook Test Push (from authenticated Web Console) ────────────────────
  app.post('/api/v1/webhooks/:connectionId/test', async (request, reply) => {
    const connectionId = String(request.params.connectionId || '').trim();
    const connMeta = store.listConnectionMetadata({ connectionId })[0] || null;
    if (!connMeta || connMeta.channel !== 'webhook') {
      return reply.code(404).send({ ok: false, error: 'webhook_connection_not_found' });
    }
    if (connMeta.status === 'revoked') {
      return reply.code(403).send({ ok: false, error: 'webhook_connection_revoked' });
    }

    const nowIsoStr = new Date().toISOString();
    const projectName = String(connMeta.scope?.defaultProjectName || connMeta.displayName || 'Webhook 测试').trim();
    const ingested = await store.ingestSources({
      connection: {
        id: connectionId,
        channel: 'webhook',
        tenantKey: connMeta.tenantKey || '',
        displayName: connMeta.displayName || connectionId,
      },
      project: projectName ? { id: `proj_wh_${connectionId}`, name: projectName } : null,
      sources: [
        {
          nativeId: `wh_test_${Date.now()}_${randomUUID().slice(0, 6)}`,
          version: 1,
          channel: 'webhook',
          occurredAt: nowIsoStr,
          allowedScope: 'default',
          sender: {
            channel: 'webhook',
            tenantKey: connectionId,
            nativeId: 'briefdesk_webhook_test',
            displayName: 'BriefDesk 测试助手',
          },
          metadata: {
            subject: 'Webhook 连通性测试消息',
            project: projectName,
            testPush: true,
          },
          text: `Webhook「${connMeta.displayName || connectionId}」测试推送成功（${nowIsoStr}）。外部 Agent 或自动化脚本发来的结构化汇报会沿同一路径进入 BriefDesk 审核队列。`,
        },
      ],
      cursor: {
        scopeKey: 'webhook_push',
        value: nowIsoStr,
        coverageStatus: 'complete',
      },
      jobType: 'judge_case',
      enqueueIfAllDuplicate: false,
    });

    store.updateConnectionStatus({ connectionId, status: 'active', touchLastSyncedAt: true });
    store.recordAuditEvent?.({
      category: 'config',
      action: 'webhook_test_pushed',
      severity: 'info',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
      targetType: 'connection',
      targetId: connectionId,
      summary: `已向 Webhook「${connMeta.displayName || connectionId}」发送测试推送`,
    });

    return reply.code(200).send({
      ok: true,
      connectionId,
      receivedCount: 1,
      insertedCount: ingested.insertedCount ?? 1,
      jobId: ingested.job?.id || null,
    });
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

  app.patch('/api/v1/connections/:id', async (request, reply) => {
    const connectionId = String(request.params.id || '').trim();
    const existing = store.listConnectionMetadata({ connectionId })[0] || null;
    if (!existing) {
      return reply.code(404).send({ ok: false, error: 'connection_not_found' });
    }
    const body = request.body || {};
    const scopePatch = {};
    if (body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope)) {
      Object.assign(scopePatch, body.scope);
    }
    for (const field of [
      'folders',
      'labelIds',
      'chatIds',
      'conversationIds',
      'approvedRooms',
      'organizationName',
      'defaultProjectName',
      'lookbackDays',
      'realtime',
    ]) {
      if (body[field] !== undefined) {
        scopePatch[field] = body[field];
      }
    }
    if (scopePatch.organizationName !== undefined && scopePatch.organizationName !== null) {
      if (typeof scopePatch.organizationName !== 'string' || scopePatch.organizationName.length > 120) {
        return reply.code(400).send({ ok: false, error: 'invalid_organization_name' });
      }
      scopePatch.organizationName = scopePatch.organizationName.trim();
    }
    if (scopePatch.defaultProjectName !== undefined && scopePatch.defaultProjectName !== null) {
      if (typeof scopePatch.defaultProjectName !== 'string' || scopePatch.defaultProjectName.length > 120) {
        return reply.code(400).send({ ok: false, error: 'invalid_project_name' });
      }
      scopePatch.defaultProjectName = scopePatch.defaultProjectName.trim();
    }
    if (scopePatch.lookbackDays !== undefined && scopePatch.lookbackDays !== null) {
      const days = Number(scopePatch.lookbackDays);
      if (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 90) {
        return reply.code(400).send({ ok: false, error: 'invalid_lookback_days' });
      }
      scopePatch.lookbackDays = days;
    }

    const credential = extractCredentialFromRequestBody(body, existing.credentialKind || existing.channel);
    if (
      existing.channel === 'webhook' &&
      credential?.secret !== undefined &&
      (typeof credential.secret !== 'string' || credential.secret.trim().length < 12)
    ) {
      return reply.code(400).send({ ok: false, error: 'invalid_webhook_secret' });
    }

    try {
      const updated = store.updateConnectionDetails({
        connectionId,
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        scopePatch: Object.keys(scopePatch).length > 0 ? scopePatch : null,
        credential: credential && typeof credential === 'object' ? credential : undefined,
        reactivate: Boolean(body.reactivate),
      });
      if (!updated) {
        return reply.code(404).send({ ok: false, error: 'connection_not_found' });
      }
      store.recordAuditEvent?.({
        category: 'config',
        action: 'connection_updated',
        severity: 'info',
        actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
        targetType: 'connection',
        targetId: connectionId,
        summary: `已更新来源「${updated.displayName || connectionId}」${credential ? '（含凭证更新）' : ''}`,
        details: { channel: updated.channel, updatedCredential: Boolean(credential) },
      });
      return reply.code(200).send({ ok: true, connection: presentConnection(updated) });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/connections/:id/revoke', async (request, reply) => {
    const connectionId = String(request.params.id || '').trim();
    const res = store.revokeConnection({ connectionId });
    if (!res?.found) {
      return reply.code(404).send({ ok: false, error: 'connection_not_found' });
    }
    store.recordAuditEvent?.({
      category: 'access',
      action: 'connection_revoked',
      severity: 'warn',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
      targetType: 'connection',
      targetId: connectionId,
      summary: `已撤权停用来源「${res.connection?.displayName || connectionId}」`,
      details: { channel: res.connection?.channel || null },
    });
    return reply.code(200).send({
      ok: true,
      revoked: true,
      alreadyRevoked: Boolean(res.alreadyRevoked),
      connection: presentConnection(res.connection),
    });
  });

  app.delete('/api/v1/connections/:id', async (request, reply) => {
    const connectionId = String(request.params.id || '').trim();
    const res = store.deleteConnection({ connectionId });
    if (!res?.found) {
      return reply.code(404).send({ ok: false, error: 'connection_not_found' });
    }
    store.recordAuditEvent?.({
      category: 'access',
      action: 'connection_deleted',
      severity: 'warn',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
      targetType: 'connection',
      targetId: connectionId,
      summary: `已删除来源「${res.connection?.displayName || connectionId}」并清除本地加密凭证`,
      details: {
        channel: res.connection?.channel || null,
        mode: res.mode,
        retractedSources: res.retractedSources,
      },
    });
    return reply.code(200).send({
      ok: true,
      deleted: true,
      mode: res.mode,
      retractedSources: res.retractedSources,
      connectionId,
    });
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
      'conversationIds',
      'realtime',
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
