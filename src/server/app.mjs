import Fastify from 'fastify';
import { registerUiAssetRoutes } from './ui-assets.mjs';
import { createCollectorRunner } from '../collectors/runner.mjs';
import { projectCalendarBrief } from '../collectors/msgraph-calendar.mjs';
import { createStore } from '../db/store.mjs';
import { createFeishuDocumentTitleResolver } from '../feishu-documents.mjs';
import { feishuClient } from '../feishu.mjs';
import { createProvider } from '../model/provider.mjs';
import { createMonitoringStore } from '../monitoring/store.mjs';
import { createFeishuNotifier } from '../notify/feishu-notifier.mjs';
import { generateReplyDraft } from '../pipeline/draft.mjs';
import { extractBearerToken, registerAuthGuard } from './auth.mjs';
import { registerDemoSandbox } from './demo-sandbox.mjs';
import { registerRateLimiter } from './rate-limit.mjs';
import { registerConnectionRoutes } from './routes/connections.mjs';
import { registerIdentityRoutes } from './routes/identity.mjs';
import { registerMonitoringRoutes } from './routes/monitoring.mjs';
import { registerNotificationRoutes } from './routes/notifications.mjs';
import { processNextJob } from './worker.mjs';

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
  enableDemoPreview = true,
  rateLimit = {},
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
  registerRateLimiter(app, rateLimit);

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
      demoPreviewAvailable: workspaceMode !== 'demo' && enableDemoPreview !== false,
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

  // ── Domain Route Modules ──────────────────────────────────────────────────
  registerConnectionRoutes(app, {
    store,
    provider,
    reviewProvider,
    probeConnection,
    connectionProbers,
    resolvedRunner,
  });
  registerIdentityRoutes(app, { store, provider });
  registerMonitoringRoutes(app, {
    getMonitoringStore,
    monitoringFetch,
    monitoringNow,
  });
  registerNotificationRoutes(app, {
    store,
    requireAuth,
    resolvedNotifier,
  });

  // ── Isolated In-Memory Demo Sandbox (for 1-click Sample Preview) ──────────
  if (workspaceMode !== 'demo' && enableDemoPreview !== false) {
    registerDemoSandbox(app, { buildApp });
  }

  // ── Web Client Three-Screen Console (Zero External Build Dependencies) ────
  if (serveUi) {
    registerUiAssetRoutes(app);
  }

  return app;
}

export { buildApp as buildServer };
