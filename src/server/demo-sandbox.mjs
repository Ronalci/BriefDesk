import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvider } from '../model/provider.mjs';

/**
 * Lazily-initialized, 100% isolated in-memory Demo Sandbox mounted at `/api/v1/demo/*`.
 * Allows users running a real workspace (`npm start` / Docker) to toggle into Sample Mode
 * with one click without starting a second server or ever writing demo data to `./data`.
 */
export function registerDemoSandbox(app, { buildApp }) {
  let initPromise = null;
  let sandbox = null; // { demoApp, tempDir }
  let closed = false;

  async function ensureSandbox() {
    if (sandbox) return sandbox;
    if (!initPromise) {
      initPromise = (async () => {
        const tempDir = await mkdtemp(join(tmpdir(), 'briefdesk-demo-preview-'));
        const vaultDir = join(tempDir, 'vault');
        const mockProvider = createProvider('mock');
        const demoApp = buildApp({
          dbPath: ':memory:',
          vaultDir,
          provider: mockProvider,
          reviewProvider: mockProvider,
          requireAuth: false,
          serveUi: false,
          workspaceMode: 'demo',
          enableDemoPreview: false,
          rateLimit: false,
        });
        const { seedDemoWorkspace } = await import('./demo-web.mjs');
        await seedDemoWorkspace(demoApp.store);
        await demoApp.ready();
        if (closed) {
          await demoApp.close().catch(() => {});
          await rm(tempDir, { recursive: true, force: true }).catch(() => {});
          throw new Error('demo_sandbox_closed');
        }
        sandbox = { demoApp, tempDir };
        return sandbox;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  app.addHook('onClose', async () => {
    closed = true;
    const current = sandbox || (initPromise ? await initPromise.catch(() => null) : null);
    sandbox = null;
    initPromise = null;
    if (current) {
      await current.demoApp.close().catch(() => {});
      await rm(current.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.all('/api/v1/demo/*', async (request, reply) => {
    const rawUrl = String(request.url || '');
    const suffix = rawUrl.replace(/^\/api\/v1\/demo/, '') || '/';
    const targetUrl = `/api/v1${suffix}`;
    const targetPath = targetUrl.split('?')[0];

    if (
      (request.method === 'PUT' && targetPath === '/api/v1/model/settings') ||
      (request.method === 'POST' && targetPath === '/api/v1/model/test')
    ) {
      return reply.code(403).send({
        ok: false,
        error: 'demo_readonly',
        message: '样例模式仅演示，切回真实工作区后可保存或测试模型。',
      });
    }

    let current;
    try {
      current = await ensureSandbox();
    } catch (error) {
      return reply.code(503).send({
        ok: false,
        error: 'demo_sandbox_unavailable',
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const forwardHeaders = {};
    if (request.headers['content-type']) {
      forwardHeaders['content-type'] = request.headers['content-type'];
    }
    if (request.headers['idempotency-key']) {
      forwardHeaders['idempotency-key'] = request.headers['idempotency-key'];
    }

    const injectOpts = {
      method: request.method,
      url: targetUrl,
      headers: forwardHeaders,
    };
    if (request.body !== undefined && request.method !== 'GET' && request.method !== 'HEAD') {
      injectOpts.payload = request.body;
    }

    const res = await current.demoApp.inject(injectOpts);
    const contentType = res.headers['content-type'];
    if (contentType) reply.header('content-type', contentType);
    return reply.code(res.statusCode).send(res.rawPayload);
  });
}
