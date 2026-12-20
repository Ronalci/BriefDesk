import { resolve } from 'node:path';
import { createProvider } from '../model/provider.mjs';
import { buildApp } from './app.mjs';

const host = process.env.BRIEFDESK_HOST || '127.0.0.1';
const parsedPort = Number(process.env.BRIEFDESK_PORT || 3456);
const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3456;
const dataDir = resolve(process.env.BRIEFDESK_DATA_DIR || './data');
const dbPath = resolve(process.env.BRIEFDESK_DB_PATH || resolve(dataDir, 'briefdesk.sqlite'));
const vaultDir = resolve(process.env.BRIEFDESK_VAULT_DIR || resolve(dataDir, 'vault'));
const keyFilePath = process.env.BRIEFDESK_KEY_FILE ? resolve(process.env.BRIEFDESK_KEY_FILE) : undefined;
const providerType = process.env.BRIEFDESK_PROVIDER || 'mock';
const reviewProviderType = process.env.BRIEFDESK_REVIEW_PROVIDER || providerType;
const requireAuth = process.env.BRIEFDESK_REQUIRE_AUTH === 'true' || process.env.BRIEFDESK_REQUIRE_AUTH === '1';
const adminKey = process.env.BRIEFDESK_ADMIN_KEY || null;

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

const instanceHost = host === '0.0.0.0' ? '127.0.0.1' : host;
const notifierOptions =
  process.env.BRIEFDESK_NOTIFY_FEISHU_APP_ID && process.env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET
    ? {
        appId: process.env.BRIEFDESK_NOTIFY_FEISHU_APP_ID,
        appSecret: process.env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET,
        approvedOpenIds: process.env.BRIEFDESK_NOTIFY_APPROVED_OPEN_IDS || null,
        defaultRecipientOpenId: process.env.BRIEFDESK_NOTIFY_DEFAULT_OPEN_ID || null,
        allowedScopes: process.env.BRIEFDESK_NOTIFY_ALLOWED_SCOPES || null,
        allowedConnectionIds: process.env.BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS || null,
        ...(process.env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN && {
          apiOrigin: process.env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN,
        }),
        instanceBaseUrl: process.env.BRIEFDESK_INSTANCE_URL || `http://${instanceHost}:${port}`,
      }
    : null;

const app = buildApp({
  dbPath,
  vaultDir,
  keyFilePath,
  provider,
  reviewProvider,
  requireAuth,
  adminKey,
  collectorRunnerOptions: {},
  notifierOptions,
  logger: true,
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`BriefDesk API 收到 ${signal}，正在优雅退出...`);
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    console.error('BriefDesk API 退出异常:', error);
    process.exit(1);
  }
}

process.once('SIGINT', () => {
  void shutdown('SIGINT');
});
process.once('SIGTERM', () => {
  void shutdown('SIGTERM');
});

app.listen({ host, port }).then(() => {
  console.log(
    `BriefDesk API 已启动: http://${host}:${port}/api/v1/health (provider=${provider.name}, requireAuth=${requireAuth})`,
  );
  if (process.env.BRIEFDESK_MANAGED_BY_START_ALL !== '1') {
    console.log(
      '提示：如需自动定时同步与后台生成简报，请另开终端运行 npm run start:worker，或改用 npm run start:all 一键同时启动。',
    );
  }
}).catch(async (error) => {
  console.error('BriefDesk API 启动失败:', error);
  await app.close().catch(() => {});
  process.exitCode = 1;
});
