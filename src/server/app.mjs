import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerUiAssetRoutes } from './ui-assets.mjs';
import { createCollectorRunner, resolveCollectorType } from '../collectors/runner.mjs';
import { describeMailConnection, mailDriver, normalizeMailRegistration } from '../collectors/mail-connections.mjs';
import { projectCalendarBrief } from '../collectors/msgraph-calendar.mjs';
import { hasSensitiveData, redactSecrets } from '../db/credentials.mjs';
import { createStore } from '../db/store.mjs';
import { readEvidenceFile } from '../db/vault.mjs';
import { createFeishuDocumentTitleResolver } from '../feishu-documents.mjs';
import { feishuClient } from '../feishu.mjs';
import { computeColdStartContacts, recomputeIdentitySuggestions } from '../identity/matcher.mjs';
import {
  calibrateScoringWeights,
  extractEmailSignatureAttributes,
  recomputeIdentitySuggestionsWithP2,
} from '../identity/p2-assist.mjs';
import { createProvider } from '../model/provider.mjs';
import { generateMonitoringReport } from '../monitoring/analyzer.mjs';
import { collectMonitoring } from '../monitoring/collector.mjs';
import { createMonitoringStore } from '../monitoring/store.mjs';
import { createFeishuNotifier } from '../notify/feishu-notifier.mjs';
import {
  getLocalTimeParts,
  listDailyBriefRuns,
  listNotificationRules,
  runNotificationSchedule,
  upsertNotificationRules,
} from '../notify/scheduler.mjs';
import { generateReplyDraft } from '../pipeline/draft.mjs';
import { extractBearerToken, registerAuthGuard } from './auth.mjs';
import { runConnectionProbe, runModelPreflight } from './preflight.mjs';
import { processNextJob } from './worker.mjs';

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

function extractCredentialFromRequestBody(body, channel) {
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

export function buildApp({
  dbPath = ':memory:',
  vaultDir,
  store: externalStore = null,
  provider = createProvider('mock'),
  reviewProvider = provider,
  logger = false,
  masterKey = null,
  keyFilePath = null,
  keyVersion = 1,
  requireAuth = false,
  adminKey = process.env.BRIEFDESK_ADMIN_KEY || null,
  probeConnection = null,
  connectionProbers = null,
  collectorRunner = null,
  collectorRunnerOptions = null,
  notifier = null,
  notifierOptions = null,
  monitoringFetch = fetch,
  feishuDocumentFetch = fetch,
  feishuDocumentClientFactory = null,
  monitoringNow = Date.now,
  serveUi = true,
  workspaceMode = 'workspace',
} = {}) {
  if (!externalStore && !vaultDir) throw new Error('vaultDir is required');

  const ownStore = !externalStore;
  const store = externalStore || createStore({ dbPath, vaultDir, masterKey, keyFilePath, keyVersion });
  let monitoringStoreInstance = null;
  function getMonitoringStore() {
    if (!monitoringStoreInstance) {
      monitoringStoreInstance = createMonitoringStore(store.db);
    }
    return monitoringStoreInstance;
  }
  const resolvedRunner =
    typeof collectorRunner === 'function'
      ? collectorRunner({ store, provider, reviewProvider })
      : collectorRunner || (collectorRunnerOptions ? createCollectorRunner({ store, ...collectorRunnerOptions }) : null);
  const resolvedNotifier =
    typeof notifier === 'function'
      ? notifier({ store })
      : notifier || (notifierOptions ? createFeishuNotifier({ store, ...notifierOptions }) : null);
  const app = Fastify({
    logger,
    requestTimeout: 60_000,
    connectionTimeout: 15_000,
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    const contentType = String(reply.getHeader('content-type') || '');
    if (contentType.includes('text/html')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
      );
    }
    return payload;
  });

  app.decorate('store', store);
  app.decorate('collectorRunner', resolvedRunner);
  app.decorate('notifier', resolvedNotifier);
  registerAuthGuard(app, { store, requireAuth, adminKey });

  const documentTitles = createFeishuDocumentTitleResolver({
    vaultDir: store.vaultDir || vaultDir || null,
  });

  const documentClientCache = new Map();

  async function documentClient(connectionId) {
    if (typeof feishuDocumentClientFactory === 'function') {
      return feishuDocumentClientFactory(connectionId);
    }
    const connection = store.listConnectionMetadata({ connectionId })[0] || null;
    if (!connection || connection.status === 'revoked') {
      documentClientCache.delete(connectionId);
      return null;
    }
    const cacheKey = `${connection.credentialUpdatedAt || ''}|${connection.credentialKeyVersion ?? ''}`;
    const cached = documentClientCache.get(connectionId);
    if (cached && cached.cacheKey === cacheKey) {
      return cached.client;
    }
    const credential = store.loadConnectionCredential({ connectionId })?.data || null;
    if (!credential?.appId || !credential?.appSecret) return null;
    const client = feishuClient({
      appId: credential.appId,
      appSecret: credential.appSecret,
      fetchRequest: feishuDocumentFetch,
      maxRetries: 0,
      requestTimeoutMs: 3_000,
    });
    if (documentClientCache.size >= 32) documentClientCache.clear();
    documentClientCache.set(connectionId, { cacheKey, client });
    return client;
  }

  async function withDocumentMetadata(item) {
    if (!item || !Array.isArray(item.evidence)) return item;
    const evidence = await Promise.all(item.evidence.map(async (entry) => {
      if (
        entry.channel !== 'feishu' ||
        !entry.authorized ||
        entry.availability !== 'available' ||
        !entry.connectionId ||
        typeof entry.originalText !== 'string'
      ) {
        return entry;
      }
      const documentLinks = await documentTitles.resolveLinks({
        connectionId: entry.connectionId,
        text: entry.originalText,
        clientProvider: documentClient,
      });
      return documentLinks.length ? { ...entry, documentLinks } : entry;
    }));
    return { ...item, evidence };
  }

  app.addHook('onClose', async () => {
    if (resolvedRunner && typeof resolvedRunner.stop === 'function') {
      resolvedRunner.stop();
      if (typeof resolvedRunner.whenIdle === 'function') {
        await resolvedRunner.whenIdle().catch(() => {});
      }
    }
    if (ownStore) {
      store.close();
    }
  });

  // ── Health & Diagnostics ──────────────────────────────────────────────────
  app.get('/api/v1/health', async () => {
    const stats = store.getStats();
    return {
      ok: true,
      service: 'briefdesk-api',
      requireAuth: Boolean(requireAuth),
      workspaceMode: workspaceMode === 'demo' ? 'demo' : 'workspace',
      sampleData: workspaceMode === 'demo',
      model: { provider: provider.name, model: provider.model },
      modelPreflight: store.getLatestModelPreflight(),
      ...stats,
    };
  });

  // ── Instance Pairing Codes & Revocable Device Sessions ────────────────────
  app.post('/api/v1/pairing/codes', async (request, reply) => {
    if (requireAuth && request.auth?.type !== 'admin') {
      return reply.code(403).send({ ok: false, error: 'admin_required' });
    }
    const body = request.body || {};
    try {
      const createdBy =
        body.createdBy ||
        (request.auth?.type === 'session' ? request.auth.session.deviceName : 'admin');
      const result = store.createPairingCode({
        deviceName: body.deviceName || '',
        createdBy,
        ttlMs: body.ttlMs ?? null,
        ttlSeconds: body.ttlSeconds ?? null,
        expiresAt: body.expiresAt ?? null,
      });
      return reply.code(200).send({
        ok: true,
        ...result,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/pairing/exchange', async (request, reply) => {
    const body = request.body || {};
    const result = store.exchangePairingCode({
      code: body.code,
      deviceName: body.deviceName || '',
      platform: body.platform || 'macos',
    });
    if (!result.ok) {
      return reply.code(result.statusCode || 401).send({
        ok: false,
        error: result.error,
      });
    }
    return reply.code(200).send({
      ok: true,
      session: result.session,
      token: result.token,
    });
  });

  app.get('/api/v1/sessions', async (request) => {
    const status = request.query?.status || null;
    return {
      ok: true,
      sessions: store.listDeviceSessions({ status }),
    };
  });

  app.post('/api/v1/sessions/:id/revoke', async (request, reply) => {
    if (requireAuth && request.auth?.type !== 'admin') {
      const ownSessionId = request.auth?.type === 'session' ? request.auth.session?.id : null;
      if (!ownSessionId || ownSessionId !== request.params.id) {
        return reply.code(403).send({ ok: false, error: 'admin_required' });
      }
    }
    const result = store.revokeDeviceSession({ sessionId: request.params.id });
    if (!result.found) {
      return reply.code(404).send({ ok: false, error: 'session_not_found' });
    }
    return reply.code(200).send({
      ok: true,
      revoked: true,
      alreadyRevoked: Boolean(result.alreadyRevoked),
      session: result.session,
    });
  });

  // ── Model Preflight Check ─────────────────────────────────────────────────
  app.post('/api/v1/preflight/model', async (request) => {
    const body = request.body || {};
    const targetProvider = body.role === 'review' ? reviewProvider : provider;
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

  // ── Connections & Sync Coverage Status ────────────────────────────────────
  function presentConnection(conn) {
    if (!conn) return null;
    const driver = mailDriver(resolveCollectorType(conn, null, { kind: conn.credentialKind }));
    const mail = describeMailConnection(store, conn, driver);
    return redactSecrets(mail ? { ...conn, mail } : conn);
  }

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

  app.get('/api/v1/connections', async () => {
    return {
      ok: true,
      connections: store.listConnections().map(presentConnection),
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
    ]) {
      if (body[scopeField] !== undefined && baseScope[scopeField] === undefined) {
        baseScope[scopeField] = body[scopeField];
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
    return reply.code(200).send(
      redactSecrets({
        ...summary,
        connections: store.listConnections().map(presentConnection),
      }),
    );
  });

  // ── Source Ingest (atomic vault + single SQLite transaction) ──────────────
  const MAX_INGEST_BATCH = 500;
  app.post('/api/v1/ingest', async (request, reply) => {
    const body = request.body || {};
    if (!body.connection?.id || !body.connection?.channel || !Array.isArray(body.sources) || !body.sources.length) {
      return reply.code(400).send({ ok: false, error: 'invalid_ingest_payload' });
    }
    if (body.sources.length > MAX_INGEST_BATCH) {
      return reply.code(413).send({
        ok: false,
        error: 'ingest_batch_too_large',
        maxSources: MAX_INGEST_BATCH,
      });
    }
    const result = await store.ingestSources({
      connection: body.connection,
      project: body.project || null,
      sources: body.sources,
      cursor: body.cursor || null,
      jobType: body.jobType || 'judge_case',
      jobDedupeKey: body.jobDedupeKey || null,
    });
    return reply.code(200).send({ ok: true, ...result });
  });

  // ── Trigger one background judgment job (for local/dev & testing) ─────────
  app.post('/api/v1/jobs/process-next', async (request) => {
    const body = request.body || {};
    const outcome = await processNextJob({
      store,
      provider,
      reviewProvider,
      workerId: body.workerId || 'api-inline-worker',
      leaseMs: body.leaseMs || 30_000,
    });
    return { ok: true, ...outcome };
  });

  // ── Brief, Work Item Provenance & Drafts ──────────────────────────────────
  app.get('/api/v1/brief', async (request, reply) => {
    const query = request.query || {};
    try {
      const result = store.queryBrief({
        groupBy: query.groupBy || null,
        status: query.status || 'all',
        q: query.q || '',
        limit: query.limit ?? null,
        cursor: query.cursor ?? null,
      });
      const calendar = await projectCalendarBrief(store, result.items);
      if (calendar && requireAuth && request.auth?.type === 'session') {
        const token = extractBearerToken(request.headers.authorization);
        if (!store.verifySessionToken({ token, touchLastSeen: false }).valid) {
          return reply.code(401).send({ ok: false, error: 'session_revoked_or_invalid' });
        }
      }
      return { ok: true, ...result, ...(calendar ? { calendar } : {}) };
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/v1/work-items/:id', async (request, reply) => {
    const loadedItem = await store.getWorkItemWithEvidence(request.params.id);
    const item = await withDocumentMetadata(loadedItem);
    if (!item) return reply.code(404).send({ ok: false, error: 'work_item_not_found' });
    return { ok: true, item };
  });

  app.get('/api/v1/work-items/:id/draft', async (request, reply) => {
    const draftInfo = store.getWorkItemDraft(request.params.id);
    if (!draftInfo) return reply.code(404).send({ ok: false, error: 'work_item_not_found' });
    return { ok: true, ...draftInfo };
  });

  app.put('/api/v1/work-items/:id/draft', async (request, reply) => {
    const body = request.body || {};
    try {
      const updatedBy =
        body.updatedBy ||
        (request.auth?.type === 'session' ? request.auth.session.deviceName : 'user');
      const saveOpts = {
        workItemId: request.params.id,
        content: body.content,
        sourceVersionsKey: body.sourceVersionsKey ?? null,
        updatedBy,
      };
      if (Object.hasOwn(body, 'expectedUpdatedAt')) {
        saveOpts.expectedUpdatedAt = body.expectedUpdatedAt;
      }
      if (Object.hasOwn(body, 'expectedRevision')) {
        saveOpts.expectedRevision = body.expectedRevision;
      }
      const saved = store.saveWorkItemDraft(saveOpts);
      return reply.code(200).send({ ok: true, ...saved });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status =
        msg === 'work_item_not_found'
          ? 404
          : msg === 'draft_conflict'
            ? 409
            : msg === 'source_authorization_revoked'
              ? 403
              : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/work-items/:id/draft/generate', async (request, reply) => {
    const body = request.body || {};
    const updatedBy =
      body.updatedBy ||
      (request.auth?.type === 'session' ? `${request.auth.session.deviceName}:ai-draft` : 'ai-draft');
    const result = await generateReplyDraft({
      store,
      workItemId: request.params.id,
      provider,
      tone: body.tone || 'professional',
      instruction: body.instruction || '',
      allowedSourceIds: Array.isArray(body.allowedSourceIds) ? body.allowedSourceIds : null,
      persist: body.persist === true,
      updatedBy,
    });
    const { statusCode, ...payload } = result;
    return reply.code(statusCode || (result.ok ? 200 : 400)).send(payload);
  });

  app.get('/api/v1/work-items/:id/runs', async (request, reply) => {
    const existing = store.db.prepare('SELECT id FROM work_item WHERE id = ?').get(request.params.id);
    if (!existing) return reply.code(404).send({ ok: false, error: 'work_item_not_found' });
    const limit = request.query?.limit ? Number(request.query.limit) : 50;
    const runs = store.listJudgmentRuns({ workItemId: request.params.id, limit });
    return { ok: true, workItemId: request.params.id, runs };
  });

  app.post('/api/v1/work-items/:id/replay', async (request, reply) => {
    const body = request.body || {};
    const allowedSourceIds = Array.isArray(body.allowedSourceIds) ? body.allowedSourceIds : null;
    const apply = body.apply !== undefined ? Boolean(body.apply) : true;
    try {
      const result = store.replayWorkItem({
        workItemId: request.params.id,
        currentAllowedSourceIds: allowedSourceIds,
        apply,
      });
      return reply.code(200).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'work_item_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/work-items/:id/decisions', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey =
      request.headers['idempotency-key'] ||
      body.idempotencyKey ||
      body.idempotency_key;
    try {
      const result = store.recordDecision({
        workItemId: request.params.id,
        action: body.action,
        note: body.note || '',
        decidedBy:
          body.decidedBy ||
          (request.auth?.type === 'session' ? request.auth.session.deviceName : 'user'),
        idempotencyKey,
      });
      return reply.code(result.created ? 201 : 200).send({ ok: true, ...result });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status =
        msg === 'work_item_not_found'
          ? 404
          : msg === 'idempotency_key_conflict'
            ? 409
            : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  // ── Cross-Channel Identity & Customer Timeline Endpoints ──────────────────
  app.get('/api/v1/people', async (request) => {
    const q = request.query || {};
    const limit = q.limit ? Number(q.limit) : 100;
    const includeMerged = q.includeMerged === 'true' || q.includeMerged === '1';
    return {
      ok: true,
      people: store.listPeople({ limit, includeMerged }),
    };
  });

  app.get('/api/v1/people/:id', async (request, reply) => {
    const details = await store.getPersonTimeline(request.params.id);
    if (!details) return reply.code(404).send({ ok: false, error: 'person_not_found' });
    return {
      ok: true,
      person: details.person,
      timeline: details.timeline,
      projects: details.projects,
      workItems: details.workItems,
      relatedPeople: details.relatedPeople,
      sourceNotices: details.sourceNotices,
    };
  });

  app.get('/api/v1/people/:id/timeline', async (request, reply) => {
    const details = await store.getPersonTimeline(request.params.id);
    if (!details) return reply.code(404).send({ ok: false, error: 'person_not_found' });
    return {
      ok: true,
      personId: details.person.id,
      redirectedFrom: details.person.redirectedFrom,
      person: details.person,
      timeline: details.timeline,
      projects: details.projects,
      workItems: details.workItems,
      relatedPeople: details.relatedPeople,
      sourceNotices: details.sourceNotices,
    };
  });

  app.post('/api/v1/people/:id/self', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.setPersonSelf({
        personId: request.params.id,
        isSelf: body.isSelf !== undefined ? Boolean(body.isSelf) : true,
        decidedBy: body.decidedBy || 'user',
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'person_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.get('/api/v1/identity-suggestions', async (request) => {
    const q = request.query || {};
    const limit = q.limit != null ? Number(q.limit) : null;
    const weeklyCap = q.weeklyCap != null ? Number(q.weeklyCap) : null;
    return { ok: true, suggestions: store.listIdentitySuggestions({ limit, weeklyCap }) };
  });

  app.post('/api/v1/identity-suggestions/recompute', async (request) => {
    const body = request.body || {};
    const weeklyCap = body.weeklyCap !== undefined ? body.weeklyCap : 5;
    const minScore = body.minScore !== undefined ? Number(body.minScore) : 6;
    const days = body.days !== undefined ? Number(body.days) : 90;
    const coldStartLimit = body.coldStartLimit !== undefined ? Number(body.coldStartLimit) : 20;

    const recomputeResult = recomputeIdentitySuggestions(store, {
      weeklyCap,
      minScore,
      pinyinMap: body.pinyinMap || null,
    });
    const coldStartContacts = computeColdStartContacts(store, {
      days,
      limit: coldStartLimit,
    });

    return {
      ...recomputeResult,
      coldStartContacts,
    };
  });

  app.post('/api/v1/identity-suggestions/:id/decision', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    try {
      const res = store.decideIdentitySuggestion({
        identityId: request.params.id,
        personId: body.personId,
        decision: body.decision,
        decidedBy: body.decidedBy || 'user',
        idempotencyKey,
      });
      return reply.code(res.ok === false ? 409 : 200).send(res);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/people/:id/merge', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    if (!body.sourcePersonId) return reply.code(400).send({ ok: false, error: 'sourcePersonId_required' });
    try {
      const res = store.mergePeople({
        targetPersonId: request.params.id,
        sourcePersonId: body.sourcePersonId,
        decidedBy: body.decidedBy || 'user',
        reason: body.reason || '',
        idempotencyKey,
      });
      return reply.code(res.ok === false ? 409 : 200).send(res);
    } catch (error) {
      return reply.code(404).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/people/:id/split', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    if (!body.identityId) return reply.code(400).send({ ok: false, error: 'identityId_required' });
    try {
      const res = store.splitIdentityFromPerson({
        personId: request.params.id,
        identityId: body.identityId,
        decidedBy: body.decidedBy || 'user',
        reason: body.reason || '',
        idempotencyKey,
      });
      return reply.code(200).send(res);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/identities/:id/kind', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.setIdentityKind({
        identityId: request.params.id,
        kind: body.kind,
        decidedBy: body.decidedBy || 'user',
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'identity_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  // ── Identity P2 Assisted Resolution Endpoints ─────────────────────────────
  app.post('/api/v1/identity/p2/extract-signature', async (request, reply) => {
    const body = request.body || {};
    const sourceVersionId = body.sourceVersionId || null;

    let svRow = null;
    if (sourceVersionId) {
      svRow = store.db.prepare('SELECT * FROM source_version WHERE id = ?').get(sourceVersionId);
      if (!svRow) {
        return reply.code(404).send({ ok: false, error: 'source_version_not_found' });
      }
    }

    const effectiveIdentityId = body.identityId || svRow?.sender_identity_id || null;
    if (effectiveIdentityId) {
      const ident = store.db.prepare('SELECT id FROM identity WHERE id = ?').get(effectiveIdentityId);
      if (!ident) {
        return reply.code(404).send({ ok: false, error: 'identity_not_found' });
      }
    }

    let emailBody = typeof body.body === 'string' ? body.body : '';
    if (!emailBody && svRow) {
      try {
        const evidence = await readEvidenceFile(store.vaultDir, svRow.file_path, svRow.content_hash);
        emailBody = typeof evidence?.text === 'string' ? evidence.text : '';
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: 'source_evidence_unreadable',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!sourceVersionId && !emailBody) {
      return reply.code(400).send({ ok: false, error: 'sourceVersionId_or_body_required' });
    }

    try {
      const result = await extractEmailSignatureAttributes({
        body: emailBody,
        source: svRow || null,
        sourceId: svRow?.id || sourceVersionId || null,
        allowedScope: svRow?.allowed_scope || body.allowedScope || null,
        connectionId: svRow?.connection_id || body.connectionId || null,
        channel: svRow?.channel || body.channel || 'email',
        outboundApproved: body.outboundApproved,
        outboundPolicy: body.outboundPolicy ?? null,
        approvedSourceIds: body.approvedSourceIds || null,
        approvedScopes: body.approvedScopes || null,
        approvedConnectionIds: body.approvedConnectionIds || null,
        approvedChannels: body.approvedChannels || null,
        provider: body.useModel === false ? null : provider,
        mockHints: body.mockHints || null,
        store,
        identityId: effectiveIdentityId,
        evidenceVersion: svRow?.version ?? body.evidenceVersion ?? 1,
        observedAt: svRow?.occurred_at || body.observedAt || new Date().toISOString(),
        persist: body.persist !== undefined ? Boolean(body.persist) : true,
      });

      return reply.code(200).send({
        ...result,
        identityId: effectiveIdentityId,
        sourceVersionId: svRow?.id || sourceVersionId || null,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/identity/p2/recompute', async (request, reply) => {
    const body = request.body || {};
    const parsedNowMs = body.nowMs !== undefined && body.nowMs !== null ? Number(body.nowMs) : Date.now();
    if (!Number.isFinite(parsedNowMs)) {
      return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
    }

    const enableWeightCalibration = Boolean(body.useCalibratedWeights ?? body.enableWeightCalibration ?? false);
    const adminEnableAutoMerge = Boolean(body.adminEnableAutoMerge ?? body.highConfidenceAutoMerge?.adminEnabled ?? false);
    const calibrationOptions =
      body.calibrationOptions && typeof body.calibrationOptions === 'object' ? body.calibrationOptions : {};

    const outboundPolicy =
      body.outboundPolicy !== undefined
        ? body.outboundPolicy
        : {
            outboundApproved: body.outboundApproved,
            approvedSourceIds: body.outboundApprovedSourceIds ?? body.approvedSourceIds ?? null,
            approvedScopes: body.outboundApprovedScopes ?? body.approvedScopes ?? null,
            approvedConnectionIds: body.outboundApprovedConnectionIds ?? body.approvedConnectionIds ?? null,
            approvedChannels: body.outboundApprovedChannels ?? body.approvedChannels ?? null,
          };

    let highConfidenceAutoMerge = null;
    if (body.highConfidenceAutoMerge && typeof body.highConfidenceAutoMerge === 'object') {
      highConfidenceAutoMerge = { ...body.highConfidenceAutoMerge };
    } else if (adminEnableAutoMerge) {
      highConfidenceAutoMerge = {
        adminEnabled: true,
        ...(body.minAutoMergeScore !== undefined ? { minAutoMergeScore: Number(body.minAutoMergeScore) } : {}),
        ...(body.minPrecision !== undefined ? { minPrecision: Number(body.minPrecision) } : {}),
        ...(body.minSampleCount !== undefined ? { minSampleCount: Number(body.minSampleCount) } : {}),
      };
    }

    if (highConfidenceAutoMerge?.adminEnabled === true && !enableWeightCalibration) {
      const calStats = calibrateScoringWeights(store, calibrationOptions);
      if (highConfidenceAutoMerge.empiricalPrecision === undefined) {
        highConfidenceAutoMerge.empiricalPrecision = calStats.empiricalPrecision;
      }
      if (highConfidenceAutoMerge.sampleCount === undefined) {
        highConfidenceAutoMerge.sampleCount = calStats.sampleCount;
      }
    }

    try {
      const result = await recomputeIdentitySuggestionsWithP2(store, {
        weeklyCap: body.weeklyCap !== undefined ? Number(body.weeklyCap) : 5,
        minScore: body.minScore !== undefined ? Number(body.minScore) : 6,
        pinyinMap: body.pinyinMap || null,
        nowMs: parsedNowMs,
        windowDays: body.windowDays !== undefined ? Number(body.windowDays) : 14,
        enableContentContinuity: body.enableContentContinuity !== undefined ? Boolean(body.enableContentContinuity) : true,
        enableWeightCalibration,
        calibrationOptions,
        provider: body.useModel === false ? null : provider,
        outboundPolicy,
        ...(body.midZoneRange ? { midZoneRange: body.midZoneRange } : {}),
        highConfidenceAutoMerge,
      });

      return reply.code(200).send({
        ok: true,
        ...result,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/v1/identity/p2/calibration', async (request, reply) => {
    const q = request.query || {};
    const minSamples = q.minSamples !== undefined ? Number(q.minSamples) : 50;
    const minPrecision = q.minPrecision !== undefined ? Number(q.minPrecision) : 0.995;
    if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_min_samples' });
    }
    if (!Number.isFinite(minPrecision) || minPrecision < 0 || minPrecision > 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_min_precision' });
    }

    const calibration = calibrateScoringWeights(store, { minSamples });
    const eligibleForAutoMerge = Boolean(
      calibration.sampleCount >= minSamples && calibration.empiricalPrecision >= minPrecision,
    );

    return reply.code(200).send({
      ok: true,
      ...calibration,
      minPrecision,
      eligibleForAutoMerge,
    });
  });

  // ── Public Brand / Market Monitoring Endpoints (Lazy SQLite Schema) ───────
  app.get('/api/v1/monitoring/subscriptions', async () => {
    const mStore = getMonitoringStore();
    return {
      ok: true,
      subscriptions: mStore.listSubscriptions(),
    };
  });

  app.post('/api/v1/monitoring/subscriptions', async (request, reply) => {
    const body = request.body || {};
    try {
      const mStore = getMonitoringStore();
      const existed = typeof body.id === 'string' && body.id.trim() ? Boolean(mStore.getSubscription(body.id.trim())) : false;
      const subscription = mStore.saveSubscription(body);
      return reply.code(200).send({
        ok: true,
        created: !existed,
        subscription,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/monitoring/subscriptions/:id/collect', async (request, reply) => {
    const body = request.body || {};
    const mStore = getMonitoringStore();

    let effectiveNow = monitoringNow;
    if (body.nowMs !== undefined && body.nowMs !== null) {
      const parsed = Number(body.nowMs);
      if (!Number.isFinite(parsed)) {
        return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
      }
      effectiveNow = () => parsed;
    } else if (body.now !== undefined && body.now !== null) {
      const parsed = typeof body.now === 'number' ? body.now : Date.parse(body.now);
      if (!Number.isFinite(parsed)) {
        return reply.code(400).send({ ok: false, error: 'invalid_now' });
      }
      effectiveNow = () => parsed;
    }

    try {
      const run = await collectMonitoring(mStore, request.params.id, {
        fetchRequest: monitoringFetch,
        now: effectiveNow,
        ...(body.period !== undefined ? { period: body.period } : {}),
        ...(body.from !== undefined ? { from: body.from } : {}),
        ...(body.to !== undefined ? { to: body.to } : {}),
        ...(body.onlyIfDue !== undefined ? { onlyIfDue: Boolean(body.onlyIfDue) } : {}),
        ...(body.maxRetries !== undefined ? { maxRetries: Number(body.maxRetries) } : {}),
        ...(body.maxRetryDelayMs !== undefined ? { maxRetryDelayMs: Number(body.maxRetryDelayMs) } : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
      });

      const items = run.skipped
        ? []
        : mStore.listItems(request.params.id, { before: run.to }).filter((it) => it.publishedAt >= run.from);

      return reply.code(200).send({
        ok: true,
        ...run,
        items,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === 'Monitoring subscription not found') {
        return reply.code(404).send({ ok: false, error: 'subscription_not_found', message: msg });
      }
      return reply.code(400).send({ ok: false, error: msg });
    }
  });

  app.get('/api/v1/monitoring/subscriptions/:id/report', async (request, reply) => {
    const q = request.query || {};
    const mStore = getMonitoringStore();
    const subscription = mStore.getSubscription(request.params.id);
    if (!subscription) {
      return reply.code(404).send({ ok: false, error: 'subscription_not_found' });
    }

    const DAY_MS = 86_400_000;
    let period = q.period || (q.window === 'daily' || q.window === 'weekly' ? q.window : undefined);
    let to = q.to || undefined;

    if (q.window && q.window !== 'daily' && q.window !== 'weekly') {
      return reply.code(400).send({ ok: false, error: 'Expected window to be daily or weekly' });
    }

    if (q.from !== undefined) {
      const fromMs = Date.parse(q.from);
      if (!Number.isFinite(fromMs)) {
        return reply.code(400).send({ ok: false, error: 'invalid_from' });
      }
      if (to !== undefined) {
        const toMs = Date.parse(to);
        if (!Number.isFinite(toMs) || !(fromMs < toMs)) {
          return reply.code(400).send({ ok: false, error: 'Expected a valid monitoring window with from < to' });
        }
        if (!period) {
          period = toMs - fromMs > 2 * DAY_MS ? 'weekly' : 'daily';
        }
      } else {
        const effectivePeriod = period || subscription.frequency;
        const durationMs = effectivePeriod === 'weekly' ? 7 * DAY_MS : DAY_MS;
        to = new Date(fromMs + durationMs).toISOString();
      }
    } else if (to !== undefined && !Number.isFinite(Date.parse(to))) {
      return reply.code(400).send({ ok: false, error: 'invalid_to' });
    }

    const minSamples = q.minSamples !== undefined ? Number(q.minSamples) : undefined;
    const now = q.nowMs !== undefined ? Number(q.nowMs) : monitoringNow();
    if (!Number.isFinite(now)) {
      return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
    }

    try {
      const report = generateMonitoringReport(mStore, request.params.id, {
        ...(period !== undefined ? { period } : {}),
        ...(to !== undefined ? { to } : {}),
        ...(minSamples !== undefined ? { minSamples } : {}),
        now,
      });
      return reply.code(200).send({
        ok: true,
        ...report,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === 'Monitoring subscription not found') {
        return reply.code(404).send({ ok: false, error: 'subscription_not_found', message: msg });
      }
      return reply.code(400).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/monitoring/subscriptions/:id/items/:itemId/review', async (request, reply) => {
    const body = request.body || {};
    const mStore = getMonitoringStore();
    if (!mStore.getSubscription(request.params.id)) {
      return reply.code(404).send({ ok: false, error: 'subscription_not_found' });
    }

    const itemId = Number(request.params.itemId);
    if (!Number.isSafeInteger(itemId) || itemId < 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_item_id' });
    }

    const patch = {};
    if (Object.hasOwn(body, 'topics')) patch.topics = body.topics;
    if (Object.hasOwn(body, 'sentiment')) patch.sentiment = body.sentiment;
    if (Object.hasOwn(body, 'excluded')) patch.excluded = body.excluded;

    const now = body.nowMs !== undefined && body.nowMs !== null ? Number(body.nowMs) : monitoringNow();
    if (!Number.isFinite(now)) {
      return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
    }

    try {
      const review = mStore.reviewItem(request.params.id, itemId, patch, { now });
      return reply.code(200).send({
        ok: true,
        subscriptionId: request.params.id,
        itemId,
        review,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg === 'Monitoring item not found') {
        return reply.code(404).send({ ok: false, error: 'monitoring_item_not_found', message: msg });
      }
      return reply.code(400).send({ ok: false, error: msg });
    }
  });

  // ── Personal Notification Adapter (Feishu DM, Idempotent & Unknown Tracking) ──
  app.get('/api/v1/brief-runs', async (request) => ({
    ok: true,
    runs: listDailyBriefRuns(store, { limit: request.query?.limit }),
  }));

  app.get('/api/v1/notifications', async (request, reply) => {
    const q = request.query || {};
    try {
      const notifications = store.listNotifications({
        status: q.status || null,
        workItemId: q.workItemId || null,
        recipientOpenId: q.recipientOpenId || null,
        limit: q.limit != null ? Number(q.limit) : 50,
      });
      return reply.code(200).send({ ok: true, notifications });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/notifications/send', async (request, reply) => {
    if (!resolvedNotifier) {
      return reply.code(503).send({ ok: false, error: 'notifier_not_configured' });
    }
    const body = request.body || {};
    const idempotencyKey =
      request.headers['idempotency-key'] ||
      body.idempotencyKey ||
      body.idempotency_key;

    const normKey = String(idempotencyKey || '').trim();
    if (normKey.startsWith('sched:')) {
      const existing = store.getNotificationByKey(normKey);
      const requestedRuleKey = String(body.ruleKey || 'manual').trim() || 'manual';
      if (!existing || existing.ruleKey !== requestedRuleKey) {
        return reply.code(400).send({
          ok: false,
          error: 'reserved_scheduler_idempotency_namespace',
          message: 'Manual notification send cannot create or hijack reserved sched: idempotency keys.',
        });
      }
    }

    try {
      const result = await resolvedNotifier.send({
        idempotencyKey,
        recipientOpenId: body.recipientOpenId ?? body.openId,
        workItemId: body.workItemId ?? null,
        ruleKey: body.ruleKey || 'manual',
        title: body.title ?? null,
        bodyPreview: body.bodyPreview ?? null,
        instanceBaseUrl: body.instanceBaseUrl ?? null,
        allowedSourceIds: body.allowedSourceIds ?? null,
        allowedScopes: body.allowedScopes ?? null,
        allowedConnectionIds: body.allowedConnectionIds ?? null,
        allowOutsideDedupeWindow: Boolean(body.allowOutsideDedupeWindow),
      });
      const statusCode =
        result.status === 'delivered'
          ? 200
          : result.status === 'unknown' || result.status === 'pending'
            ? 202
            : 502;
      return reply.code(statusCode).send(result);
    } catch (error) {
      const code = error?.code || error?.message || 'notification_send_failed';
      const statusCode =
        error?.statusCode ||
        (code === 'recipient_not_approved'
          ? 403
          : code === 'work_item_not_found'
            ? 404
            : code === 'idempotency_key_conflict'
              ? 409
              : 400);
      return reply.code(statusCode).send({
        ok: false,
        error: code,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/v1/notification-rules', async (request) => {
    const enabledOnly = request.query?.enabled === 'true' || request.query?.enabled === '1';
    return {
      ok: true,
      rules: listNotificationRules(store, { enabledOnly }),
    };
  });

  app.put('/api/v1/notification-rules', async (request, reply) => {
    const body = request.body;
    const rawRules = Array.isArray(body)
      ? body
      : Array.isArray(body?.rules)
        ? body.rules
        : body?.rule && typeof body.rule === 'object'
          ? [body.rule]
          : body && typeof body === 'object'
            ? [body]
            : null;
    if (!rawRules || rawRules.length === 0) {
      return reply.code(400).send({ ok: false, error: 'notification_rules_required' });
    }

    let rulesToSave = rawRules;
    if (requireAuth && request.auth?.type === 'session') {
      const policy = typeof resolvedNotifier?.getPolicy === 'function'
        ? resolvedNotifier.getPolicy()
        : {
            approvedOpenIds: typeof resolvedNotifier?.getApprovedOpenIds === 'function'
              ? resolvedNotifier.getApprovedOpenIds()
              : null,
            allowedScopes: null,
            allowedConnectionIds: null,
          };

      const parseRuleList = (val) => {
        if (val === undefined || val === null) return null;
        if (Array.isArray(val)) return [...new Set(val.map((v) => String(v ?? '').trim()).filter(Boolean))];
        if (typeof val === 'string') return [...new Set(val.split(',').map((v) => v.trim()).filter(Boolean))];
        return null;
      };

      const clamped = [];
      for (const entry of rawRules) {
        if (!entry || typeof entry !== 'object') {
          return reply.code(400).send({ ok: false, error: 'invalid_notification_rule' });
        }
        const nextEntry = { ...entry };
        const recipient = String(nextEntry.recipientOpenId ?? nextEntry.recipient_open_id ?? '').trim();
        if (policy.approvedOpenIds !== null) {
          const approvedSet = new Set(policy.approvedOpenIds);
          if (!recipient || !approvedSet.has(recipient)) {
            return reply.code(403).send({ ok: false, error: 'recipient_not_approved' });
          }
        }

        const reqConnsRaw = nextEntry.allowedConnectionIds !== undefined
          ? nextEntry.allowedConnectionIds
          : nextEntry.allowed_connection_ids;
        const reqConns = parseRuleList(reqConnsRaw);
        if (policy.allowedConnectionIds !== null) {
          const policyConnSet = new Set(policy.allowedConnectionIds);
          if (reqConns === null) {
            nextEntry.allowedConnectionIds = [...policyConnSet];
            delete nextEntry.allowed_connection_ids;
          } else {
            const widened = reqConns.some((id) => !policyConnSet.has(id));
            if (widened) {
              return reply.code(403).send({
                ok: false,
                error: 'notification_rule_scope_widening_forbidden',
              });
            }
            nextEntry.allowedConnectionIds = reqConns;
            delete nextEntry.allowed_connection_ids;
          }
        }

        const reqScopesRaw = nextEntry.allowedScopes !== undefined
          ? nextEntry.allowedScopes
          : nextEntry.allowed_scopes;
        const reqScopes = parseRuleList(reqScopesRaw);
        if (policy.allowedScopes !== null) {
          const policyScopeSet = new Set(policy.allowedScopes);
          if (reqScopes === null) {
            nextEntry.allowedScopes = [...policyScopeSet];
            delete nextEntry.allowed_scopes;
          } else {
            const widened = reqScopes.some((s) => !policyScopeSet.has(s));
            if (widened) {
              return reply.code(403).send({
                ok: false,
                error: 'notification_rule_scope_widening_forbidden',
              });
            }
            nextEntry.allowedScopes = reqScopes;
            delete nextEntry.allowed_scopes;
          }
        } else if (reqScopes && reqScopes.some((s) => s === 'restricted' || s === 'confidential')) {
          return reply.code(403).send({
            ok: false,
            error: 'notification_rule_scope_widening_forbidden',
          });
        }

        clamped.push(nextEntry);
      }
      rulesToSave = clamped;
    }

    try {
      const updated = upsertNotificationRules(store, rulesToSave);
      return reply.code(200).send({
        ok: true,
        ...(updated.length === 1 ? { rule: updated[0] } : {}),
        rules: listNotificationRules(store),
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/notifications/run-schedule', async (request, reply) => {
    const body = request.body || {};
    const dryRun = Boolean(body.dryRun);
    if (!resolvedNotifier && !dryRun) {
      return reply.code(503).send({ ok: false, error: 'notifier_not_configured' });
    }
    const parsedNowMs = body.nowMs !== undefined && body.nowMs !== null ? Number(body.nowMs) : Date.now();
    if (!Number.isFinite(parsedNowMs)) {
      return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
    }
    try {
      const report = await runNotificationSchedule({
        store,
        notifier: resolvedNotifier,
        nowMs: parsedNowMs,
        dryRun,
        overrideQuietHours: Boolean(body.overrideQuietHours),
        ruleIds: Array.isArray(body.ruleIds) ? body.ruleIds : null,
      });
      return reply.code(200).send({ ok: true, ...report });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ── Web Client Three-Screen Console (Zero External Build Dependencies) ────
  if (serveUi) {
    registerUiAssetRoutes(app);
  }

  return app;
}

export { buildApp as buildServer };
