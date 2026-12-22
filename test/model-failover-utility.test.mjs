import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVAL_DATASET } from '../eval/dataset.mjs';
import { createStore } from '../src/db/store.mjs';
import {
  classifyFailoverError,
  createFailoverProvider,
  createUtilityStageRouter,
} from '../src/model/failover.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { runPipeline } from '../src/pipeline/judge.mjs';
import { buildApp } from '../src/server/app.mjs';

function createTempDir(prefix = 'briefdesk-failover-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('Failover provider fast-fails on 401/403/429, cascades through backups, protects local Ollama/Mock, and respects AbortError', async () => {
  // Error classification sanity
  assert.equal(classifyFailoverError(Object.assign(new Error('HTTP 429'), { status: 429 })).fastFailover, true);
  assert.equal(classifyFailoverError(Object.assign(new Error('HTTP 401'), { status: 401 })).fastFailover, true);
  assert.equal(classifyFailoverError(Object.assign(new Error('HTTP 400'), { status: 400 })).shouldFailover, false);
  assert.equal(classifyFailoverError(Object.assign(new Error('aborted'), { name: 'AbortError' })).shouldFailover, false);

  const calls = [];
  const transitions = [];

  const primary = {
    name: 'openai',
    model: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    async generate(args) {
      calls.push(`primary:${args.fastFailOnRateLimit}`);
      const err = new Error('OpenAI-compatible API HTTP 429: rate limit exceeded');
      err.status = 429;
      throw err;
    },
  };

  const backup1 = {
    name: 'openai',
    model: 'qwen-plus',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    async generate() {
      calls.push('backup1');
      const err = new Error('OpenAI-compatible API HTTP 503: unavailable');
      err.status = 503;
      throw err;
    },
  };

  const backup2 = {
    name: 'openai',
    model: 'glm-4-plus',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    async generate() {
      calls.push('backup2');
      return {
        rawText: '{"ok":true}',
        jsonText: '{"ok":true}',
        usage: { inputTokens: 100, outputTokens: 20 },
        latencyMs: 12,
        model: 'glm-4-plus',
        endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      };
    },
  };

  const resilient = createFailoverProvider({
    primary,
    backups: [backup1, backup2],
    enabled: true,
    onFailover: (ev) => transitions.push(ev),
  });

  const out = await resilient.generate({ stage: 'summarize' });
  assert.equal(out.model, 'glm-4-plus');
  assert.equal(out.failover.from, 'openai:deepseek-chat');
  assert.equal(out.failover.to, 'openai:glm-4-plus');
  assert.equal(out.failover.reason, 'rate_limited_429');
  assert.deepEqual(calls, ['primary:true', 'backup1', 'backup2']);
  assert.equal(transitions.length, 1);

  const stats = resilient.getFailoverStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.byTransition['openai:deepseek-chat->openai:glm-4-plus'], 1);

  // Local Ollama primary MUST NEVER silently fail over to cloud backup
  let cloudBackupCalled = false;
  const localOllama = {
    name: 'ollama',
    model: 'qwen3:14b',
    endpoint: 'http://127.0.0.1:11434/api/chat',
    async generate() {
      throw new Error('ECONNREFUSED local ollama');
    },
  };
  const shielded = createFailoverProvider({
    primary: localOllama,
    backups: [
      {
        name: 'openai',
        model: 'gpt-4o-mini',
        async generate() {
          cloudBackupCalled = true;
          return { jsonText: '{}' };
        },
      },
    ],
    enabled: true,
  });
  assert.equal(shielded.failoverEnabled, false);
  await assert.rejects(() => shielded.generate({ stage: 'extract' }), /ECONNREFUSED/);
  assert.equal(cloudBackupCalled, false);

  // Caller AbortError never triggers failover
  let abortBackupCalled = false;
  const abortingPrimary = {
    name: 'openai',
    model: 'deepseek-chat',
    async generate() {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    },
  };
  const abortWrapped = createFailoverProvider({
    primary: abortingPrimary,
    backups: [
      {
        name: 'openai',
        model: 'qwen-plus',
        async generate() {
          abortBackupCalled = true;
          return { jsonText: '{}' };
        },
      },
    ],
  });
  await assert.rejects(() => abortWrapped.generate({ stage: 'summarize' }), /aborted/);
  assert.equal(abortBackupCalled, false);

  // Utility stage router sends only configured stages to utility
  const routedCalls = [];
  const stageRouter = createUtilityStageRouter({
    primary: {
      name: 'openai',
      model: 'deepseek-chat',
      async generate({ stage }) {
        routedCalls.push(`primary:${stage}`);
        return { jsonText: '{}', model: 'deepseek-chat' };
      },
    },
    utility: {
      name: 'openai',
      model: 'qwen-turbo',
      async generate({ stage }) {
        routedCalls.push(`utility:${stage}`);
        return { jsonText: '{}', model: 'qwen-turbo' };
      },
    },
  });
  await stageRouter.generate({ stage: 'extract' });
  await stageRouter.generate({ stage: 'summarize' });
  assert.deepEqual(routedCalls, ['utility:extract', 'primary:summarize']);
});

test('runPipeline routes Stage 1 extract to utilityProvider, Stage 2 summarize to provider, and Stage 3 review to reviewProvider', async () => {
  const mockBase = createProvider('mock');
  const stageLog = [];

  function wrapMock(tag, modelName) {
    return {
      ...mockBase,
      model: modelName,
      async generate(args) {
        stageLog.push(`${tag}:${args.stage}`);
        const res = await mockBase.generate(args);
        return { ...res, model: modelName };
      },
    };
  }

  const testCase = EVAL_DATASET.find((c) => c.id === 'cobalt-revise-deadline') || EVAL_DATASET[0];

  const result = await runPipeline({
    pipeline: 'staged_tiered_review',
    testCase,
    provider: wrapMock('primary', 'deepseek-chat'),
    utilityProvider: wrapMock('utility', 'qwen-turbo'),
    reviewProvider: wrapMock('review', 'deepseek-reasoner'),
  });

  assert.ok(stageLog.includes('utility:extract'), `expected utility:extract in ${stageLog.join(', ')}`);
  assert.ok(stageLog.includes('primary:summarize'), `expected primary:summarize in ${stageLog.join(', ')}`);
  assert.ok(stageLog.includes('review:review'), `expected review:review in ${stageLog.join(', ')}`);
  const extractTrace = result.traces.find((t) => t.stage === 'extract');
  const summarizeTrace = result.traces.find((t) => t.stage === 'summarize');
  const reviewTrace = result.traces.find((t) => t.stage === 'review');
  assert.equal(extractTrace.model, 'qwen-turbo');
  assert.equal(summarizeTrace.model, 'deepseek-chat');
  assert.equal(reviewTrace.model, 'deepseek-reasoner');
});

test('Model settings API persists encrypted utility & failover configs, exposes domestic presets, and resolves live failover chain', async () => {
  const dir = createTempDir();
  const hitUrls = [];
  const mockFetch = async (url) => {
    const href = String(url);
    hitUrls.push(href);
    if (href.includes('api.deepseek.com')) {
      return new Response('rate limited', { status: 429 });
    }
    if (href.includes('dashscope.aliyuncs.com')) {
      return new Response(
        JSON.stringify({
          model: 'qwen-plus',
          choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
          usage: { prompt_tokens: 15, completion_tokens: 5 },
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const app = buildApp({
    dbPath: ':memory:',
    vaultDir: join(dir, 'vault'),
    modelFetch: mockFetch,
  });

  try {
    // 1. GET /api/v1/model/settings includes domestic presets
    const getInit = await app.inject({ method: 'GET', url: '/api/v1/model/settings' });
    assert.equal(getInit.statusCode, 200);
    const presetIds = getInit.json().settings.presets.map((p) => p.id);
    for (const id of ['deepseek', 'aliyun', 'volcengine', 'zhipu', 'moonshot', 'ollama']) {
      assert.ok(presetIds.includes(id), `expected domestic preset ${id}`);
    }

    // 2. PUT saves primary + utility + failover with encrypted keys & zero plaintext leak
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/model/settings',
      payload: {
        primary: {
          preset: 'deepseek',
          provider: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-primary-secret-1234',
        },
        utility: {
          enabled: true,
          preset: 'aliyun',
          provider: 'openai',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen-turbo',
          apiKey: 'sk-utility-secret-5678',
        },
        failover: {
          enabled: true,
          providers: [
            {
              preset: 'aliyun',
              provider: 'openai',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              model: 'qwen-plus',
              apiKey: 'sk-backup-secret-9999',
            },
          ],
        },
      },
    });
    assert.equal(putRes.statusCode, 200);
    const putBody = putRes.json();
    const rawJson = JSON.stringify(putBody);
    assert.ok(!rawJson.includes('sk-primary-secret-1234'));
    assert.ok(!rawJson.includes('sk-utility-secret-5678'));
    assert.ok(!rawJson.includes('sk-backup-secret-9999'));
    assert.equal(putBody.settings.utility.enabled, true);
    assert.equal(putBody.settings.utility.model, 'qwen-turbo');
    assert.equal(putBody.settings.failover.enabled, true);
    assert.equal(putBody.settings.failover.providers.length, 1);
    assert.equal(putBody.settings.failover.providers[0].hasApiKey, true);

    // 3. resolveConfiguredProviders builds real Failover-wrapped primary + utilityProvider
    const resolved = app.store.resolveConfiguredProviders({ fetchImpl: mockFetch });
    assert.equal(resolved.failoverEnabled, true);
    assert.equal(resolved.failoverBackups, 1);
    assert.equal(resolved.utilityProvider.model, 'qwen-turbo');

    // Triggering primary hitting 429 immediately fails over to Aliyun Qwen backup
    const genRes = await resolved.provider.generate({
      stage: 'summarize',
      schema: {},
      evidence: [],
      context: {},
    });
    assert.equal(genRes.model, 'qwen-plus');
    assert.equal(genRes.failover.to, 'openai:qwen-plus');
    assert.equal(hitUrls.length, 2);
    assert.ok(hitUrls[0].includes('api.deepseek.com'));
    assert.ok(hitUrls[1].includes('dashscope.aliyuncs.com'));
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
