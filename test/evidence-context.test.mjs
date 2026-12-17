import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFeishuCollector, extractFeishuMessageText } from '../src/collectors/feishu-collector.mjs';
import {
  conversationNameFromEvidence,
  conversationNameFromScope,
  normalizeConversationName,
} from '../src/connection-display.mjs';
import { createStore } from '../src/db/store.mjs';
import { feishuClient } from '../src/feishu.mjs';

test('evidence context names prefer the real conversation and reject internal identifiers', () => {
  assert.equal(normalizeConversationName('  项目讨论群  '), '项目讨论群');
  assert.equal(normalizeConversationName('oc_internal_id'), '');
  assert.equal(normalizeConversationName('oc_demo', ['oc_demo']), '');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_demo', chatName: '产品讨论群' },
    senderName: '杨斌斌',
    scope: { organizationName: '示例集团' },
  }), '产品讨论群');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_demo' },
    senderName: '杨斌斌',
    scope: { chatIds: ['oc_demo'], chatNames: { oc_demo: '产品讨论群' } },
  }), '产品讨论群');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_demo' },
    senderName: '杨斌斌',
    scope: { chatIds: ['oc_demo'] },
  }), '杨斌斌');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_demo' },
    senderName: '',
    scope: { chatIds: ['oc_demo'] },
  }), '飞书群聊');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_direct', chatMode: 'p2p' },
    senderName: '杨斌斌',
  }), '杨斌斌');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_direct', chatMode: 'p2p', chatName: '不应覆盖联系人的名称' },
    senderName: '杨斌斌',
  }), '杨斌斌');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_group', chatMode: 'group' },
    senderName: '杨斌斌',
  }), '飞书群聊');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_direct' },
    senderName: '杨斌斌',
    scope: { chatModes: { oc_direct: 'p2p' }, chatNames: { oc_direct: '不应覆盖联系人的名称' } },
  }), '杨斌斌');

  assert.equal(conversationNameFromEvidence({
    channel: 'feishu',
    metadata: { chatId: 'oc_group' },
    senderName: '杨斌斌',
    scope: { chatModes: { oc_group: 'group' }, chatNames: { oc_group: '项目讨论群' } },
  }), '项目讨论群');

  assert.equal(conversationNameFromEvidence({
    channel: 'email',
    metadata: { subject: '接口联调安排' },
    senderName: '杨斌斌',
  }), '接口联调安排');

  assert.equal(conversationNameFromScope({
    rooms: [{ roomId: 'wr_team', displayName: '客户项目群' }],
  }, { channel: 'wecom', roomId: 'wr_team' }), '客户项目群');
  assert.equal(conversationNameFromScope({
    chats: { oc_demo: { displayName: '产品讨论群' } },
  }, { channel: 'feishu', chatId: 'oc_demo' }), '产品讨论群');
});

test('Feishu client reads chat metadata from the group info endpoint', async () => {
  const requested = [];
  const client = feishuClient({
    appId: 'cli_fixture',
    appSecret: 'fixture-secret',
    fetchRequest: async (url) => {
      requested.push(url);
      if (url.pathname.endsWith('/tenant_access_token/internal')) {
        return Response.json({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 });
      }
      if (url.pathname === '/open-apis/im/v1/chats/oc_demo') {
        assert.equal(url.searchParams.get('user_id_type'), 'open_id');
        return Response.json({ code: 0, data: { name: '产品讨论群', chat_mode: 'group' } });
      }
      assert.fail(`unexpected Feishu route ${url.pathname}`);
    },
  });
  const info = await client.getChatInfo('oc_demo');
  assert.equal(info.name, '产品讨论群');
  assert.equal(info.chat_mode, 'group');
  assert.deepEqual(requested.map((url) => url.pathname), [
    '/open-apis/auth/v3/tenant_access_token/internal',
    '/open-apis/im/v1/chats/oc_demo',
  ]);
});

test('resolved chat names update existing evidence while account labels stay available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-evidence-context-'));
  const store = createStore({ dbPath: join(dir, 'context.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const ingested = await store.ingestSources({
    connection: {
      id: 'conn_context',
      channel: 'feishu',
      displayName: 'BriefDesk 测试应用',
      scope: { organizationName: '示例集团', chatIds: ['oc_demo'] },
    },
    sources: [{
      nativeId: 'om_context',
      channel: 'feishu',
      occurredAt: '2026-12-15T08:00:00.000Z',
      text: '先核对接口联调安排。',
      sender: { channel: 'feishu', nativeId: 'ou_context', displayName: '杨斌斌' },
      metadata: { chatId: 'oc_demo' },
    }],
  });
  const remembered = store.rememberConversationName({
    connectionId: 'conn_context',
    channel: 'feishu',
    conversationId: 'oc_demo',
    displayName: '项目讨论群',
  });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.changed, true);
  const rememberedMode = store.rememberConversationName({
    connectionId: 'conn_context',
    channel: 'feishu',
    conversationId: 'oc_demo',
    displayName: '',
    chatMode: 'group',
  });
  assert.equal(rememberedMode.ok, true);
  assert.equal(rememberedMode.changed, true);

  const personId = ingested.sources[0].personId;
  const timeline = await store.getPersonTimeline(personId);
  assert.equal(timeline.timeline[0].sourceName, 'BriefDesk 测试应用 · 示例集团');
  assert.equal(timeline.timeline[0].conversationName, '项目讨论群');
  assert.equal(store.listConnections().find((entry) => entry.id === 'conn_context').scope.chatModes.oc_demo, 'group');

  const workItem = store.upsertWorkItem({
    publishKey: 'wi:evidence-context',
    personId,
    status: 'published',
    title: '核对接口联调安排',
    summary: '先核对接口联调安排。',
    candidate: { recommendation: '核对接口联调安排。' },
    citations: [{ sourceVersionId: ingested.sources[0].id, quote: '先核对接口联调安排。' }],
  });
  const evidenceItem = await store.getWorkItemWithEvidence(workItem.id);
  assert.equal(evidenceItem.evidence[0].sourceName, 'BriefDesk 测试应用 · 示例集团');
  assert.equal(evidenceItem.evidence[0].conversationName, '项目讨论群');
});

test('Feishu collector stores the group name and includes it in new message metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-collector-context-'));
  const store = createStore({ dbPath: join(dir, 'collector.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const chatId = 'oc_demo';
  let chatInfoCalls = 0;
  const client = {
    async getChatInfo(id) {
      chatInfoCalls += 1;
      assert.equal(id, chatId);
      return { name: '项目讨论群', chat_mode: 'group' };
    },
    async readHistory() {
      return {
        pagesFetched: 1,
        partial: false,
        messages: [{
          message_id: 'om_collected_context',
          chat_id: chatId,
          msg_type: 'text',
          create_time: String(Date.parse('2026-12-15T08:00:00.000Z')),
          sender: { id: 'ou_collected_context', id_type: 'open_id', sender_type: 'user', sender_name: '杨斌斌' },
          body: { content: JSON.stringify({ text: '请查看联调安排。' }) },
        }],
      };
    },
  };
  const collector = createFeishuCollector({
    store,
    client,
    chats: { [chatId]: {
      connectionId: 'conn_collector_context',
      displayName: '项目讨论群',
      sinceMs: 0,
      lookbackDays: 7,
    } },
  });
  const result = await collector.backfillChat(chatId, {
    endMs: Date.parse('2026-12-15T09:00:00.000Z'),
  });
  assert.equal(result.ok, true);
  assert.equal(chatInfoCalls, 1);

  const connection = store.listConnections().find((entry) => entry.id === 'conn_collector_context');
  assert.equal(connection.scope.chatNames[chatId], '项目讨论群');
  const timeline = await store.getPersonTimeline(result.ingestResult.sources[0].personId);
  assert.equal(timeline.timeline[0].conversationName, '项目讨论群');
  assert.equal(connection.scope.chatModes[chatId], 'group');
});

test('Feishu collector keeps private chats as contact names and exposes message attachments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-collector-private-'));
  const store = createStore({ dbPath: join(dir, 'collector.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const chatId = 'oc_private_demo';
  const client = {
    async getChatInfo() {
      return { chat_mode: 'p2p' };
    },
    async readHistory() {
      return {
        pagesFetched: 1,
        partial: false,
        messages: [{
          message_id: 'om_private_file',
          chat_id: chatId,
          msg_type: 'file',
          create_time: String(Date.parse('2026-12-15T08:00:00.000Z')),
          sender: { id: 'ou_private_member', id_type: 'open_id', sender_type: 'user', sender_name: '杨斌斌' },
          body: { content: JSON.stringify({ file_name: '接口联调清单.pdf', file_key: 'file_v3_internal_fixture_key' }) },
        }],
      };
    },
  };
  const collector = createFeishuCollector({
    store,
    client,
    chats: { [chatId]: { connectionId: 'conn_collector_private', sinceMs: 0, lookbackDays: 7 } },
  });
  const result = await collector.backfillChat(chatId, {
    endMs: Date.parse('2026-12-15T09:00:00.000Z'),
  });
  assert.equal(result.ok, true);
  const connection = store.listConnections().find((entry) => entry.id === 'conn_collector_private');
  assert.equal(connection.scope.chatModes[chatId], 'p2p');
  const timeline = await store.getPersonTimeline(result.ingestResult.sources[0].personId);
  assert.equal(timeline.timeline[0].conversationName, '杨斌斌');
  const evidence = await store.getWorkItemWithEvidence(store.upsertWorkItem({
    publishKey: 'wi:private-file',
    personId: result.ingestResult.sources[0].personId,
    status: 'published',
    title: '查看接口联调清单',
    summary: '杨斌斌通过飞书发送了文件。',
    candidate: { recommendation: '查看接口联调清单。' },
    citations: [{ sourceVersionId: result.ingestResult.sources[0].id, quote: '[飞书文件: 接口联调清单.pdf]' }],
  }).id);
  assert.equal(evidence.evidence[0].conversationName, '杨斌斌');
  assert.equal(evidence.evidence[0].metadata.chatMode, 'p2p');
  assert.deepEqual(evidence.evidence[0].metadata.attachments.map((item) => ({
    filename: item.filename,
    contentType: item.contentType,
  })), [{ filename: '接口联调清单.pdf', contentType: 'file' }]);
});

test('Feishu rich posts retain message text and list embedded images and files without internal keys', () => {
  const extracted = extractFeishuMessageText({
    msg_type: 'post',
    body: {
      content: JSON.stringify({
        zh_cn: {
          title: '周会材料',
          content: [[
            { tag: 'text', text: '请先看下图。' },
            { tag: 'img', image_key: 'img_v3_internal_fixture_key' },
            { tag: 'file', file_name: '会议纪要.docx', file_key: 'file_v3_internal_fixture_key' },
          ]],
        },
      }),
    },
  });
  assert.equal(extracted.text, '周会材料\n请先看下图。[图片][文件: 会议纪要.docx]');
  assert.deepEqual(extracted.attachments.map((item) => ({
    filename: item.filename,
    contentType: item.contentType,
  })), [
    { filename: '', contentType: 'image' },
    { filename: '会议纪要.docx', contentType: 'file' },
  ]);
  assert.doesNotMatch(extracted.text, /img_v3_internal_fixture_key|file_v3_internal_fixture_key/);

  const imageOnly = extractFeishuMessageText({
    msg_type: 'image',
    body: { content: JSON.stringify({ image_key: 'img_v3_internal_fixture_key' }) },
  });
  assert.equal(imageOnly.text, '[飞书图片]');
  assert.equal(imageOnly.attachments[0].filename, '');
});
