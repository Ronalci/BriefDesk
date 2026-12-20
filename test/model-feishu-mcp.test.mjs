import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-model-feishu-mcp-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Model settings API encrypts API keys at rest, hot-reloads provider, and runs Preflight test without restart', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'model.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');
    const modelRequests = [];

    const mockModelFetch = async (url, init) => {
      modelRequests.push({
        url: String(url),
        auth: init?.headers?.Authorization || init?.headers?.['x-api-key'] || '',
        body: init?.body ? JSON.parse(init.body) : null,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'deepseek-chat',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  sourceId: 'preflight_sample_1',
                  version: 1,
                  channel: 'email',
                  sender: 'Preflight Probe',
                  date: '2026-12-20',
                  facts: ['Preflight check succeeded'],
                  requests: ['确认连通性'],
                  conditions: [],
                  commitments: [],
                  customerDeadline: null,
                  risks: [],
                  unknowns: [],
                  citations: [
                    {
                      sourceId: 'preflight_sample_1',
                      version: 1,
                      quote: '请于本周内确认连接是否正常。',
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 28 },
        }),
      };
    };

    const app = buildApp({
      dbPath,
      vaultDir,
      keyFilePath,
      requireAuth: false,
      serveUi: true,
      modelFetch: mockModelFetch,
    });
    try {
      // 1. Default GET returns env fallback and presets
      const initial = await app.inject({ method: 'GET', url: '/api/v1/model/settings' });
      assert.equal(initial.statusCode, 200);
      assert.equal(initial.json().ok, true);
      assert.ok(Array.isArray(initial.json().settings.presets) && initial.json().settings.presets.length >= 5);

      // 2. Reject invalid base URL with embedded credentials
      const badUrl = await app.inject({
        method: 'PUT',
        url: '/api/v1/model/settings',
        payload: {
          primary: {
            provider: 'openai',
            baseUrl: 'https://user:pass@api.deepseek.com/v1',
            model: 'deepseek-chat',
          },
        },
      });
      assert.equal(badUrl.statusCode, 400);
      assert.equal(badUrl.json().error, 'invalid_model_base_url');

      // 3. Save DeepSeek primary + optional Anthropic review model with secret API keys
      const secretPrimaryKey = 'sk-deepseek-super-secret-primary-9988';
      const secretReviewKey = 'sk-ant-super-secret-review-7766';
      const saved = await app.inject({
        method: 'PUT',
        url: '/api/v1/model/settings',
        payload: {
          primary: {
            preset: 'deepseek',
            provider: 'openai',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            apiKey: secretPrimaryKey,
          },
          review: {
            enabled: true,
            provider: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            model: 'claude-sonnet-4-5',
            apiKey: secretReviewKey,
          },
        },
      });
      assert.equal(saved.statusCode, 200);
      const savedText = saved.body;
      assert.equal(savedText.includes(secretPrimaryKey), false, 'Plaintext primary API key must never appear in response');
      assert.equal(savedText.includes(secretReviewKey), false, 'Plaintext review API key must never appear in response');
      assert.equal(saved.json().settings.source, 'saved');
      assert.equal(saved.json().settings.primary.hasApiKey, true);
      assert.equal(saved.json().settings.review.enabled, true);
      assert.equal(saved.json().settings.review.hasApiKey, true);

      // 4. Verify raw SQLite row does NOT contain plaintext API keys
      const rawRow = app.store.db.prepare(`SELECT value_json FROM app_settings WHERE key = 'model_settings'`).get();
      assert.ok(rawRow?.value_json);
      assert.equal(rawRow.value_json.includes(secretPrimaryKey), false, 'SQLite must store encrypted ciphertext only');
      assert.equal(rawRow.value_json.includes(secretReviewKey), false, 'SQLite must store encrypted review ciphertext only');

      // 5. POST /api/v1/model/test uses saved encrypted key when omitted in form payload
      const testRes = await app.inject({
        method: 'POST',
        url: '/api/v1/model/test',
        payload: {
          role: 'primary',
          provider: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        },
      });
      assert.equal(testRes.statusCode, 200);
      const testJson = testRes.json();
      assert.equal(testJson.ok, true);
      assert.equal(testJson.schemaValid, true);
      assert.equal(modelRequests.length, 1);
      assert.equal(modelRequests[0].url, 'https://api.deepseek.com/v1/chat/completions');
      assert.equal(modelRequests[0].auth, `Bearer ${secretPrimaryKey}`);
    } finally {
      await app.close();
    }

    // 6. Verify settings persist across restart
    const restarted = buildApp({ dbPath, vaultDir, keyFilePath, requireAuth: false, serveUi: false });
    try {
      const after = await restarted.inject({ method: 'GET', url: '/api/v1/model/settings' });
      assert.equal(after.statusCode, 200);
      assert.equal(after.json().settings.source, 'saved');
      assert.equal(after.json().settings.primary.model, 'deepseek-chat');
      assert.equal(after.json().settings.primary.hasApiKey, true);
    } finally {
      await restarted.close();
    }
  });
});

test('POST /api/v1/feishu/chats/discover lists bot chats across pages without leaking appSecret', async () => {
  await withTempDir(async (dir) => {
    const feishuCalls = [];
    const mockFeishuFetch = async (url) => {
      const urlStr = String(url);
      feishuCalls.push(urlStr);
      if (urlStr.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, tenant_access_token: 't-discover-tok', expire: 7200 }),
        };
      }
      if (urlStr.includes('/open-apis/im/v1/chats')) {
        if (!urlStr.includes('page_token=p2')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: 0,
              data: {
                items: [
                  { chat_id: 'oc_cobalt_group', name: 'Project Cobalt 核心推进群', description: '客户沟通', external: true },
                ],
                has_more: true,
                page_token: 'p2',
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            data: {
              items: [
                { chat_id: 'oc_atlas_internal', name: 'Project Atlas 内部同步', description: '', external: false },
              ],
              has_more: false,
            },
          }),
        };
      }
      if (urlStr.includes('/open-apis/bot/v3/info')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, bot: { app_name: 'BriefDesk 助理' } }) };
      }
      if (urlStr.includes('/open-apis/tenant/v2/tenant/query')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { tenant: { name: '示例科技' } } }) };
      }
      throw new Error(`Unexpected Feishu URL: ${urlStr}`);
    };

    const app = buildApp({
      dbPath: join(dir, 'feishu-disc.sqlite'),
      vaultDir: join(dir, 'vault'),
      keyFilePath: join(dir, 'master.key'),
      requireAuth: false,
      serveUi: false,
      feishuDiscoveryFetch: mockFeishuFetch,
    });
    try {
      const secret = 'feishu-super-secret-abc999';
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/feishu/chats/discover',
        payload: { appId: 'cli_aabbccddeeff', appSecret: secret },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.includes(secret), false, 'App secret must never leak');
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.botName, 'BriefDesk 助理');
      assert.equal(body.orgName, '示例科技');
      assert.equal(body.chats.length, 2);
      assert.equal(body.chats[0].chatId, 'oc_cobalt_group');
      assert.equal(body.chats[0].external, true);
      assert.equal(body.chats[1].chatId, 'oc_atlas_internal');
    } finally {
      await app.close();
    }
  });
});

test('GET /api/v1/mcp/setup returns OS read-only MCP config JSON, 4 tools, and guardrails; UI serves /ui/model-mcp.mjs', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'mcp.sqlite'),
      vaultDir: join(dir, 'vault'),
      keyFilePath: join(dir, 'master.key'),
      requireAuth: false,
      serveUi: true,
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/mcp/setup' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.mode, 'stdio_read_only');
      assert.equal(body.tools.length, 4);
      assert.ok(body.guardrails.length >= 4);
      const parsedConfig = JSON.parse(body.configs.claudeDesktop);
      assert.equal(parsedConfig.mcpServers.briefdesk.command, 'node');
      assert.match(parsedConfig.mcpServers.briefdesk.args[0], /src\/mcp\/stdio\.mjs$/);

      const uiMod = await app.inject({ method: 'GET', url: '/ui/model-mcp.mjs' });
      assert.equal(uiMod.statusCode, 200);
      assert.match(uiMod.headers['content-type'], /javascript/);
    } finally {
      await app.close();
    }
  });
});
