import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatConnectionLabel, organizationNameFromScope } from '../src/connection-display.mjs';
import { feishuClient } from '../src/feishu.mjs';
import { buildApp } from '../src/server/app.mjs';

test('Connection display combines the application and organization without duplicating them', () => {
  assert.equal(formatConnectionLabel('BriefDesk 群消息助手', '示例集团'), 'BriefDesk 群消息助手 · 示例集团');
  assert.equal(formatConnectionLabel('BriefDesk 群消息助手', ''), 'BriefDesk 群消息助手');
  assert.equal(formatConnectionLabel('BriefDesk 群消息助手 · 示例集团', '示例集团'), 'BriefDesk 群消息助手 · 示例集团');
  assert.equal(organizationNameFromScope('{"organizationName":"  示例集团 "}'), '示例集团');
});

test('Connection API and archived evidence use the real application and organization label', async t => {
  const vaultDir = await mkdtemp(join(tmpdir(), 'briefdesk-connection-label-'));
  const app = buildApp({ vaultDir, masterKey: Buffer.alloc(32, 7) });
  t.after(async () => {
    await app.close();
    await rm(vaultDir, { recursive: true, force: true });
  });

  const invalid = await app.inject({
    method: 'POST', url: '/api/v1/connections',
    payload: { channel: 'feishu', displayName: '飞书应用', organizationName: '组织'.repeat(61) },
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error, 'invalid_organization_name');

  const created = await app.inject({
    method: 'POST', url: '/api/v1/connections',
    payload: {
      id: 'conn_feishu_label', channel: 'feishu', displayName: 'BriefDesk 群消息助手',
      organizationName: '示例集团', scope: { chatIds: ['oc_demo'] }, status: 'paused',
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().connection.sourceLabel, 'BriefDesk 群消息助手 · 示例集团');
  assert.equal(created.json().connection.organizationName, '示例集团');

  const ingested = await app.store.ingestSources({
    connection: {
      id: 'conn_feishu_label', channel: 'feishu', displayName: 'BriefDesk 群消息助手',
      scope: { organizationName: '示例集团' },
    },
    sources: [{
      id: 'sv_label_main', nativeId: 'om_label_main', channel: 'feishu',
      occurredAt: '2026-12-15T08:00:00.000Z', text: '来源标签测试',
      sender: { channel: 'feishu', nativeId: 'ou_label_main', displayName: '测试联系人' },
    }],
  });
  const timeline = await app.store.getPersonTimeline(ingested.sources[0].personId);
  assert.equal(timeline.timeline[0].sourceName, 'BriefDesk 群消息助手 · 示例集团');
});

test('Feishu client reads the bot application name and tenant organization', async () => {
  const paths = [];
  const client = feishuClient({
    appId: 'cli_fixture', appSecret: 'fixture-secret',
    fetchRequest: async (url) => {
      paths.push(url.pathname);
      if (url.pathname.endsWith('/tenant_access_token/internal')) {
        return Response.json({ code: 0, tenant_access_token: 'fixture-token', expire: 3600 });
      }
      if (url.pathname.endsWith('/bot/v3/info')) {
        return Response.json({ code: 0, bot: { app_name: 'BriefDesk 群消息助手', open_id: 'ou_bot' } });
      }
      if (url.pathname.endsWith('/tenant/v2/tenant/query')) {
        return Response.json({ code: 0, tenant: { display_name: '示例集团', name: '示例集团' } });
      }
      assert.fail(`unexpected path ${url.pathname}`);
    },
  });
  assert.equal((await client.getBotInfo()).app_name, 'BriefDesk 群消息助手');
  assert.equal((await client.getTenantInfo()).displayName, '示例集团');
  assert.deepEqual(paths, [
    '/open-apis/auth/v3/tenant_access_token/internal',
    '/open-apis/bot/v3/info',
    '/open-apis/tenant/v2/tenant/query',
  ]);
});
