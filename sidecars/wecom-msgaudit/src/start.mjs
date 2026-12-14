import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSdkAdapter } from './adapters/sdk-adapter.mjs';
import { loadPrivateKeyMap } from './decrypt.mjs';
import { createWecomSidecarServer } from './server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

async function main() {
  const mode = (process.env.WECOM_SIDECAR_MODE || 'native').trim().toLowerCase();
  const host = (process.env.WECOM_SIDECAR_HOST || '127.0.0.1').trim();
  const port = Number(process.env.WECOM_SIDECAR_PORT || 8787);
  const authToken = (process.env.WECOM_SIDECAR_TOKEN || '').trim();
  const allowUnauthenticated = process.env.WECOM_SIDECAR_ALLOW_UNAUTHENTICATED === 'true';

  if (!authToken && !allowUnauthenticated) {
    console.error(
      '[wecom-msgaudit] FATAL: WECOM_SIDECAR_TOKEN is required (or explicitly set WECOM_SIDECAR_ALLOW_UNAUTHENTICATED=true for local debugging only).',
    );
    process.exit(1);
  }

  const keyMap = loadPrivateKeyMap({
    keyDir: process.env.WECOM_PRIVATE_KEY_DIR || null,
    keyFile: process.env.WECOM_PRIVATE_KEY_FILE || null,
    keyVer: process.env.WECOM_PRIVATE_KEY_VER || '1',
    keysJson: process.env.WECOM_PRIVATE_KEYS_JSON || process.env.WECOM_PRIVATE_KEY_MAP || null,
    logger: console,
  });

  const corpId = (process.env.WECOM_CORP_ID || '').trim() || null;
  const allowedCorpIds = process.env.WECOM_ALLOWED_CORP_IDS || null;

  const adapter = createSdkAdapter({
    mode,
    corpId: corpId || '',
    secret: (process.env.WECOM_ARCHIVE_SECRET || '').trim(),
    binaryPath: process.env.WECOM_BRIDGE_BIN || path.join(rootDir, 'native', 'wecom_bridge'),
    sdkLibDir: process.env.WECOM_SDK_LIB_DIR || null,
    proxy: process.env.WECOM_PROXY || '',
    passwd: process.env.WECOM_PROXY_PASSWD || '',
    timeoutSec: parsePositiveInt(process.env.WECOM_SDK_TIMEOUT_SEC, 10),
    fixtureFile: process.env.WECOM_FIXTURE_FILE || null,
    reloadFixtureOnRead: process.env.WECOM_FIXTURE_RELOAD === 'true',
    keyMap,
  });

  const sidecar = createWecomSidecarServer({
    adapter,
    authToken: authToken || null,
    requireAuth: !allowUnauthenticated,
    corpId,
    allowedCorpIds,
    defaultLimit: parsePositiveInt(process.env.WECOM_SIDECAR_DEFAULT_LIMIT, 100),
    maxLimit: parsePositiveInt(process.env.WECOM_SIDECAR_MAX_LIMIT, 1000),
    host,
    port,
    logger: console,
  });

  const addr = await sidecar.start();
  console.log(
    JSON.stringify({
      event: 'wecom_sidecar_started',
      url: addr.url,
      mode: adapter.mode,
      corpIdRestricted: Boolean(corpId || allowedCorpIds),
      loadedKeyVersions: [...keyMap.keys()].sort(),
    }),
  );

  const shutdown = async (signal) => {
    console.log(`[wecom-msgaudit] Received ${signal}, shutting down...`);
    await sidecar.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[wecom-msgaudit] Startup failed:', err);
  process.exit(1);
});
