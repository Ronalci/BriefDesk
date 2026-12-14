import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFixtureAdapter } from '../sidecars/wecom-msgaudit/src/adapters/sdk-adapter.mjs';
import { encryptFixtureChatItem, loadPrivateKeyMap } from '../sidecars/wecom-msgaudit/src/decrypt.mjs';
import { createWecomSidecarServer } from '../sidecars/wecom-msgaudit/src/server.mjs';
import { createCollectorRunner } from '../src/collectors/runner.mjs';
import { restoreEncryptedBackup } from '../src/db/backup.mjs';
import { loadOrCreateMasterKey } from '../src/db/credentials.mjs';
import { runMigrations } from '../src/db/migrations.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile } from '../src/db/vault.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { createFeishuNotifier } from '../src/notify/feishu-notifier.mjs';
import { DRAFT_DISCLAIMER } from '../src/pipeline/draft.mjs';
import { buildApp } from '../src/server/app.mjs';

const MCP_PROTOCOL_VERSION = '2025-11-25';
const MCP_INIT_PARAMS = {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: 'full-system-e2e', version: '1.0.0' },
};
const EXPECTED_MCP_TOOLS = [
  'briefdesk_list_brief',
  'briefdesk_get_work_item_evidence',
  'briefdesk_get_person_timeline',
  'briefdesk_get_sync_status',
];

function generateEphemeralRsaPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function makeGmailMessage(
  id,
  {
    text,
    from = 'Colin Ryan <colin.ryan@cobaltcap.com>',
    subject = 'Project Cobalt Structure & Downside Protection',
    labelIds = ['INBOX', 'UNREAD'],
    historyId = '90001',
    internalDate,
  },
) {
  const bytes = Buffer.from(text, 'utf8');
  return {
    id,
    threadId: `thread_${id}`,
    historyId,
    labelIds,
    internalDate: String(internalDate),
    payload: {
      mimeType: 'text/plain',
      body: { data: bytes.toString('base64url'), size: bytes.length },
      headers: [
        { name: 'From', value: from },
        { name: 'To', value: 'Andy <andy@briefdesk.local>' },
        { name: 'Subject', value: subject },
        { name: 'Message-ID', value: `<${id}@cobaltcap.com>` },
      ],
    },
  };
}

function startMcpStdio(t, { dbPath, vaultDir, token }) {
  const env = {
    ...process.env,
    BRIEFDESK_DB_PATH: dbPath,
    BRIEFDESK_VAULT_DIR: vaultDir,
    BRIEFDESK_SESSION_TOKEN: token,
  };
  delete env.BRIEFDESK_MCP_ALLOWED_SOURCE_IDS;

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/mcp/stdio.mjs', import.meta.url))],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
  const closed = once(child, 'close');

  let alreadyClosed = false;
  const close = async () => {
    if (alreadyClosed) return;
    alreadyClosed = true;
    try {
      child.stdin.end();
    } catch {
      // ignore if already ended
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
    }, 3_000);
    timer.unref?.();
    try {
      return await closed;
    } finally {
      clearTimeout(timer);
    }
  };

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await closed.catch(() => {});
  });

  return {
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    async receive() {
      const next = await lines.next();
      assert.equal(
        next.done,
        false,
        `MCP stdio exited unexpectedly before response; stderr=${stderrChunks.join('')}`,
      );
      return JSON.parse(next.value);
    },
    close,
  };
}

function unwrapMcpToolData(response) {
  assert.equal(response.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(response)}`);
  assert.equal(response.result?.isError, undefined, `Unexpected tool isError: ${JSON.stringify(response)}`);
  assert.ok(Array.isArray(response.result?.content) && response.result.content.length > 0);
  const parsedText = JSON.parse(response.result.content[0].text);
  assert.deepEqual(parsedText, response.result.structuredContent);
  return response.result.structuredContent;
}

test(
  'Full-System Cross-Module E2E: Auth + Live Gmail/WeCom Sidecar Sync + Identity P2 + 3-Stage Judge + Scheduler/Draft + Live MCP Stdio + Monitoring + Backup/Migrations',
  { timeout: 60_000 },
  async (t) => {
    // ═════════════════════════════════════════════════════════════════════════
    // Shared Temp Workspace, Live Loopback WeCom Sidecar & Live Loopback API
    // ═════════════════════════════════════════════════════════════════════════
    const workDir = await mkdtemp(join(tmpdir(), 'briefdesk-full-e2e-'));
    const dbPath = join(workDir, 'briefdesk.sqlite');
    const vaultDir = join(workDir, 'vault');
    const keyFilePath = join(workDir, 'master.key');
    const backupDir = join(workDir, 'backups');

    const ADMIN_KEY = 'adm_full_e2e_secret_98765';
    const SIDECAR_TOKEN = 'wecom_sidecar_bearer_e2e_secret';
    const WECOM_CORP_ID = 'ww_cobalt_e2e_corp';
    const WECOM_CORP_SECRET = 'wecom_corp_secret_e2e_value';
    const GMAIL_CLIENT_ID = 'gmail_e2e_client_id';
    const GMAIL_CLIENT_SECRET = 'gmail_e2e_client_secret_value';
    const GMAIL_REFRESH_TOKEN = '1//gmail_e2e_refresh_secret';
    const GMAIL_EXPIRED_ACCESS = 'ya29.expired_e2e_token';
    const GMAIL_FRESH_ACCESS = 'ya29.fresh_e2e_token_2';
    const RECOVERY_KEY = 'BriefDesk-E2E-Recovery-Key-2026!@#';

    // Fixed deterministic timestamps (Sun 2026-06-14 & Mon 2026-06-15 Asia/Shanghai)
    const SYNC_NOW_MS = Date.parse('2026-06-15T00:30:00.000Z'); // 2026-06-15 08:30 +08:00
    const SUN_2330_SH = Date.parse('2026-06-14T23:30:00+08:00');
    const MON_0905_SH = Date.parse('2026-06-15T09:05:00+08:00');
    const MON_0920_SH = Date.parse('2026-06-15T09:20:00+08:00');

    // Ephemeral 2048-bit RSA keypair for real WeCom Sidecar encryption/decryption
    const rsaPair = generateEphemeralRsaPair();
    const keyMap = loadPrivateKeyMap({ keys: { 1: rsaPair.privateKey } });

    const wecomFixtureItems = [
      encryptFixtureChatItem(
        {
          seq: 1,
          msgid: 'wc_e2e_colin_cobalt_1',
          action: 'send',
          from: 'wm_colin_cobalt',
          tolist: ['emp_andy'],
          roomid: 'wr_cobalt_deal',
          msgtime: SYNC_NOW_MS - 120_000,
          msgtype: 'text',
          text: {
            content:
              'Hi Andy, following up on Project Cobalt structure, premium and downside protection analysis before committee. 周五 17:00 前请确认反馈。',
          },
        },
        { publicKeyPem: rsaPair.publicKey, publickeyVer: 1 },
      ),
      encryptFixtureChatItem(
        {
          seq: 2,
          msgid: 'wc_e2e_unapproved_room_2',
          action: 'send',
          from: 'wm_other_outsider',
          tolist: ['emp_someone'],
          roomid: 'wr_unapproved_noise',
          msgtime: SYNC_NOW_MS - 60_000,
          msgtype: 'text',
          text: { content: '未授权群聊消息不应被采集入库' },
        },
        { publicKeyPem: rsaPair.publicKey, publickeyVer: 1 },
      ),
    ];

    const sidecarAdapter = createFixtureAdapter({ items: wecomFixtureItems, keyMap });
    const sidecar = createWecomSidecarServer({
      adapter: sidecarAdapter,
      authToken: SIDECAR_TOKEN,
      corpId: WECOM_CORP_ID,
      host: '127.0.0.1',
      port: 0,
    });
    const sidecarAddr = await sidecar.start();

    let sidecarStopped = false;
    const stopSidecar = async () => {
      if (sidecarStopped) return;
      sidecarStopped = true;
      await sidecar.stop();
    };

    // Bilingual Gmail email with rich signature block + trailing quoted chain trap
    const gmailEmailText = [
      'Hi Andy,',
      '附上 Project Cobalt 的结构方案、溢价与下行保护分析，请审阅并在本周五前反馈意见。',
      '',
      'Best regards,',
      '科林·瑞安 | Colin Ryan',
      'Managing Director, Cobalt Capital Ltd.',
      'Mobile: +86 138-0013-8888',
      'Email: colin.ryan@cobaltcap.com',
      '',
      'On May 30, 2026, Vendor <other@vendor.invalid> wrote:',
      '> Mobile: +86 139-0000-0000',
    ].join('\n');

    const gmailFixtureMsg = makeGmailMessage('gm_e2e_colin_1', {
      text: gmailEmailText,
      from: 'Colin Ryan <colin.ryan@cobaltcap.com>',
      subject: 'Project Cobalt Structure & Downside Protection',
      labelIds: ['INBOX', 'UNREAD'],
      historyId: '77001',
      internalDate: SYNC_NOW_MS - 180_000,
    });

    let gmailTokenRefreshCount = 0;
    let liveSidecarHttpCount = 0;
    let wecomExternalLookupCount = 0;

    // Unified zero-external-network fetch for CollectorRunner:
    // mocks Google OAuth/Gmail & WeCom qyapi, while executing REAL loopback HTTP to the live WeCom Sidecar!
    const collectorFetch = async (urlInput, opts = {}) => {
      const url = urlInput instanceof URL ? urlInput : new URL(String(urlInput));

      // 1. Live local WeCom Sidecar over real loopback TCP
      if (url.origin === sidecarAddr.url) {
        liveSidecarHttpCount += 1;
        return globalThis.fetch(url, opts);
      }

      // 2. Mocked Google OAuth2 token refresh
      if (url.href === 'https://oauth2.googleapis.com/token') {
        gmailTokenRefreshCount += 1;
        const form = new URLSearchParams(opts.body);
        assert.equal(form.get('grant_type'), 'refresh_token');
        assert.equal(form.get('refresh_token'), GMAIL_REFRESH_TOKEN);
        assert.equal(form.get('client_id'), GMAIL_CLIENT_ID);
        assert.equal(form.get('client_secret'), GMAIL_CLIENT_SECRET);
        return Response.json({
          access_token: GMAIL_FRESH_ACCESS,
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }

      // 3. Mocked Gmail REST API v1
      if (url.origin === 'https://gmail.googleapis.com') {
        assert.equal(opts.headers?.Authorization, `Bearer ${GMAIL_FRESH_ACCESS}`);
        const path = url.pathname.replace(/^\/gmail\/v1\/users\/me\//, '');
        if (path === 'messages') {
          assert.equal(url.searchParams.get('labelIds'), 'INBOX');
          return Response.json({ messages: [{ id: gmailFixtureMsg.id }] });
        }
        if (path === `messages/${gmailFixtureMsg.id}`) {
          const fields = url.searchParams.get('fields');
          return Response.json(
            fields
              ? Object.fromEntries(fields.split(',').map((f) => [f, gmailFixtureMsg[f]]))
              : gmailFixtureMsg,
          );
        }
        if (path === 'history') {
          return Response.json({ history: [], historyId: url.searchParams.get('startHistoryId') });
        }
        assert.fail(`Unexpected Gmail API URL: ${url.href}`);
      }

      // 4. Mocked WeCom directory/externalcontact API (no email -> forces cross-channel P2 resolution!)
      if (url.origin === 'https://qyapi.weixin.qq.com') {
        if (url.pathname === '/cgi-bin/gettoken') {
          assert.equal(url.searchParams.get('corpid'), WECOM_CORP_ID);
          assert.equal(url.searchParams.get('corpsecret'), WECOM_CORP_SECRET);
          return Response.json({ errcode: 0, errmsg: 'ok', access_token: 'wecom_qyapi_tok_1', expires_in: 7200 });
        }
        if (url.pathname === '/cgi-bin/externalcontact/get') {
          wecomExternalLookupCount += 1;
          const extId = url.searchParams.get('external_userid');
          if (extId === 'wm_colin_cobalt') {
            return Response.json({
              errcode: 0,
              errmsg: 'ok',
              external_contact: {
                external_userid: 'wm_colin_cobalt',
                name: 'Colin',
                type: 1,
                corp_name: 'Cobalt Capital',
              },
              follow_user: [
                {
                  userid: 'emp_andy',
                  remark: 'Colin 交易负责人',
                  remark_corp_name: 'Cobalt Capital Ltd.',
                  remark_mobiles: ['+86 138-0013-8888'],
                },
              ],
            });
          }
          return Response.json({ errcode: 84061, errmsg: 'not found' });
        }
        assert.fail(`Unexpected WeCom qyapi URL: ${url.href}`);
      }

      assert.fail(`Blocked unexpected external network call in collectorFetch: ${url.href}`);
    };

    // Mock RSS 2.0 & Atom XML feeds for Step 6 Public Monitoring Pilot
    const MON_START = '2026-06-14T00:00:00.000Z';
    const MON_END = '2026-06-15T00:00:00.000Z';
    const OFFICIAL_IR_URL = 'https://ir.neverdia.test/posts/2026-h1-guidance';
    const RSS_FEED_URL = 'https://ir.neverdia.test/rss.xml';
    const ATOM_FEED_URL = 'https://wire.neverdia.test/atom.xml';

    const rssFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>NEVERDIA Investor Relations</title>
    <link>https://ir.neverdia.test/</link>
    <description>Official announcements</description>
    <item>
      <guid isPermaLink="false">ir_archive_old</guid>
      <title><![CDATA[Archive Notice]]></title>
      <link>https://ir.neverdia.test/posts/archive-old</link>
      <pubDate>Wed, 20 May 2026 00:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>Historical archive item outside window</p>]]></content:encoded>
    </item>
    <item>
      <guid isPermaLink="false">ir_h1_guidance</guid>
      <title><![CDATA[NEVERDIA 2026年上半年业绩预告]]></title>
      <link>${OFFICIAL_IR_URL}</link>
      <pubDate>Sun, 14 Jun 2026 08:00:00 GMT</pubDate>
      <content:encoded><![CDATA[<p>NEVERDIA 预计 2026 年上半年营业收入同比增长 8%-12%。</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;

    const atomFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
<atom:feed xmlns:atom="http://www.w3.org/2005/Atom" xml:base="https://wire.neverdia.test/">
  <atom:title>Industry Media Wire</atom:title>
  <atom:entry>
    <atom:id>urn:wire:archive-old</atom:id>
    <atom:title>Earlier Industry Recap</atom:title>
    <atom:link href="https://wire.neverdia.test/archive-old"/>
    <atom:published>2026-05-15T00:00:00Z</atom:published>
    <atom:content type="text">Historical wire item outside window</atom:content>
  </atom:entry>
  <atom:entry>
    <atom:id>urn:wire:reprint-1</atom:id>
    <atom:title>转载：NEVERDIA 上半年营收预增 8%-12%</atom:title>
    <atom:link rel="alternate" href="https://wire.neverdia.test/reprint-1"/>
    <atom:link rel="via" href="${OFFICIAL_IR_URL}"/>
    <atom:category term="repost"/>
    <atom:published>2026-06-14T09:30:00Z</atom:published>
    <atom:content type="html"><![CDATA[<p>据<a href="${OFFICIAL_IR_URL}">原公告</a>显示，NEVERDIA 上半年营收增长 8%-12%。</p>]]></atom:content>
  </atom:entry>
  <atom:entry>
    <atom:id>urn:wire:reprint-2</atom:id>
    <atom:title>转述：NEVERDIA 2026 H1 业绩预告快讯</atom:title>
    <atom:link rel="alternate" href="https://wire.neverdia.test/reprint-2"/>
    <atom:link rel="original" href="${OFFICIAL_IR_URL}"/>
    <atom:category term="转载"/>
    <atom:published>2026-06-14T11:00:00Z</atom:published>
    <atom:content type="text">引用 NEVERDIA 官方业绩预告，2026 年上半年营收预计增长 8% 至 12%。</atom:content>
  </atom:entry>
  <atom:entry>
    <atom:id>urn:wire:user-feedback-1</atom:id>
    <atom:title>NEVERDIA 新品定价讨论</atom:title>
    <atom:link rel="alternate" href="https://wire.neverdia.test/feedback-1"/>
    <atom:published>2026-06-14T14:00:00Z</atom:published>
    <atom:content type="text">NEVERDIA 新版价格太贵，性价比失望。</atom:content>
  </atom:entry>
  <atom:entry>
    <atom:id>urn:wire:excluded-hiring</atom:id>
    <atom:title>NEVERDIA 2026 校园招聘启事</atom:title>
    <atom:link rel="alternate" href="https://wire.neverdia.test/hiring-1"/>
    <atom:published>2026-06-14T15:00:00Z</atom:published>
    <atom:content type="text">NEVERDIA 招聘资深工程师</atom:content>
  </atom:entry>
</atom:feed>`;

    const monitoringFeeds = new Map([
      [RSS_FEED_URL, { body: rssFeedXml, type: 'application/rss+xml; charset=utf-8' }],
      [ATOM_FEED_URL, { body: atomFeedXml, type: 'application/atom+xml; charset=utf-8' }],
    ]);

    const monitoringFetch = async (urlInput) => {
      const url = String(urlInput);
      const feed = monitoringFeeds.get(url);
      if (!feed) {
        assert.fail(`Blocked unexpected external network call in monitoringFetch: ${url}`);
      }
      return new Response(feed.body, {
        status: 200,
        headers: { 'Content-Type': feed.type },
      });
    };

    // Shared SQLite WAL store + Master Key file + Vault + Mock Feishu Notifier
    const masterKey = loadOrCreateMasterKey(keyFilePath);
    const store = createStore({ dbPath, vaultDir, masterKey, keyFilePath });
    let storeClosed = false;
    const closeStore = () => {
      if (storeClosed) return;
      storeClosed = true;
      store.close();
    };

    const sentFeishuMessages = [];
    const notifier = createFeishuNotifier({
      store,
      approvedOpenIds: ['ou_andy_owner'],
      instanceBaseUrl: 'http://127.0.0.1',
      sendFeishuMessage: async (msg) => {
        sentFeishuMessages.push(msg);
        return { ok: true, message_id: `om_e2e_feishu_${sentFeishuMessages.length}` };
      },
    });

    const app = buildApp({
      store,
      provider: createProvider('mock'),
      notifier,
      monitoringFetch,
      monitoringNow: () => Date.parse(MON_END),
      requireAuth: true,
      adminKey: ADMIN_KEY,
      collectorRunner: ({ store: s }) =>
        createCollectorRunner({
          store: s,
          fetchRequest: collectorFetch,
          sleep: async () => {},
          now: () => SYNC_NOW_MS,
        }),
    });

    let appClosed = false;
    const closeApp = async () => {
      if (appClosed) return;
      appClosed = true;
      await app.close();
    };

    t.after(async () => {
      await closeApp().catch(() => {});
      await stopSidecar().catch(() => {});
      closeStore();
      await rm(workDir, { recursive: true, force: true });
    });

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

    async function apiFetch(path, { method = 'GET', token = null, headers = {}, body = undefined } = {}) {
      const reqHeaders = { ...headers };
      if (token) reqHeaders.Authorization = `Bearer ${token}`;
      let serializedBody;
      if (body !== undefined) {
        reqHeaders['Content-Type'] = 'application/json';
        serializedBody = JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: reqHeaders,
        body: serializedBody,
      });
      const json = await res.json();
      return { status: res.status, json };
    }

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 1: Bootstrap & Pairing Auth
    // ═════════════════════════════════════════════════════════════════════════
    const health = await apiFetch('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.requireAuth, true);

    // Unauthenticated requests MUST be rejected with 401
    for (const protectedPath of [
      '/api/v1/brief',
      '/api/v1/monitoring/subscriptions',
      '/api/v1/identity/p2/calibration',
    ]) {
      const unauth = await apiFetch(protectedPath);
      assert.equal(unauth.status, 401, `Expected 401 on unauthenticated GET ${protectedPath}`);
      assert.equal(unauth.json.ok, false);
    }

    // Issue one-time pairing code via admin key -> exchange for Bearer session token
    const pairCodeRes = await apiFetch('/api/v1/pairing/codes', {
      method: 'POST',
      headers: { 'x-briefdesk-admin-key': ADMIN_KEY },
      body: { deviceName: 'Andy MacBook Pro' },
    });
    assert.equal(pairCodeRes.status, 200);
    assert.equal(pairCodeRes.json.ok, true);
    assert.match(pairCodeRes.json.code, /^BD-/);

    const exchangeRes = await apiFetch('/api/v1/pairing/exchange', {
      method: 'POST',
      body: { code: pairCodeRes.json.code, deviceName: 'Andy MacBook Pro', platform: 'macos' },
    });
    assert.equal(exchangeRes.status, 200);
    assert.equal(exchangeRes.json.ok, true);
    const desktopToken = exchangeRes.json.token;
    assert.match(desktopToken, /^bds_/);
    assert.equal(exchangeRes.json.session.status, 'active');

    // One-time code cannot be replayed
    const replayPair = await apiFetch('/api/v1/pairing/exchange', {
      method: 'POST',
      body: { code: pairCodeRes.json.code, deviceName: 'Attacker Device' },
    });
    assert.equal(replayPair.status, 409);
    assert.equal(replayPair.json.error, 'pairing_code_consumed');

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 2: Multi-Channel Sync via Unified Runner (Gmail + Live WeCom Sidecar)
    // ═════════════════════════════════════════════════════════════════════════
    // Verify sidecar /health is alive over real loopback HTTP
    const sidecarHealthRes = await fetch(`${sidecarAddr.url}/health`);
    assert.equal(sidecarHealthRes.status, 200);
    const sidecarHealth = await sidecarHealthRes.json();
    assert.equal(sidecarHealth.ok, true);
    assert.equal(sidecarHealth.mode, 'fixture');

    // Register Gmail connection (OAuth2 with expired access token) encrypted at rest
    const gmailConnRes = await apiFetch('/api/v1/connections', {
      method: 'POST',
      token: desktopToken,
      body: {
        id: 'conn_gmail_e2e',
        channel: 'gmail',
        displayName: 'Google Workspace 邮箱',
        labelIds: [{ id: 'INBOX', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
        credential: {
          kind: 'gmail_oauth',
          clientId: GMAIL_CLIENT_ID,
          clientSecret: GMAIL_CLIENT_SECRET,
          accessToken: GMAIL_EXPIRED_ACCESS,
          refreshToken: GMAIL_REFRESH_TOKEN,
          expiresAt: '2026-06-15T00:00:00.000Z', // expired before SYNC_NOW_MS
        },
      },
    });
    assert.equal(gmailConnRes.status, 200);
    assert.equal(gmailConnRes.json.ok, true);
    assert.equal(gmailConnRes.json.connection.channel, 'gmail');

    // Register WeCom connection pointing at the LIVE local Sidecar URL + Bearer token
    const wecomConnRes = await apiFetch('/api/v1/connections', {
      method: 'POST',
      token: desktopToken,
      body: {
        id: 'conn_wecom_e2e',
        channel: 'wecom',
        tenantKey: WECOM_CORP_ID,
        displayName: '企微存档（Live Sidecar）',
        scope: {
          approvedRooms: [
            { roomId: 'wr_cobalt_deal', projectId: 'proj_cobalt', projectName: 'Project Cobalt' },
          ],
          approvedMembers: ['emp_andy', 'wm_colin_cobalt'],
        },
        credential: {
          kind: 'wecom',
          corpId: WECOM_CORP_ID,
          corpSecret: WECOM_CORP_SECRET,
          sidecarUrl: sidecarAddr.url,
          sidecarToken: SIDECAR_TOKEN,
        },
      },
    });
    assert.equal(wecomConnRes.status, 200);
    assert.equal(wecomConnRes.json.ok, true);
    assert.equal(wecomConnRes.json.connection.channel, 'wecom');

    // Verify secrets are NOT leaked in HTTP responses or plaintext SQLite columns
    const listConnsRes = await apiFetch('/api/v1/connections', { token: desktopToken });
    assert.equal(listConnsRes.status, 200);
    const serializedHttpConns = JSON.stringify([gmailConnRes.json, wecomConnRes.json, listConnsRes.json]);
    for (const secret of [GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, GMAIL_EXPIRED_ACCESS, WECOM_CORP_SECRET, SIDECAR_TOKEN]) {
      assert.equal(serializedHttpConns.includes(secret), false, `HTTP response leaked secret: ${secret}`);
    }

    const rawCredRows = store.db.prepare('SELECT ciphertext_b64, iv_b64, tag_b64 FROM credential').all();
    assert.equal(rawCredRows.length, 2);
    const rawCredDump = JSON.stringify(rawCredRows);
    for (const secret of [GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, WECOM_CORP_SECRET, SIDECAR_TOKEN]) {
      assert.equal(rawCredDump.includes(secret), false, `SQLite credential row leaked plaintext secret: ${secret}`);
    }

    // Sync BOTH channels via unified POST /api/v1/sync
    const syncRes = await apiFetch('/api/v1/sync', {
      method: 'POST',
      token: desktopToken,
      body: {},
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.ok, true);
    assert.equal(syncRes.json.total, 2);
    assert.equal(syncRes.json.succeeded, 2);
    assert.equal(syncRes.json.failed, 0);
    assert.equal(syncRes.json.createdCount, 2); // 1 Gmail + 1 approved WeCom (unapproved room filtered out)
    assert.equal(gmailTokenRefreshCount, 1);
    assert.ok(liveSidecarHttpCount >= 1, 'Expected WeCom collector to hit live loopback Sidecar');
    assert.equal(wecomExternalLookupCount, 1);

    // Verify refreshed Gmail token persisted encrypted & neither response nor DB leaks it
    assert.equal(JSON.stringify(syncRes.json).includes(GMAIL_FRESH_ACCESS), false);
    const refreshedGmailCred = store.loadConnectionCredential({
      connectionId: 'conn_gmail_e2e',
      kind: 'gmail_oauth',
      nowMs: SYNC_NOW_MS,
    });
    assert.equal(refreshedGmailCred.status, 'active');
    assert.equal(refreshedGmailCred.data.accessToken, GMAIL_FRESH_ACCESS);

    // Verify both sources landed in SQLite & Vault with intact SHA-256 content hashes
    const sourceRows = store.db
      .prepare('SELECT id, connection_id, channel, sender_identity_id, file_path, content_hash FROM source_version ORDER BY channel ASC')
      .all();
    assert.equal(sourceRows.length, 2);
    const gmailSv = sourceRows.find((r) => r.connection_id === 'conn_gmail_e2e');
    const wecomSv = sourceRows.find((r) => r.connection_id === 'conn_wecom_e2e');
    assert.ok(gmailSv && wecomSv);

    const gmailVaultDoc = await readEvidenceFile(vaultDir, gmailSv.file_path, gmailSv.content_hash);
    const wecomVaultDoc = await readEvidenceFile(vaultDir, wecomSv.file_path, wecomSv.content_hash);
    assert.match(gmailVaultDoc.text, /Project Cobalt/);
    assert.match(gmailVaultDoc.text, /科林·瑞安 \| Colin Ryan/);
    assert.match(wecomVaultDoc.text, /downside protection analysis before committee/);

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 3: Cross-Channel Identity P0/P1/P2 + 3-Stage Judge
    // ═════════════════════════════════════════════════════════════════════════
    // Before P2 merge, Gmail Colin and WeCom Colin MUST remain 2 separate people
    const peopleBeforeRes = await apiFetch('/api/v1/people', { token: desktopToken });
    assert.equal(peopleBeforeRes.status, 200);
    assert.equal(peopleBeforeRes.json.people.length, 2);

    // Extract email signature attributes with anti-hallucination + exact offset verification
    const sigRes = await apiFetch('/api/v1/identity/p2/extract-signature', {
      method: 'POST',
      token: desktopToken,
      body: {
        sourceVersionId: gmailSv.id,
        outboundApproved: true,
        mockHints: {
          signatureParse: {
            fields: [
              { type: 'name', value: '科林·瑞安', quote: '科林·瑞安' },
              { type: 'company', value: 'Cobalt Capital Ltd.', quote: 'Cobalt Capital Ltd.' },
              { type: 'title', value: 'Managing Director', quote: 'Managing Director' },
              { type: 'phone', value: '+86 138-0013-8888', quote: '+86 138-0013-8888' },
              // Anti-hallucination & quoted-chain rejection checks:
              { type: 'company', value: 'Hallucinated Partners LLC', quote: 'Hallucinated Partners LLC' },
              { type: 'phone', value: '+86 139-0000-0000', quote: '+86 139-0000-0000' },
            ],
          },
        },
      },
    });
    assert.equal(sigRes.status, 200);
    assert.equal(sigRes.json.ok, true);
    assert.equal(sigRes.json.usedModel, true);
    assert.equal(sigRes.json.rejectedFields.length, 2);
    assert.ok(sigRes.json.attributes.length >= 4);

    // Verify exact offsets into the Gmail Vault body text for every extracted attribute
    for (const attr of sigRes.json.attributes) {
      assert.equal(attr.authority, 'inferred');
      assert.equal(attr.source, 'email_signature');
      assert.equal(Number.isInteger(attr.bodyStartOffset), true);
      assert.equal(Number.isInteger(attr.bodyEndOffset), true);
      assert.equal(
        gmailVaultDoc.text.slice(attr.bodyStartOffset, attr.bodyEndOffset),
        attr.quote,
        `Exact offset mismatch for signature attribute ${attr.type}`,
      );
    }

    // Verify inferred attributes persisted in SQLite identity_attr
    const sigAttrRows = store.db
      .prepare("SELECT type, authority, source, raw_value FROM identity_attr WHERE identity_id = ? AND source = 'email_signature'")
      .all(gmailSv.sender_identity_id);
    assert.ok(sigAttrRows.some((r) => r.type === 'phone' && r.authority === 'inferred'));
    assert.ok(sigAttrRows.some((r) => r.type === 'company' && r.authority === 'inferred'));
    assert.ok(sigAttrRows.every((r) => r.authority === 'inferred'));

    // Recompute cross-channel identity suggestions with P2 continuity + signature signals
    const p2RecomputeRes = await apiFetch('/api/v1/identity/p2/recompute', {
      method: 'POST',
      token: desktopToken,
      body: {
        outboundApprovedSourceIds: [gmailSv.id, wecomSv.id],
        useCalibratedWeights: false,
        adminEnableAutoMerge: false,
        nowMs: SYNC_NOW_MS,
      },
    });
    assert.equal(p2RecomputeRes.status, 200);
    assert.equal(p2RecomputeRes.json.ok, true);
    assert.equal(p2RecomputeRes.json.autoMerged.length, 0);
    assert.ok(p2RecomputeRes.json.continuitySignals.length >= 1);
    assert.ok(p2RecomputeRes.json.suggestions.length >= 1);

    const colinSuggestion = p2RecomputeRes.json.suggestions.find(
      (s) =>
        s.identityId === gmailSv.sender_identity_id ||
        s.identityId === wecomSv.sender_identity_id ||
        s.identity_id === gmailSv.sender_identity_id ||
        s.identity_id === wecomSv.sender_identity_id,
    );
    assert.ok(colinSuggestion, `Expected cross-channel suggestion for Colin: ${JSON.stringify(p2RecomputeRes.json.suggestions)}`);
    const sugIdentityId = colinSuggestion.identityId || colinSuggestion.identity_id;
    const sugPersonId = colinSuggestion.personId || colinSuggestion.person_id;

    // Confirm merge via HTTP API
    const confirmMergeRes = await apiFetch(`/api/v1/identity-suggestions/${encodeURIComponent(sugIdentityId)}/decision`, {
      method: 'POST',
      token: desktopToken,
      body: {
        personId: sugPersonId,
        decision: 'same',
        idempotencyKey: 'e2e-confirm-colin-merge',
      },
    });
    assert.equal(confirmMergeRes.status, 200);
    assert.equal(confirmMergeRes.json.ok, true);
    assert.equal(confirmMergeRes.json.merged, true);
    const mergedPersonId = confirmMergeRes.json.targetPersonId;
    assert.ok(mergedPersonId);

    // Verify unified person timeline spans both email (Gmail) and wecom channels
    const personDetailRes = await apiFetch(`/api/v1/people/${encodeURIComponent(mergedPersonId)}`, {
      token: desktopToken,
    });
    assert.equal(personDetailRes.status, 200);
    const timelineChannels = new Set(personDetailRes.json.timeline.map((e) => e.channel));
    assert.equal(timelineChannels.has('email'), true);
    assert.equal(timelineChannels.has('wecom'), true);

    // Drain all queued 3-stage judge jobs via POST /api/v1/jobs/process-next
    let processedJobs = 0;
    while (processedJobs < 10) {
      const jobRes = await apiFetch('/api/v1/jobs/process-next', {
        method: 'POST',
        token: desktopToken,
        body: {},
      });
      assert.equal(jobRes.status, 200);
      assert.equal(jobRes.json.ok, true);
      if (!jobRes.json.processed) break;
      processedJobs += 1;
    }
    assert.ok(processedJobs >= 1, 'Expected at least 1 judge job to be processed');

    // Verify merged work item in GET /api/v1/brief with citations from BOTH channels
    const briefRes = await apiFetch('/api/v1/brief', { token: desktopToken });
    assert.equal(briefRes.status, 200);
    assert.equal(briefRes.json.ok, true);
    const colinWorkItem = briefRes.json.items.find((i) => i.person_id === mergedPersonId);
    assert.ok(colinWorkItem, `Expected merged work item for ${mergedPersonId} in brief`);
    const workItemId = colinWorkItem.id;

    const workItemDetailRes = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}`, {
      token: desktopToken,
    });
    assert.equal(workItemDetailRes.status, 200);
    const citedSourceIds = new Set(workItemDetailRes.json.item.evidence.map((e) => e.sourceVersionId));
    const citedChannels = new Set(workItemDetailRes.json.item.evidence.map((e) => e.channel));
    assert.equal(citedSourceIds.has(gmailSv.id), true, 'Merged work item must cite Gmail source');
    assert.equal(citedSourceIds.has(wecomSv.id), true, 'Merged work item must cite WeCom source');
    assert.equal(citedChannels.has('email'), true);
    assert.equal(citedChannels.has('wecom'), true);

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 4: Scheduled Daily Brief, Instant Reminder, Quiet Hours, AI Draft & Decision
    // ═════════════════════════════════════════════════════════════════════════
    // Mark Colin as high-priority contact so scheduler also exercises instant reminders & quiet-hours gating
    store.db.prepare("UPDATE person SET priority = 'high' WHERE id = ?").run(mergedPersonId);

    const saveRuleRes = await apiFetch('/api/v1/notification-rules', {
      method: 'PUT',
      token: desktopToken,
      body: {
        id: 'rule_e2e_morning',
        enabled: true,
        recipientOpenId: 'ou_andy_owner',
        timezone: 'Asia/Shanghai',
        dailyBriefTime: '09:00',
        workdaysOnly: true,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        instantPriorityLevels: ['high'],
        dueSoonMinutes: 120,
        includeOverdue: true,
      },
    });
    assert.equal(saveRuleRes.status, 200);
    assert.equal(saveRuleRes.json.ok, true);
    assert.equal(saveRuleRes.json.rule.timezone, 'Asia/Shanghai');

    // Overnight quiet hours check (Sunday 23:30 Asia/Shanghai) -> suppresses instant reminder & skips weekend brief
    const schedQuiet = await apiFetch('/api/v1/notifications/run-schedule', {
      method: 'POST',
      token: desktopToken,
      body: { nowMs: SUN_2330_SH },
    });
    assert.equal(schedQuiet.status, 200);
    assert.equal(schedQuiet.json.digestsSent.length, 0);
    assert.equal(schedQuiet.json.remindersSent.length, 0);
    assert.ok(schedQuiet.json.skippedQuietHours.length >= 1, 'Expected quiet-hours suppression at 23:30');
    assert.equal(sentFeishuMessages.length, 0);

    // Trigger schedule at Monday 09:05 Asia/Shanghai -> Daily Brief Digest + High-Priority Instant Reminder sent
    const schedRun1 = await apiFetch('/api/v1/notifications/run-schedule', {
      method: 'POST',
      token: desktopToken,
      body: { nowMs: MON_0905_SH },
    });
    assert.equal(schedRun1.status, 200);
    assert.equal(schedRun1.json.ok, true);
    assert.equal(schedRun1.json.digestsSent.length, 1);
    assert.equal(schedRun1.json.digestsSent[0].idempotencyKey, 'sched:digest:rule_e2e_morning:ou_andy_owner:2026-06-15');
    assert.equal(schedRun1.json.remindersSent.length, 1);
    assert.equal(schedRun1.json.remindersSent[0].workItemId, workItemId);
    assert.equal(sentFeishuMessages.length, 2);
    assert.equal(sentFeishuMessages[0].receiveId, 'ou_andy_owner');
    assert.equal(sentFeishuMessages[1].receiveId, 'ou_andy_owner');

    // Trigger schedule again at Monday 09:20 Asia/Shanghai -> both digest & instant reminder deduped cleanly
    const schedRun2 = await apiFetch('/api/v1/notifications/run-schedule', {
      method: 'POST',
      token: desktopToken,
      body: { nowMs: MON_0920_SH },
    });
    assert.equal(schedRun2.status, 200);
    assert.equal(schedRun2.json.digestsSent.length, 0);
    assert.equal(schedRun2.json.remindersSent.length, 0);
    assert.equal(schedRun2.json.skippedDedupe.length, 2);
    assert.ok(
      schedRun2.json.skippedDedupe.some((d) => d.idempotencyKey === 'sched:digest:rule_e2e_morning:ou_andy_owner:2026-06-15'),
    );
    assert.equal(sentFeishuMessages.length, 2);

    // Save existing user draft first, then generate AI draft with persist: false
    const userDraftText = '用户手写草稿：Project Cobalt 下行保护条款内部核对中，请勿自动覆盖。';
    const saveDraftRes = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}/draft`, {
      method: 'PUT',
      token: desktopToken,
      body: { content: userDraftText },
    });
    assert.equal(saveDraftRes.status, 200);
    assert.equal(saveDraftRes.json.draft.content, userDraftText);

    const genDraftRes = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}/draft/generate`, {
      method: 'POST',
      token: desktopToken,
      body: {
        persist: false,
        tone: 'professional',
        instruction: '强调周五前反馈结构方案要点',
      },
    });
    assert.equal(genDraftRes.status, 200);
    assert.equal(genDraftRes.json.ok, true);
    assert.equal(genDraftRes.json.saved, false);
    assert.equal(genDraftRes.json.preservedExistingDraft, true);
    assert.equal(genDraftRes.json.generatedDraft.disclaimer, DRAFT_DISCLAIMER);
    assert.ok(genDraftRes.json.generatedDraft.content.length > 0);
    assert.ok(genDraftRes.json.generatedDraft.citations.length >= 1);
    assert.equal(genDraftRes.json.existingDraft.content, userDraftText);

    // Verify stored user draft was NOT overwritten
    const getDraftAfter = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}/draft`, {
      token: desktopToken,
    });
    assert.equal(getDraftAfter.status, 200);
    assert.equal(getDraftAfter.json.draft.content, userDraftText);

    // Record idempotent decision (201 first, 200 replay)
    const dec1 = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}/decisions`, {
      method: 'POST',
      token: desktopToken,
      headers: { 'Idempotency-Key': 'e2e-decision-cobalt-1' },
      body: { action: 'proceed', note: '已确认跨渠道依据，准备回复 Colin' },
    });
    assert.equal(dec1.status, 201);
    assert.equal(dec1.json.ok, true);
    assert.equal(dec1.json.created, true);

    const dec2 = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}/decisions`, {
      method: 'POST',
      token: desktopToken,
      headers: { 'Idempotency-Key': 'e2e-decision-cobalt-1' },
      body: { action: 'proceed', note: '已确认跨渠道依据，准备回复 Colin' },
    });
    assert.equal(dec2.status, 200);
    assert.equal(dec2.json.ok, true);
    assert.equal(dec2.json.created, false);
    assert.equal(dec2.json.idempotentReplay, true);
    assert.equal(dec2.json.decision.id, dec1.json.decision.id);

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 5: External Read-Only MCP Server (Real stdio subprocess!) + Revocation
    // ═════════════════════════════════════════════════════════════════════════
    // Pair a dedicated revocable device session for the external MCP client (requires admin key)
    const mcpPairCodeRes = await apiFetch('/api/v1/pairing/codes', {
      method: 'POST',
      headers: { 'x-briefdesk-admin-key': ADMIN_KEY },
      body: { deviceName: 'External MCP Agent' },
    });
    assert.equal(mcpPairCodeRes.status, 200);

    const mcpExchangeRes = await apiFetch('/api/v1/pairing/exchange', {
      method: 'POST',
      body: { code: mcpPairCodeRes.json.code, deviceName: 'External MCP Agent', platform: 'cli' },
    });
    assert.equal(mcpExchangeRes.status, 200);
    const mcpToken = mcpExchangeRes.json.token;
    const mcpSessionId = mcpExchangeRes.json.session.id;

    const mcpRpc = startMcpStdio(t, { dbPath, vaultDir, token: mcpToken });

    // 1. initialize
    mcpRpc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: MCP_INIT_PARAMS });
    const mcpInit = await mcpRpc.receive();
    assert.equal(mcpInit.id, 1);
    assert.equal(mcpInit.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(mcpInit.result.serverInfo.name, 'briefdesk');
    mcpRpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // 2. tools/list -> assert strictly 4 read-only tools
    mcpRpc.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const mcpToolsRes = await mcpRpc.receive();
    assert.equal(mcpToolsRes.id, 2);
    assert.deepEqual(
      mcpToolsRes.result.tools.map((tool) => tool.name),
      EXPECTED_MCP_TOOLS,
    );
    assert.equal(mcpToolsRes.result.tools.length, 4);
    assert.ok(mcpToolsRes.result.tools.every((tool) => tool.annotations?.readOnlyHint === true));

    // 3. briefdesk_list_brief
    mcpRpc.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'briefdesk_list_brief', arguments: { status: 'all' } },
    });
    const mcpBrief = unwrapMcpToolData(await mcpRpc.receive());
    assert.ok(mcpBrief.items.some((item) => item.id === workItemId));

    // 4. briefdesk_get_work_item_evidence (before revocation -> sees BOTH Gmail & WeCom citations)
    mcpRpc.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'briefdesk_get_work_item_evidence', arguments: { workItemId } },
    });
    const mcpEvBefore = unwrapMcpToolData(await mcpRpc.receive());
    assert.equal(mcpEvBefore.item.detailsRestricted, false);
    const mcpEvIdsBefore = new Set(mcpEvBefore.item.evidence.map((e) => e.sourceVersionId));
    assert.equal(mcpEvIdsBefore.has(gmailSv.id), true);
    assert.equal(mcpEvIdsBefore.has(wecomSv.id), true);

    // 5. briefdesk_get_sync_status (both connections visible)
    mcpRpc.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'briefdesk_get_sync_status', arguments: {} },
    });
    const mcpSyncBefore = unwrapMcpToolData(await mcpRpc.receive());
    assert.deepEqual(
      mcpSyncBefore.connections.map((c) => c.id).sort(),
      ['conn_gmail_e2e', 'conn_wecom_e2e'],
    );

    // 6. Revoke Gmail connection -> MCP MUST immediately hide Gmail evidence & restrict derived card text
    const revokeGmailRes = await apiFetch('/api/v1/connections', {
      method: 'POST',
      token: desktopToken,
      body: {
        id: 'conn_gmail_e2e',
        channel: 'gmail',
        displayName: 'Google Workspace 邮箱',
        status: 'revoked',
        labelIds: [{ id: 'INBOX', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
      },
    });
    assert.equal(revokeGmailRes.status, 200);
    assert.equal(revokeGmailRes.json.connection.status, 'revoked');

    mcpRpc.send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'briefdesk_get_work_item_evidence', arguments: { workItemId } },
    });
    const mcpEvAfterConnRevoke = unwrapMcpToolData(await mcpRpc.receive());
    assert.deepEqual(
      mcpEvAfterConnRevoke.item.evidence.map((e) => e.sourceVersionId),
      [wecomSv.id],
    );
    assert.equal(mcpEvAfterConnRevoke.item.detailsRestricted, true);
    assert.equal(mcpEvAfterConnRevoke.item.title, null);
    assert.equal(mcpEvAfterConnRevoke.item.summary, null);

    // 7. Revoke MCP device session via admin key -> IMMEDIATE unauthorized rejection
    const revokeSessionRes = await apiFetch(`/api/v1/sessions/${encodeURIComponent(mcpSessionId)}/revoke`, {
      method: 'POST',
      headers: { 'x-briefdesk-admin-key': ADMIN_KEY },
      body: {},
    });
    assert.equal(revokeSessionRes.status, 200);
    assert.equal(revokeSessionRes.json.ok, true);
    assert.equal(revokeSessionRes.json.revoked, true);

    mcpRpc.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'briefdesk_list_brief', arguments: {} },
    });
    const mcpAfterSessionRevoke = await mcpRpc.receive();
    assert.deepEqual(mcpAfterSessionRevoke, {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32001, message: 'session_revoked_or_invalid' },
    });

    const mcpExit = await mcpRpc.close();
    assert.deepEqual(mcpExit, [0, null]);

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 6: Public Monitoring Pilot via HTTP API (RSS + Atom + Dedupe + Review)
    // ═════════════════════════════════════════════════════════════════════════
    const createSubRes = await apiFetch('/api/v1/monitoring/subscriptions', {
      method: 'POST',
      token: desktopToken,
      body: {
        id: 'sub_neverdia_e2e',
        name: 'NEVERDIA',
        brand: 'NEVERDIA',
        aliases: ['Neverdia Corp'],
        competitors: [{ name: 'RivalChip', aliases: ['RC'] }],
        excludeTerms: ['招聘'],
        frequency: 'daily',
        sources: [
          { url: RSS_FEED_URL, name: 'NEVERDIA IR RSS' },
          { url: ATOM_FEED_URL, name: 'Industry Wire Atom' },
        ],
      },
    });
    assert.equal(createSubRes.status, 200);
    assert.equal(createSubRes.json.ok, true);
    assert.equal(createSubRes.json.created, true);
    assert.equal(createSubRes.json.subscription.id, 'sub_neverdia_e2e');

    // Collect RSS + Atom items (1 official + 2 reprints + 1 user feedback; 1 hiring excluded)
    const collectMonRes = await apiFetch('/api/v1/monitoring/subscriptions/sub_neverdia_e2e/collect', {
      method: 'POST',
      token: desktopToken,
      body: {
        from: MON_START,
        to: MON_END,
        nowMs: Date.parse(MON_END),
      },
    });
    assert.equal(collectMonRes.status, 200);
    assert.equal(collectMonRes.json.ok, true);
    assert.equal(collectMonRes.json.status, 'complete');
    assert.equal(collectMonRes.json.matchedCount, 4);
    assert.equal(collectMonRes.json.items.length, 4);

    // Fetch report -> verify duplicate media reprints deduplicated into 1 original official announcement
    const reportQuery = `window=daily&from=${encodeURIComponent(MON_START)}&to=${encodeURIComponent(MON_END)}`;
    const reportRes1 = await apiFetch(`/api/v1/monitoring/subscriptions/sub_neverdia_e2e/report?${reportQuery}`, {
      token: desktopToken,
    });
    assert.equal(reportRes1.status, 200);
    assert.equal(reportRes1.json.ok, true);
    assert.equal(reportRes1.json.coverage.status, 'complete');
    assert.equal(reportRes1.json.observedCount, 4);
    assert.equal(reportRes1.json.sampleSize, 2);
    assert.equal(reportRes1.json.originalEvidenceCount, 2);

    const officialEvent = reportRes1.json.events.find((e) => e.originalUrl === OFFICIAL_IR_URL);
    assert.ok(officialEvent, 'Expected deduplicated official NEVERDIA IR event');
    assert.equal(officialEvent.repostCount, 2);

    const feedbackEvent = reportRes1.json.events.find((e) => e.evidence?.nativeId === 'urn:wire:user-feedback-1');
    assert.ok(feedbackEvent, 'Expected user feedback event');
    assert.equal(feedbackEvent.evidence.sentiment, 'negative');
    assert.deepEqual(feedbackEvent.evidence.topics, ['price']);

    // Submit human review correction & confirm updated report reflects the correction
    const feedbackItemId = feedbackEvent.evidence.id;
    const reviewRes = await apiFetch(
      `/api/v1/monitoring/subscriptions/sub_neverdia_e2e/items/${feedbackItemId}/review`,
      {
        method: 'POST',
        token: desktopToken,
        body: {
          sentiment: 'mixed',
          topics: ['price', 'features'],
        },
      },
    );
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.json.ok, true);
    assert.equal(reviewRes.json.review.sentiment, 'mixed');
    assert.deepEqual(reviewRes.json.review.topics, ['price', 'features']);

    const reportRes2 = await apiFetch(`/api/v1/monitoring/subscriptions/sub_neverdia_e2e/report?${reportQuery}`, {
      token: desktopToken,
    });
    assert.equal(reportRes2.status, 200);
    const updatedFeedbackEvent = reportRes2.json.events.find((e) => e.evidence?.id === feedbackItemId);
    assert.ok(updatedFeedbackEvent);
    assert.equal(updatedFeedbackEvent.evidence.sentiment, 'mixed');
    assert.deepEqual(updatedFeedbackEvent.evidence.topics, ['price', 'features']);
    assert.ok(reportRes2.json.feedback.some((f) => f.topic === 'features' && f.count === 1));

    // ═════════════════════════════════════════════════════════════════════════
    // STEP 7: Pre-Upgrade Backup, Migrations & Encrypted Restore Verification
    // ═════════════════════════════════════════════════════════════════════════
    const expectedCounts = {
      connections: store.db.prepare('SELECT COUNT(*) AS c FROM connection').get().c,
      credentials: store.db.prepare('SELECT COUNT(*) AS c FROM credential').get().c,
      sourceVersions: store.db.prepare('SELECT COUNT(*) AS c FROM source_version').get().c,
      workItems: store.db.prepare('SELECT COUNT(*) AS c FROM work_item').get().c,
      decisions: store.db.prepare('SELECT COUNT(*) AS c FROM decision').get().c,
    };
    assert.equal(expectedCounts.connections, 2);
    assert.equal(expectedCounts.credentials, 2);
    assert.equal(expectedCounts.sourceVersions, 2);
    assert.ok(expectedCounts.workItems >= 1);
    assert.equal(expectedCounts.decisions, 1);

    // Quiesce API, Sidecar & Store before running pre-upgrade migrations/backup
    await closeApp();
    await stopSidecar();
    closeStore();

    const migrationRes = await runMigrations({
      dbPath,
      vaultDir,
      keyFilePath,
      backupDir,
      recoveryKey: RECOVERY_KEY,
      backupWhenCurrent: true,
    });
    assert.equal(migrationRes.ok, true);
    assert.equal(migrationRes.dryRun, false);
    assert.ok(migrationRes.backupPath && migrationRes.backupPath.endsWith('.bdbak'));
    assert.ok(migrationRes.rollbackCommand && migrationRes.rollbackCommand.includes('restore'));
    assert.ok(migrationRes.status.currentVersion >= 1);

    const backupStat = await stat(migrationRes.backupPath);
    assert.ok(backupStat.isFile() && backupStat.size > 0);

    const verifyRes = await restoreEncryptedBackup({
      backupPath: migrationRes.backupPath,
      recoveryKey: RECOVERY_KEY,
      verifyOnly: true,
    });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.verified, true);
    assert.equal(verifyRes.verifyOnly, true);
    assert.equal(verifyRes.restored, false);
    assert.equal(verifyRes.integrityCheck, 'ok');
    assert.equal(verifyRes.hasMasterKey, true);
    assert.ok(verifyRes.vaultFilesVerified >= 2);
    assert.equal(verifyRes.counts.connections, expectedCounts.connections);
    assert.equal(verifyRes.counts.credentials, expectedCounts.credentials);
    assert.equal(verifyRes.counts.sourceVersions, expectedCounts.sourceVersions);
    assert.equal(verifyRes.counts.workItems, expectedCounts.workItems);
    assert.equal(verifyRes.counts.decisions, expectedCounts.decisions);
  },
);
