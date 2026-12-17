import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFeishuCollector } from '../src/collectors/feishu-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { sha256 } from '../src/db/vault.mjs';
import { createFeishuDocumentTitleResolver } from '../src/feishu-documents.mjs';
import { feishuClient } from '../src/feishu.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-feishu-documents-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    async json() { return payload; },
  };
}

test('Feishu client reads wiki node titles and Drive document metadata', async () => {
  const calls = [];
  const client = feishuClient({
    appId: 'cli_example',
    appSecret: 'secret_example',
    maxRetries: 0,
    fetchRequest: async (url, options) => {
      const parsed = new URL(url);
      calls.push({ path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), options });
      if (parsed.pathname.endsWith('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, tenant_access_token: 'token_example', expire: 7200 });
      }
      if (parsed.pathname === '/open-apis/wiki/v2/spaces/get_node') {
        return jsonResponse({ code: 0, data: { node: { title: '采购流程说明', obj_type: 'docx' } } });
      }
      return jsonResponse({
        code: 0,
        data: { metas: [{ title: '季度复盘', doc_type: 'docx', url: 'https://example.feishu.cn/docx/Doc456' }] },
      });
    },
  });

  const node = await client.getWikiNode('Node_123');
  assert.equal(node.title, '采购流程说明');
  const wikiCall = calls.find((call) => call.path.endsWith('/spaces/get_node'));
  assert.equal(wikiCall.query.token, 'Node_123');
  assert.equal(wikiCall.options.method, 'GET');
  assert.equal(wikiCall.options.headers.Authorization, 'Bearer token_example');

  const meta = await client.getDriveMetadata('Doc456', 'docx');
  assert.equal(meta.title, '季度复盘');
  const driveCall = calls.find((call) => call.path.endsWith('/metas/batch_query'));
  assert.equal(driveCall.options.method, 'POST');
  assert.deepEqual(JSON.parse(driveCall.options.body), {
    request_docs: [{ doc_token: 'Doc456', doc_type: 'docx' }],
    with_url: true,
  });
});

test('document title resolver caches wiki titles and skips unnecessary API calls', async () => {
  await withTempDir(async (vaultDir) => {
    let calls = 0;
    const client = {
      async getWikiNode(token) {
        calls += 1;
        assert.equal(token, 'Node_123');
        return { title: '  采购流程说明\n（试行）  ', obj_type: 'docx' };
      },
    };
    const resolver = createFeishuDocumentTitleResolver({
      vaultDir,
      now: () => Date.parse('2026-12-15T08:00:00Z'),
    });
    const request = {
      connectionId: 'conn_feishu_demo',
      text: '<p>https://example.feishu.cn/wiki/Node_123?from=auth_notice&amp;hash=abc</p>',
      client,
    };
    const first = await resolver.resolveLinks(request);
    const second = await resolver.resolveLinks(request);

    assert.equal(calls, 1);
    assert.equal(first[0].title, '采购流程说明 （试行）');
    assert.equal(first[0].label, '飞书知识库页面');
    assert.equal(first[0].status, 'resolved');
    assert.equal(second[0].title, first[0].title);
    assert.equal(second[0].url, 'https://example.feishu.cn/wiki/Node_123?from=auth_notice&hash=abc');
    const cacheFiles = await readdir(join(vaultDir, 'document-metadata'));
    assert.equal(cacheFiles.length, 1);
    const cached = JSON.parse(await readFile(join(vaultDir, 'document-metadata', cacheFiles[0]), 'utf8'));
    assert.equal(cached.connectionId, 'conn_feishu_demo');
    assert.equal(cached.source, 'wiki');
  });
});

test('Feishu collector warms document metadata for newly synced messages', async () => {
  await withTempDir(async (vaultDir) => {
    const store = createStore({ dbPath: ':memory:', vaultDir });
    const url = 'https://example.feishu.cn/wiki/NodeNew';
    const client = {
      async readHistory() {
        return {
          partial: false,
          pagesFetched: 1,
          messages: [{
            message_id: 'om_new_document',
            msg_type: 'text',
            create_time: String(Date.parse('2026-12-15T08:00:00Z')),
            chat_id: 'oc_test',
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_sender' }, id: 'ou_sender', id_type: 'open_id' },
            body: { content: JSON.stringify({ text: `<p>${url}</p>` }) },
          }],
        };
      },
      async getWikiNode() {
        return { title: '新消息里的文档', obj_type: 'docx' };
      },
    };
    const collector = createFeishuCollector({
      store,
      client,
      chats: [{
        chatId: 'oc_test',
        connectionId: 'conn_feishu_new',
        displayName: '测试群',
        sinceMs: Date.parse('2026-12-15T07:00:00Z'),
        lookbackDays: 1,
      }],
      now: () => Date.parse('2026-12-15T09:00:00Z'),
    });
    try {
      const result = await collector.syncAll({ endMs: Date.parse('2026-12-15T09:00:00Z') });
      assert.equal(result[0].ok, true);
      assert.equal(result[0].createdCount, 1);
      const resolver = createFeishuDocumentTitleResolver({ vaultDir });
      const cached = await resolver.readCached('conn_feishu_new', url);
      assert.equal(cached.title, '新消息里的文档');
      assert.equal(cached.status, 'resolved');
    } finally {
      store.close();
    }
  });
});

test('document title resolver falls back to Drive metadata and caches permission failures', async () => {
  await withTempDir(async (vaultDir) => {
    let currentMs = Date.parse('2026-12-15T08:00:00Z');
    const calls = [];
    const client = {
      async getWikiNode() {
        calls.push('wiki');
        throw Object.assign(new Error('denied'), { status: 403, revoked: true });
      },
      async getDriveMetadata(token, docType) {
        calls.push(`drive:${token}:${docType}`);
        if (token === 'DeniedNode') {
          throw Object.assign(new Error('denied'), { status: 403, revoked: true });
        }
        return { title: '季度复盘', doc_type: 'wiki', url: 'https://example.feishu.cn/docx/Canonical456' };
      },
    };
    const resolver = createFeishuDocumentTitleResolver({ vaultDir, now: () => currentMs });

    const fallback = await resolver.resolveLinks({
      connectionId: 'conn_demo',
      text: 'https://example.feishu.cn/wiki/NodeFallback',
      client,
    });
    assert.equal(fallback[0].title, '季度复盘');
    assert.equal(fallback[0].documentType, 'wiki');
    assert.equal(fallback[0].canonicalUrl, 'https://example.feishu.cn/docx/Canonical456');
    assert.deepEqual(calls, ['wiki', 'drive:NodeFallback:wiki']);

    calls.length = 0;
    const denied = { connectionId: 'conn_demo', text: 'https://example.feishu.cn/wiki/DeniedNode', client };
    const firstDenied = await resolver.resolveLinks(denied);
    const secondDenied = await resolver.resolveLinks(denied);
    assert.equal(firstDenied[0].status, 'unavailable');
    assert.equal(firstDenied[0].title, null);
    assert.equal(secondDenied[0].title, null);
    assert.deepEqual(calls, ['wiki', 'drive:DeniedNode:wiki']);

    currentMs += 11 * 60 * 1_000;
    await resolver.resolveLinks(denied);
    assert.equal(calls.length, 4);

    currentMs += 24 * 60 * 60 * 1_000;
    await resolver.resolveLinks({
      connectionId: 'conn_demo',
      text: 'https://example.feishu.cn/wiki/NodeFallback',
      client,
    });
    assert.deepEqual(calls, [
      'wiki',
      'drive:DeniedNode:wiki',
      'wiki',
      'drive:DeniedNode:wiki',
      'wiki',
      'drive:NodeFallback:wiki',
    ]);
  });
});

test('work-item evidence backfills document titles without changing archived source content or hash', async () => {
  await withTempDir(async (vaultDir) => {
    const store = createStore({ dbPath: ':memory:', vaultDir });
    const url = 'https://example.feishu.cn/wiki/Node_123?from=auth_notice&hash=abc';
    const originalText = `<p>${url}</p>`;
    const ingested = await store.ingestSources({
      connection: { id: 'conn_feishu_demo', channel: 'feishu', displayName: '测试飞书' },
      sources: [{
        nativeId: 'om_doc_1',
        channel: 'feishu',
        occurredAt: '2026-12-15T08:00:00.000Z',
        sender: { channel: 'feishu', nativeId: 'ou_sender', displayName: '示例联系人' },
        text: originalText,
      }],
    });
    const source = ingested.sources[0];
    const beforeRow = store.db.prepare('SELECT content_hash, file_path FROM source_version WHERE id = ?').get(source.id);
    const workItem = store.upsertWorkItem({
      publishKey: 'wi:doc-title-backfill',
      personId: source.personId,
      status: 'published',
      title: '核对文档',
      summary: '测试标题回填',
      candidate: { recommendation: '核对文档' },
      citations: [{ sourceVersionId: source.id, quote: url }],
    });

    let clientCalls = 0;
    const app = buildApp({
      store,
      requireAuth: false,
      logger: false,
      feishuDocumentClientFactory: async () => {
        clientCalls += 1;
        return {
          async getWikiNode(token) {
            assert.equal(token, 'Node_123');
            return { title: '采购流程说明', obj_type: 'docx' };
          },
        };
      },
    });
    try {
      const first = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItem.id}` });
      assert.equal(first.statusCode, 200);
      const evidence = first.json().item.evidence[0];
      assert.equal(evidence.originalText, originalText);
      assert.equal(evidence.documentLinks.length, 1);
      assert.equal(evidence.documentLinks[0].title, '采购流程说明');
      assert.equal(evidence.documentLinks[0].url, url);
      assert.equal(clientCalls, 1);

      const second = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItem.id}` });
      assert.equal(second.json().item.evidence[0].documentLinks[0].title, '采购流程说明');
      assert.equal(clientCalls, 1);

      const afterRow = store.db.prepare('SELECT content_hash, file_path FROM source_version WHERE id = ?').get(source.id);
      assert.deepEqual(afterRow, beforeRow);
      const archived = await readFile(join(vaultDir, afterRow.file_path), 'utf8');
      assert.equal(sha256(Buffer.from(archived, 'utf8')), beforeRow.content_hash);
      assert.ok(archived.includes(`<p>${url}</p>`));
    } finally {
      await app.close();
      store.close();
    }
  });
});

test('evidence API degrades to the link label when document metadata is denied', async () => {
  await withTempDir(async (vaultDir) => {
    const store = createStore({ dbPath: ':memory:', vaultDir });
    const url = 'https://example.feishu.cn/wiki/DeniedNode';
    const ingested = await store.ingestSources({
      connection: { id: 'conn_feishu_demo', channel: 'feishu', displayName: '测试飞书' },
      sources: [{
        nativeId: 'om_doc_denied',
        channel: 'feishu',
        occurredAt: '2026-12-15T08:00:00.000Z',
        sender: { channel: 'feishu', nativeId: 'ou_sender', displayName: '示例联系人' },
        text: url,
      }],
    });
    const source = ingested.sources[0];
    const workItem = store.upsertWorkItem({
      publishKey: 'wi:doc-title-denied',
      personId: source.personId,
      status: 'published',
      title: '无权限时降级',
      summary: '测试降级',
      candidate: { recommendation: '无权限时降级' },
      citations: [{ sourceVersionId: source.id, quote: url }],
    });
    const app = buildApp({
      store,
      requireAuth: false,
      logger: false,
      feishuDocumentClientFactory: async () => ({
        async getWikiNode() {
          throw Object.assign(new Error('denied'), { status: 403, revoked: true });
        },
        async getDriveMetadata() {
          throw Object.assign(new Error('denied'), { status: 403, revoked: true });
        },
      }),
    });
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/work-items/${workItem.id}` });
      assert.equal(res.statusCode, 200);
      const documentLink = res.json().item.evidence[0].documentLinks[0];
      assert.equal(documentLink.title, null);
      assert.equal(documentLink.label, '飞书知识库页面');
      assert.equal(documentLink.status, 'unavailable');
      assert.equal(documentLink.url, url);
    } finally {
      await app.close();
      store.close();
    }
  });
});
