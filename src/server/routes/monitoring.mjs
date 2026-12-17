import { generateMonitoringReport } from '../../monitoring/analyzer.mjs';
import { collectMonitoring } from '../../monitoring/collector.mjs';

export function registerMonitoringRoutes(app, {
  getMonitoringStore,
  monitoringFetch,
  monitoringNow,
}) {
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
}
