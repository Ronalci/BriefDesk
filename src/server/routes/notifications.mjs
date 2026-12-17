import {
  listDailyBriefRuns,
  listNotificationRules,
  runNotificationSchedule,
  upsertNotificationRules,
} from '../../notify/scheduler.mjs';

export function registerNotificationRoutes(app, {
  store,
  requireAuth,
  resolvedNotifier,
}) {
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
}
