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

test('P1 Governance Audit Trail & Scoped MCP Gateway: records revocations, retractions, scoped MCP configs and MCP JSONL access without leaking secrets', async () => {
  await withTempDir(async (dir) => {
    const { appendMcpAuditJsonl } = await import('../src/db/audit.mjs');
    const { createMcpServer } = await import('../src/mcp/server.mjs');

    const dbPath = join(dir, 'audit.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');
    const auditLogPath = join(dir, 'mcp-audit.jsonl');

    const app = buildApp({
      dbPath,
      vaultDir,
      keyFilePath,
      mcpAuditLogPath: auditLogPath,
      requireAuth: false,
      serveUi: true,
    });

    try {
      // 1. Ingest two connections: Feishu (allowed for MCP) and Executive Mail (excluded & later revoked)
      await app.store.ingestSources({
        connection: { id: 'conn_feishu_proj', channel: 'feishu', displayName: '飞书项目群' },
        sources: [
          {
            id: 'sv_feishu_1',
            nativeId: 'om_f1',
            version: 1,
            channel: 'feishu',
            occurredAt: '2026-12-20T09:00:00Z',
            sender: { channel: 'feishu', nativeId: 'u1', displayName: '林经理' },
            text: 'Project Cobalt 本周三同步进度。',
          },
        ],
      });
      await app.store.ingestSources({
        connection: { id: 'conn_exec_mail', channel: 'email', displayName: '高管邮箱' },
        sources: [
          {
            id: 'sv_mail_secret',
            nativeId: 'm_secret_1',
            version: 1,
            channel: 'email',
            occurredAt: '2026-12-20T09:05:00Z',
            sender: { channel: 'email', nativeId: 'cfo@corp.test', displayName: 'CFO' },
            text: '机密收购底价，不可对外同步。',
          },
        ],
      });

      // 2. Generate scoped MCP config restricting external Agent to Feishu ONLY
      const scopedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp/scoped-config',
        payload: { connectionIds: ['conn_feishu_proj'], includeAuditLog: true },
      });
      assert.equal(scopedRes.statusCode, 200);
      const scopedBody = scopedRes.json();
      assert.equal(scopedBody.ok, true);
      assert.equal(scopedBody.scopedConnectionCount, 1);
      assert.equal(scopedBody.scopedSourceCount, 1);
      const parsedMcp = JSON.parse(scopedBody.configJson);
      const env = parsedMcp.mcpServers.briefdesk.env;
      assert.deepEqual(JSON.parse(env.BRIEFDESK_MCP_ALLOWED_SOURCE_IDS), ['sv_feishu_1']);
      assert.equal(env.BRIEFDESK_MCP_AUDIT_LOG, auditLogPath);

      // 3. Exercise MCP server with JSONL audit sink (both authorized call and denied call)
      const pair = app.store.createPairingCode({ deviceName: 'Claude Desktop' });
      const sess = app.store.exchangePairingCode({ code: pair.code, deviceName: 'Claude Desktop', platform: 'macos' });
      const mcp = createMcpServer({
        store: app.store,
        sessionToken: sess.token,
        allowedSourceIds: ['sv_feishu_1'],
        onAuditEvent: (ev) => appendMcpAuditJsonl(auditLogPath, ev),
      });
      const initOk = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
      assert.ok(initOk.result?.serverInfo?.name === 'briefdesk');
      const callOk = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'briefdesk_get_sync_status', arguments: {} },
      });
      assert.ok(callOk.result?.structuredContent);

      // Revoke session and verify MCP immediately denies & logs mcp_access_denied
      app.store.revokeDeviceSession({ sessionId: sess.session.id });
      const callDenied = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'briefdesk_get_sync_status', arguments: {} },
      });
      assert.equal(callDenied.error?.code, -32001);

      // 4. Trigger connection revocation and source retraction audit events
      app.store.updateConnectionStatus({ connectionId: 'conn_exec_mail', status: 'revoked' });
      app.store.retractSource({ connectionId: 'conn_feishu_proj', nativeId: 'om_f1' });

      // 5. Query unified GET /api/v1/audit/events
      const auditRes = await app.inject({ method: 'GET', url: '/api/v1/audit/events?category=all&limit=50' });
      assert.equal(auditRes.statusCode, 200);
      const audit = auditRes.json();
      assert.equal(audit.ok, true);
      assert.equal(audit.summary.revokedConnections, 1);
      assert.equal(audit.summary.retractedSources, 1);
      assert.ok(audit.summary.mcpCallsTotal >= 3, `Expected >=3 MCP audit records, got ${audit.summary.mcpCallsTotal}`);
      assert.ok(audit.summary.mcpCallsDenied >= 1, `Expected >=1 denied MCP record, got ${audit.summary.mcpCallsDenied}`);
      const actions = new Set(audit.events.map((e) => e.action));
      assert.ok(actions.has('connection_revoked'));
      assert.ok(actions.has('source_retracted'));
      assert.ok(actions.has('mcp_scoped_config_generated'));
      assert.ok(actions.has('mcp_tool_call'));
      assert.ok(actions.has('mcp_access_denied'));
      assert.equal(auditRes.body.includes(sess.token), false, 'Session token must never leak into audit logs');

      // Category filter works cleanly
      const mcpOnly = await app.inject({ method: 'GET', url: '/api/v1/audit/events?category=mcp' });
      assert.equal(mcpOnly.statusCode, 200);
      assert.ok(mcpOnly.json().events.length >= 3);
      assert.ok(mcpOnly.json().events.every((e) => e.category === 'mcp'));
    } finally {
      await app.close();
    }
  });
});
