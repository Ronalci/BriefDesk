import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCollectorRunner } from '../collectors/runner.mjs';
import { createStore } from '../db/store.mjs';
import { createProvider } from '../model/provider.mjs';
import { createFeishuNotifier } from '../notify/feishu-notifier.mjs';
import { runNotificationSchedule } from '../notify/scheduler.mjs';
import { processNextJob } from './worker.mjs';

const EXPLICIT_DISABLE_VALUES = new Set(['false', '0', 'off', 'no']);
const EXPLICIT_ENABLE_VALUES = new Set(['true', '1', 'on', 'yes']);

/**
 * Determine scheduler activation from environment variables.
 * Explicit BRIEFDESK_SCHEDULER_ENABLED=false/0 ALWAYS disables the scheduler even when
 * Feishu notifier credentials are configured.
 */
export function resolveSchedulerActivation(env = process.env) {
  const raw = typeof env.BRIEFDESK_SCHEDULER_ENABLED === 'string'
    ? env.BRIEFDESK_SCHEDULER_ENABLED.trim().toLowerCase()
    : '';
  const hasNotifierCreds = Boolean(
    env.BRIEFDESK_NOTIFY_FEISHU_APP_ID && env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET,
  );
  const schedulerExplicitlyDisabled = EXPLICIT_DISABLE_VALUES.has(raw);
  const schedulerRequested = EXPLICIT_ENABLE_VALUES.has(raw);
  const schedulerActive = !schedulerExplicitlyDisabled && (schedulerRequested || hasNotifierCreds);

  return {
    hasNotifierCreds,
    schedulerRequested,
    schedulerExplicitlyDisabled,
    schedulerActive,
  };
}

export function startWorkerDaemon() {
  const dataDir = resolve(process.env.BRIEFDESK_DATA_DIR || './data');
  const dbPath = resolve(process.env.BRIEFDESK_DB_PATH || resolve(dataDir, 'briefdesk.sqlite'));
  const vaultDir = resolve(process.env.BRIEFDESK_VAULT_DIR || resolve(dataDir, 'vault'));
  const keyFilePath = process.env.BRIEFDESK_KEY_FILE ? resolve(process.env.BRIEFDESK_KEY_FILE) : undefined;
  const providerType = process.env.BRIEFDESK_PROVIDER || 'mock';
  const reviewProviderType = process.env.BRIEFDESK_REVIEW_PROVIDER || providerType;
  const parsedSyncMs = Number(process.env.BRIEFDESK_SYNC_INTERVAL_MS || 60_000);
  const syncIntervalMs = Math.max(5_000, Number.isFinite(parsedSyncMs) ? parsedSyncMs : 60_000);
  const parsedPollMs = Number(process.env.BRIEFDESK_WORKER_POLL_MS || 2_000);
  const pollIntervalMs = Math.max(250, Number.isFinite(parsedPollMs) ? parsedPollMs : 2_000);
  const parsedScheduleMs = Number(process.env.BRIEFDESK_SCHEDULER_INTERVAL_MS || 60_000);
  const schedulerIntervalMs = Math.max(5_000, Number.isFinite(parsedScheduleMs) ? parsedScheduleMs : 60_000);
  const workerId = process.env.BRIEFDESK_WORKER_ID || `worker-${process.pid}`;

  const provider = createProvider(providerType, {
    ...(process.env.BRIEFDESK_MODEL && { model: process.env.BRIEFDESK_MODEL }),
    ...(process.env.BRIEFDESK_BASE_URL && { baseUrl: process.env.BRIEFDESK_BASE_URL }),
  });

  const reviewModel =
    process.env.BRIEFDESK_REVIEW_MODEL ||
    (reviewProviderType === providerType ? process.env.BRIEFDESK_MODEL : undefined);
  const reviewBaseUrl = process.env.BRIEFDESK_REVIEW_BASE_URL || process.env.BRIEFDESK_BASE_URL;
  const reviewProvider =
    process.env.BRIEFDESK_REVIEW_PROVIDER || process.env.BRIEFDESK_REVIEW_MODEL
      ? createProvider(reviewProviderType, {
          ...(reviewModel && { model: reviewModel }),
          ...(reviewBaseUrl && { baseUrl: reviewBaseUrl }),
        })
      : provider;

  const store = createStore({ dbPath, vaultDir, keyFilePath });
  const schedConfig = resolveSchedulerActivation(process.env);
  const { hasNotifierCreds, schedulerRequested, schedulerActive } = schedConfig;

  const notifier = hasNotifierCreds && !schedConfig.schedulerExplicitlyDisabled
    ? createFeishuNotifier({
        store,
        appId: process.env.BRIEFDESK_NOTIFY_FEISHU_APP_ID,
        appSecret: process.env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET,
        approvedOpenIds: process.env.BRIEFDESK_NOTIFY_APPROVED_OPEN_IDS || null,
        defaultRecipientOpenId: process.env.BRIEFDESK_NOTIFY_DEFAULT_OPEN_ID || null,
        allowedScopes: process.env.BRIEFDESK_NOTIFY_ALLOWED_SCOPES || null,
        allowedConnectionIds: process.env.BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS || null,
        ...(process.env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN && {
          apiOrigin: process.env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN,
        }),
        instanceBaseUrl:
          process.env.BRIEFDESK_INSTANCE_URL ||
          `http://${process.env.BRIEFDESK_HOST === '0.0.0.0' ? '127.0.0.1' : process.env.BRIEFDESK_HOST || '127.0.0.1'}:${process.env.BRIEFDESK_PORT || 3456}`,
      })
    : null;

  const runner = createCollectorRunner({
    store,
    onSyncAll(summary) {
      if (summary.succeeded > 0 || summary.failed > 0 || summary.createdCount > 0) {
        console.log(
          `[collector] syncAll total=${summary.total} ok=${summary.succeeded} failed=${summary.failed} skipped=${summary.skipped} created=${summary.createdCount}`,
        );
      }
    },
  });

  let stopping = false;
  let timer = null;
  let activeTickPromise = null;
  let schedulerTimer = null;
  let activeSchedulerPromise = null;
  let lastHeartbeatWriteMs = 0;

  function maybeRecordHeartbeat(force = false) {
    const nowMs = Date.now();
    if (!force && nowMs - lastHeartbeatWriteMs < 10_000) return;
    lastHeartbeatWriteMs = nowMs;
    try {
      store.recordWorkerHeartbeat?.({ workerId, pollIntervalMs, nowMs });
    } catch {
      // ignore transient heartbeat write errors
    }
  }

  async function tickWorker() {
    if (stopping) return;
    maybeRecordHeartbeat(false);
    try {
      const activeProviders = store.resolveConfiguredProviders({
        fallbackProvider: provider,
        fallbackReviewProvider: reviewProvider,
      });
      let processedAny = true;
      let consecutiveErrors = 0;
      while (!stopping && processedAny && consecutiveErrors < 5) {
        try {
          const outcome = await processNextJob({
            store,
            provider: activeProviders.provider,
            reviewProvider: activeProviders.reviewProvider,
            workerId,
          });
          consecutiveErrors = 0;
          processedAny = Boolean(outcome?.processed);
          if (processedAny) {
            console.log(
              `[worker] job=${outcome.jobId} status=${outcome.workItem?.status || 'done'}`,
            );
          }
        } catch (jobError) {
          consecutiveErrors += 1;
          console.error('[worker] 任务处理异常（将按退避策略重试，不影响采集继续）:', jobError instanceof Error ? jobError.message : String(jobError));
        }
      }
    } finally {
      if (!stopping) {
        timer = setTimeout(() => {
          activeTickPromise = tickWorker();
        }, pollIntervalMs);
      }
    }
  }

  async function tickScheduler() {
    if (stopping || !schedulerActive) return;
    const tickStartedMs = Date.now();
    try {
      const report = await runNotificationSchedule({ store, notifier, now: () => Date.now() });
      const errors = report.errors.filter(({ error }) => error !== 'notifier_not_configured');
      if (report.digestsSent.length > 0 || report.remindersSent.length > 0 || errors.length > 0) {
        console.log(
          `[scheduler] rules=${report.evaluatedRules} digests=${report.digestsSent.length} reminders=${report.remindersSent.length} errors=${errors.length}`,
        );
      }
    } catch (error) {
      console.error('[scheduler] 通知调度异常（将在下个周期重试）:', error instanceof Error ? error.message : String(error));
    } finally {
      if (!stopping) {
        const elapsed = Math.max(0, Date.now() - tickStartedMs);
        const nextDelayMs = Math.max(1_000, schedulerIntervalMs - (elapsed % schedulerIntervalMs));
        schedulerTimer = setTimeout(() => {
          activeSchedulerPromise = tickScheduler();
        }, nextDelayMs);
      }
    }
  }

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log(`BriefDesk Worker/Collector 收到 ${signal}，正在优雅退出...`);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = null;
    }
    runner.stop();
    const graceTimer = new Promise((resolveGrace) => {
      const t = setTimeout(resolveGrace, 5_000);
      t.unref?.();
    });
    await Promise.race([
      Promise.allSettled([activeTickPromise, activeSchedulerPromise, runner.whenIdle?.()]),
      graceTimer,
    ]);
    try {
      store.clearWorkerHeartbeat?.();
    } catch {
      // ignore shutdown cleanup errors
    }
    store.close();
    process.exit(0);
  }

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  maybeRecordHeartbeat(true);
  runner.start({
    intervalMs: syncIntervalMs,
    fallbackIntervalMs: syncIntervalMs,
    respectSchedule: true,
    tickMs: Math.min(15_000, syncIntervalMs),
    runImmediately: true,
  });
  console.log(
    `BriefDesk Worker/Collector 已启动 (workerId=${workerId}, provider=${provider.name}, syncIntervalMs=${syncIntervalMs}, scheduler=${schedulerActive ? `on(${schedulerIntervalMs}ms)` : 'off'})`,
  );
  if (schedulerRequested && !notifier) {
    console.warn('[scheduler] BRIEFDESK_SCHEDULER_ENABLED 已开启，但未配置飞书通知凭证，本地生成简报记录，飞书投递暂不可用。');
  }
  activeTickPromise = tickWorker();
  if (schedulerActive) {
    activeSchedulerPromise = tickScheduler();
  }
}

const isMainEntry = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainEntry) {
  startWorkerDaemon();
}
