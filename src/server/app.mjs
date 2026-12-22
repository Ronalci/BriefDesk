import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { registerUiAssetRoutes } from './ui-assets.mjs';
import { createCollectorRunner } from '../collectors/runner.mjs';
import { projectCalendarBrief } from '../collectors/msgraph-calendar.mjs';
import { createStore } from '../db/store.mjs';
import { buildRedactedEvalCase } from '../eval/export-case.mjs';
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
  feishuDiscoveryFetch = fetch,
  modelFetch = fetch,
  mcpAuditLogPath = null,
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
    const active = getActiveProviders();
    const activeProvider = active?.provider || provider;
    const workerStatus =
      workspaceMode === 'demo'
        ? { running: true, lastHeartbeatAt: null }
        : typeof store.getWorkerStatus === 'function'
          ? store.getWorkerStatus()
          : { running: false, lastHeartbeatAt: null };
    return {
      ok: true,
      service: 'briefdesk-api',
      requireAuth: Boolean(requireAuth),
      workspaceMode: workspaceMode === 'demo' ? 'demo' : 'workspace',
      sampleData: workspaceMode === 'demo',
      demoPreviewAvailable: workspaceMode !== 'demo' && enableDemoPreview !== false,
      model: {
        provider: activeProvider.name,
        model: activeProvider.model,
        source: active?.source || 'env',
        isMock: activeProvider.name === 'mock',
      },
      worker: workerStatus,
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
    store.recordAuditEvent?.({
      category: 'access',
      action: 'session_paired',
      severity: 'info',
      actor: result.session?.deviceName || 'device',
      targetType: 'session',
      targetId: result.session?.id || null,
      summary: `新设备会话配对成功（${result.session?.deviceName || '未知设备'}）`,
      details: { platform: result.session?.platform || 'unknown' },
    });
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
    store.recordAuditEvent?.({
      category: 'access',
      action: 'session_revoked',
      severity: 'warn',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'admin',
      targetType: 'session',
      targetId: request.params.id,
      summary: `设备会话已吊销（${result.session?.deviceName || request.params.id}）`,
    });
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

  let cachedProvidersKey = null;
  let cachedProviders = null;
  function getActiveProviders() {
    if (typeof store.resolveConfiguredProviders !== 'function') {
      return { source: 'env', updatedAt: null, provider, reviewProvider };
    }
    const meta = store.getModelSettings({ fallbackProvider: provider, fallbackReviewProvider: reviewProvider });
    const cacheKey = `${meta.source}:${meta.updatedAt || ''}`;
    if (cachedProviders && cachedProvidersKey === cacheKey) {
      return cachedProviders;
    }
    cachedProviders = store.resolveConfiguredProviders({
      fallbackProvider: provider,
      fallbackReviewProvider: reviewProvider,
      fetchImpl: modelFetch,
    });
    cachedProvidersKey = cacheKey;
    return cachedProviders;
  }

  // ── Trigger one background judgment job (for local/dev & testing) ─────────
  app.post('/api/v1/jobs/process-next', async (request) => {
    const body = request.body || {};
    const active = getActiveProviders();
    const outcome = await processNextJob({
      store,
      provider: active.provider,
      reviewProvider: active.reviewProvider,
      utilityProvider: active.utilityProvider || active.provider,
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
        sort: query.sort || 'priority',
        tier: query.tier || null,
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

  app.patch('/api/v1/work-items/:id/people', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const opts = {
        workItemId: request.params.id,
        unlockPerson: Boolean(body.unlockPerson),
        participants: Array.isArray(body.participants) ? body.participants : null,
        decidedBy: actor,
      };
      if (Object.hasOwn(body, 'primaryPersonId')) opts.primaryPersonId = body.primaryPersonId;
      if (Object.hasOwn(body, 'manualPriority')) opts.manualPriority = body.manualPriority;
      const result = store.updateWorkItemPeople(opts);
      store.recordAuditEvent?.({
        category: 'config',
        action: 'work_item_people_updated',
        severity: 'info',
        actor,
        targetType: 'work_item',
        targetId: request.params.id,
        summary: `已手工调整事项联系人关联（主联系人：${result.personName || '未归属'}）`,
        details: {
          personId: result.personId,
          personLocked: result.personLocked,
          manualPriority: result.manualPriority,
          participantCount: result.participants.length,
        },
      });
      return reply.code(200).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.patch('/api/v1/work-items/:id/project', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const opts = {
        workItemId: request.params.id,
        unlockProject: Boolean(body.unlockProject),
        syncSources: body.syncSources !== false,
      };
      if (Object.hasOwn(body, 'projectId')) opts.projectId = body.projectId;
      if (Object.hasOwn(body, 'projectName')) opts.projectName = body.projectName;
      if (Object.hasOwn(body, 'lock')) opts.lock = Boolean(body.lock);
      const result = store.updateWorkItemProject(opts);
      store.recordAuditEvent?.({
        category: 'config',
        action: 'work_item_project_updated',
        severity: 'info',
        actor,
        targetType: 'work_item',
        targetId: request.params.id,
        summary: `已调整事项所属项目（${result.projectName || '未分类项目'}）`,
        details: result,
      });
      return reply.code(200).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.patch('/api/v1/work-items/:id/sources/:sourceVersionId/project', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const result = store.updateSourceProject({
        workItemId: request.params.id,
        sourceVersionId: request.params.sourceVersionId,
        projectId: Object.hasOwn(body, 'projectId') ? body.projectId : undefined,
        projectName: body.projectName || '',
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'source_project_updated',
        severity: 'info',
        actor,
        targetType: 'source_version',
        targetId: request.params.sourceVersionId,
        summary: `已调整原文 ${request.params.sourceVersionId} 所属项目（${result.projectName || '未分类项目'}）`,
        details: result,
      });
      return reply.code(200).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/work-items/:id/sources/:sourceVersionId/split', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const result = store.splitSourceFromWorkItem({
        workItemId: request.params.id,
        sourceVersionId: request.params.sourceVersionId,
        title: body.title || '',
        personId: Object.hasOwn(body, 'personId') ? body.personId : undefined,
        projectId: Object.hasOwn(body, 'projectId') ? body.projectId : undefined,
        projectName: body.projectName || '',
        decidedBy: actor,
        reason: body.reason || '',
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'work_item_source_split',
        severity: 'info',
        actor,
        targetType: 'work_item',
        targetId: request.params.id,
        summary: `已将原文 ${request.params.sourceVersionId} 拆分为新事项「${result.newWorkItem.title}」`,
        details: result,
      });
      return reply.code(201).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/work-items/:id/sources/:sourceVersionId/move', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const result = store.moveSourceBetweenWorkItems({
        sourceWorkItemId: request.params.id,
        sourceVersionId: request.params.sourceVersionId,
        targetWorkItemId: body.targetWorkItemId || null,
        mode: body.mode || 'move',
        overridePersonId: Object.hasOwn(body, 'overridePersonId') ? body.overridePersonId : undefined,
        decidedBy: actor,
        reason: body.reason || '',
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: `work_item_source_${result.mode}`,
        severity: 'info',
        actor,
        targetType: 'work_item',
        targetId: request.params.id,
        summary: `已调整原文 ${request.params.sourceVersionId} 归属（模式：${result.mode}）`,
        details: result,
      });
      return reply.code(200).send(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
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
    const active = getActiveProviders();
    const result = await generateReplyDraft({
      store,
      workItemId: request.params.id,
      provider: active.provider,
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

  app.post('/api/v1/work-items/:id/export-eval', async (request, reply) => {
    const body = request.body || {};
    const detail = await store.getWorkItemWithEvidence(request.params.id);
    if (!detail) {
      return reply.code(404).send({ ok: false, error: 'work_item_not_found' });
    }
    const evalCase = buildRedactedEvalCase(detail, {
      expectedFinalStatus: body.expectedFinalStatus || null,
      forbidTextPatterns: Array.isArray(body.forbidTextPatterns) ? body.forbidTextPatterns : [],
      note: typeof body.note === 'string' ? body.note : '',
    });
    const filename = `${evalCase.id}.json`;
    let savedPath = null;
    if (body.saveToCustomDir === true) {
      const baseDataDir = dbPath && dbPath !== ':memory:' ? dirname(resolve(dbPath)) : resolve(dirname(fileURLToPath(import.meta.url)), '../../data');
      const customDir = resolve(baseDataDir, 'custom-evals');
      await mkdir(customDir, { recursive: true });
      savedPath = resolve(customDir, filename);
      await writeFile(savedPath, JSON.stringify(evalCase, null, 2), 'utf8');
    }
    store.recordAuditEvent?.({
      category: 'config',
      action: 'eval_case_exported',
      severity: 'info',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
      targetType: 'work_item',
      targetId: request.params.id,
      summary: `已脱敏导出 Eval 回归用例 ${evalCase.id}（含 ${evalCase.sources.length} 条授权原文）`,
      details: { caseId: evalCase.id, sourceCount: evalCase.sources.length, savedToDisk: Boolean(savedPath) },
    });
    return reply.code(200).send({
      ok: true,
      filename,
      savedPath,
      evalCase,
    });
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

  // ── Read-only MCP Setup Helper & Governance Audit Trail ───────────────────
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const resolvedDbPathForMcp = dbPath && dbPath !== ':memory:' ? resolve(dbPath) : resolve(projectRoot, 'data/briefdesk.sqlite');
  const resolvedVaultPathForMcp = vaultDir ? resolve(vaultDir) : resolve(projectRoot, 'data/vault');
  const resolvedMcpAuditPath = mcpAuditLogPath
    ? resolve(mcpAuditLogPath)
    : process.env.BRIEFDESK_MCP_AUDIT_LOG
      ? resolve(process.env.BRIEFDESK_MCP_AUDIT_LOG)
      : dbPath && dbPath !== ':memory:'
        ? resolve(dirname(resolvedDbPathForMcp), 'mcp-audit.jsonl')
        : null;

  function buildMcpConfigJson({ allowedSourceIds = null, includeAuditLog = true } = {}) {
    const mcpEntry = resolve(projectRoot, 'src/mcp/stdio.mjs');
    const envBlock = {
      BRIEFDESK_DB_PATH: resolvedDbPathForMcp,
      BRIEFDESK_VAULT_DIR: resolvedVaultPathForMcp,
      ...(includeAuditLog && resolvedMcpAuditPath ? { BRIEFDESK_MCP_AUDIT_LOG: resolvedMcpAuditPath } : {}),
      ...(Array.isArray(allowedSourceIds) ? { BRIEFDESK_MCP_ALLOWED_SOURCE_IDS: JSON.stringify(allowedSourceIds) } : {}),
      ...(requireAuth ? { BRIEFDESK_SESSION_TOKEN: '<YOUR_DEVICE_SESSION_TOKEN>' } : {}),
    };
    return {
      mcpEntry,
      configJson: JSON.stringify(
        { mcpServers: { briefdesk: { command: 'node', args: [mcpEntry], env: envBlock } } },
        null,
        2,
      ),
    };
  }

  app.get('/api/v1/mcp/setup', async () => {
    const { mcpEntry, configJson } = buildMcpConfigJson({ includeAuditLog: true });
    const availableConnections = store.listConnections().map((c) => ({
      id: c.id,
      label: c.sourceLabel || c.displayName || c.id,
      channel: c.channel,
      status: c.status,
      sourceCount: c.sourceCount || 0,
    }));
    return {
      ok: true,
      mode: 'stdio_read_only',
      requireAuth,
      auditLogPath: resolvedMcpAuditPath,
      availableConnections,
      guardrails: [
        'SQLite 以操作系统级只读模式（readOnly + PRAGMA query_only = ON）挂载，外部 Agent 无法写入或篡改任何记录',
        '已撤权或失效来源的正文、引文与草稿在 MCP 返回前自动屏蔽，绝不透出原文',
        '每条结论附带逐字原文引文与覆盖缺口，外部 Agent 无法绕过权限直接访问你的邮箱/飞书凭证',
        '支持按渠道收敛可见范围（BRIEFDESK_MCP_ALLOWED_SOURCE_IDS），并自动记录只读访问审计日志（mcp-audit.jsonl）',
      ],
      tools: [
        { name: 'briefdesk_list_brief', summary: '列出当前会话可见的待办简报事项（支持按联系人/项目/公司分组与关键词检索）' },
        { name: 'briefdesk_get_work_item_evidence', summary: '获取指定事项的判断依据、待核实项与授权原文逐字引文' },
        { name: 'briefdesk_get_person_timeline', summary: '获取某位客户的跨渠道身份与按时间倒序的授权沟通时间线' },
        { name: 'briefdesk_get_sync_status', summary: '获取各渠道来源连接状态、同步时间与覆盖缺口' },
      ],
      configs: {
        claudeDesktop: configJson,
        cursor: configJson,
        genericStdio: configJson,
      },
      entryPoint: mcpEntry,
    };
  });

  app.post('/api/v1/mcp/scoped-config', async (request, reply) => {
    const body = request.body || {};
    const includeAuditLog = body.includeAuditLog !== false;
    const rawConnIds = Array.isArray(body.connectionIds)
      ? [...new Set(body.connectionIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : null;

    let allowedSourceIds = null;
    if (rawConnIds !== null) {
      if (rawConnIds.length === 0) {
        allowedSourceIds = [];
      } else {
        const placeholders = rawConnIds.map(() => '?').join(',');
        const rows = store.db
          .prepare(
            `SELECT id FROM source_version
             WHERE connection_id IN (${placeholders}) AND retracted = 0
             ORDER BY created_at DESC
             LIMIT 2000`,
          )
          .all(...rawConnIds);
        allowedSourceIds = rows.map((r) => r.id);
      }
    }

    const { configJson } = buildMcpConfigJson({ allowedSourceIds, includeAuditLog });
    store.recordAuditEvent?.({
      category: 'mcp',
      action: 'mcp_scoped_config_generated',
      severity: 'info',
      actor: request.auth?.type === 'session' ? request.auth.session.deviceName : 'user',
      targetType: 'mcp',
      summary: rawConnIds === null
        ? '已生成全量授权范围的只读 MCP 配置'
        : `已生成受限范围的只读 MCP 配置（限定 ${rawConnIds.length} 个来源，${allowedSourceIds.length} 条记录）`,
      details: {
        scopedConnectionCount: rawConnIds === null ? null : rawConnIds.length,
        scopedSourceCount: allowedSourceIds === null ? null : allowedSourceIds.length,
        includeAuditLog,
      },
    });

    return reply.code(200).send({
      ok: true,
      scopedConnectionCount: rawConnIds === null ? null : rawConnIds.length,
      scopedSourceCount: allowedSourceIds === null ? null : allowedSourceIds.length,
      auditLogPath: includeAuditLog ? resolvedMcpAuditPath : null,
      configJson,
    });
  });

  app.get('/api/v1/audit/events', async (request) => {
    const query = request.query || {};
    const data = store.queryAuditTrail({
      category: query.category || 'all',
      limit: query.limit ? Number(query.limit) : 60,
      mcpAuditLogPath: resolvedMcpAuditPath,
    });
    return {
      ok: true,
      ...data,
      mcpAuditLogPath: resolvedMcpAuditPath,
    };
  });

  // ── Domain Route Modules ──────────────────────────────────────────────────
  registerConnectionRoutes(app, {
    store,
    provider,
    reviewProvider,
    getActiveProviders,
    modelFetch,
    feishuDiscoveryFetch,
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
