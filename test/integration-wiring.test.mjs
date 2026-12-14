import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollectorRunner, resolveCollectorType } from '../src/collectors/runner.mjs';
import { createStore } from '../src/db/store.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { buildApp, buildServer } from '../src/server/app.mjs';
import { validateCredentialShape } from '../src/server/preflight.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-wiring-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeGmailMessage(id, { text, from = 'Colin Ryan <colin@cobalt.example>', labelIds = ['INBOX', 'UNREAD'], historyId = '10002', internalDate }) {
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
        { name: 'Subject', value: `Subject ${id}` },
        { name: 'Message-ID', value: `<${id}@cobalt.example>` },
      ],
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. Gmail Collector Wiring in runner.mjs & preflight.mjs
// ═══════════════════════════════════════════════════════════════════════════

test('resolveCollectorType distinguishes gmail from msgraph and imap cleanly', () => {
  assert.equal(resolveCollectorType({ channel: 'gmail' }), 'gmail');
  assert.equal(resolveCollectorType({ channel: 'email', collectorType: 'gmail' }), 'gmail');
  assert.equal(resolveCollectorType({ channel: 'email', provider: 'google' }), 'gmail');
  assert.equal(resolveCollectorType({ channel: 'email', scope: { provider: 'google_workspace' } }), 'gmail');
  assert.equal(resolveCollectorType({ channel: 'email', labelIds: ['INBOX'] }), 'gmail');
  assert.equal(resolveCollectorType({ channel: 'email', scope: { labelIds: ['Label_1'] } }), 'gmail');
  assert.equal(
    resolveCollectorType({ channel: 'email' }, { accessToken: 'tok' }, { kind: 'gmail_oauth' }),
    'gmail',
  );

  // MS Graph detection MUST remain untouched for existing channel='email' OAuth connections
  assert.equal(resolveCollectorType({ channel: 'msgraph' }), 'msgraph');
  assert.equal(
    resolveCollectorType({ channel: 'email', scope: { folders: ['Inbox'] } }, { refreshToken: 'r', tenantId: 't', clientId: 'c' }),
    'msgraph',
  );

  // IMAP detection MUST remain untouched
  assert.equal(
    resolveCollectorType({ channel: 'email', imap: { host: 'imap.example.com' } }),
    'email',
  );
});

test('runner.mjs orchestrates gmail (with expired token auto-refresh) alongside other channels via HTTP sync routes', async () => {
  await withTempDir(async (dir) => {
    const tNow = Date.parse('2026-06-15T10:00:00.000Z');
    const dbPath = join(dir, 'gmail-runner.sqlite');
    const vaultDir = join(dir, 'vault');

    let tokenRefreshes = 0;
    const msg1 = makeGmailMessage('gm_msg_1', {
      text: 'Hi Andy，请确认 Project Cobalt 结构方案。',
      labelIds: ['INBOX', 'UNREAD'],
      historyId: '50001',
      internalDate: tNow - 60_000,
    });
    const msg2 = makeGmailMessage('gm_msg_2', {
      text: '项目标签内的跟进邮件。',
      labelIds: ['Label_Cobalt'],
      historyId: '50002',
      internalDate: tNow - 30_000,
    });

    const gmailFetch = async (url, opts) => {
      if (url.href === 'https://oauth2.googleapis.com/token') {
        tokenRefreshes += 1;
        const form = new URLSearchParams(opts.body);
        assert.equal(form.get('grant_type'), 'refresh_token');
        assert.equal(form.get('refresh_token'), 'gmail_refresh_1');
        assert.equal(form.get('client_id'), 'gmail_client_id');
        assert.equal(form.get('client_secret'), 'gmail_client_secret');
        return Response.json({
          access_token: 'gmail_fresh_access_2',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }

      assert.equal(opts.headers.Authorization, 'Bearer gmail_fresh_access_2');
      const path = url.pathname.replace(/^\/gmail\/v1\/users\/me\//, '');
      if (path === 'messages') {
        const label = url.searchParams.get('labelIds');
        if (label === 'INBOX') return Response.json({ messages: [{ id: 'gm_msg_1' }] });
        if (label === 'Label_Cobalt') return Response.json({ messages: [{ id: 'gm_msg_2' }] });
      }
      if (path === 'history') {
        const startHistoryId = url.searchParams.get('startHistoryId');
        return Response.json({ history: [], historyId: startHistoryId });
      }
      if (path === 'messages/gm_msg_1') {
        const fields = url.searchParams.get('fields');
        return Response.json(
          fields ? Object.fromEntries(fields.split(',').map((f) => [f, msg1[f]])) : msg1,
        );
      }
      if (path === 'messages/gm_msg_2') {
        const fields = url.searchParams.get('fields');
        return Response.json(
          fields ? Object.fromEntries(fields.split(',').map((f) => [f, msg2[f]])) : msg2,
        );
      }
      assert.fail(`Unexpected Gmail URL: ${url.href}`);
    };

    const app = buildApp({
      dbPath,
      vaultDir,
      collectorRunner: ({ store }) =>
        createCollectorRunner({
          store,
          now: () => tNow,
          connections: [
            {
              id: 'conn_gmail_main',
              channel: 'gmail',
              displayName: 'Google Workspace 邮箱',
              labelIds: ['INBOX', 'Label_Cobalt'],
              fetchRequest: gmailFetch,
              sleep: async () => {},
            },
            {
              id: 'conn_wecom_side',
              channel: 'wecom',
              displayName: '企微存档',
              approvedRooms: ['wr_cobalt'],
              async fetchSeqMessages({ seq }) {
                if (seq > 0) return { hasMore: false, chatdata: [] };
                return {
                  hasMore: false,
                  chatdata: [
                    {
                      seq: 1,
                      msgid: 'wc_sync_1',
                      action: 'send',
                      from: 'wm_colin',
                      tolist: ['emp_andy'],
                      roomid: 'wr_cobalt',
                      msgtime: tNow - 10_000,
                      msgtype: 'text',
                      text: { content: '企微同步消息' },
                    },
                  ],
                };
              },
            },
          ],
        }),
    });

    try {
      // Save expired Gmail OAuth credential via POST /api/v1/connections
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_gmail_main',
          channel: 'gmail',
          displayName: 'Google Workspace 邮箱',
          labelIds: ['INBOX', 'Label_Cobalt'],
          credential: {
            kind: 'gmail_oauth',
            clientId: 'gmail_client_id',
            clientSecret: 'gmail_client_secret',
            accessToken: 'gmail_expired_tok',
            refreshToken: 'gmail_refresh_1',
            expiresAt: '2026-06-15T09:00:00.000Z', // expired before tNow
          },
        },
      });
      assert.equal(createRes.statusCode, 200);
      assert.equal(createRes.json().connection.channel, 'gmail');
      assert.equal(JSON.stringify(createRes.json()).includes('gmail_client_secret'), false);

      // Sync Gmail connection through runner -> expired token auto-refreshes & ingests both labels
      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_gmail_main/sync',
        payload: {},
      });
      assert.equal(syncRes.statusCode, 200);
      const syncBody = syncRes.json();
      assert.equal(syncBody.ok, true);
      assert.equal(syncBody.channel, 'gmail');
      assert.equal(syncBody.fetchedCount, 2);
      assert.equal(syncBody.createdCount, 2);
      assert.equal(syncBody.coverageStatus, 'complete');
      assert.deepEqual(syncBody.coverageGaps, []);
      assert.equal(syncBody.unavailableCount, 0);
      assert.equal(tokenRefreshes, 1);

      // Refreshed access token was persisted encrypted back into store
      const refreshedCred = app.store.loadConnectionCredential({
        connectionId: 'conn_gmail_main',
        kind: 'gmail_oauth',
        nowMs: tNow,
      });
      assert.equal(refreshedCred.status, 'active');
      assert.equal(refreshedCred.data.accessToken, 'gmail_fresh_access_2');

      // Sync all channels together (gmail + wecom)
      const allRes = await app.inject({ method: 'POST', url: '/api/v1/sync', payload: {} });
      assert.equal(allRes.statusCode, 200);
      const allBody = allRes.json();
      assert.equal(allBody.total, 2);
      assert.equal(allBody.succeeded, 2);
      assert.equal(allBody.failed, 0);
      assert.equal(app.store.getStats().counts.sourceVersions, 3);
    } finally {
      await app.close();
    }
  });
});

test('preflight.mjs validates gmail credential shape and probes gmail offline & with custom prober', async () => {
  // Direct shape validation checks
  assert.equal(validateCredentialShape('gmail', { accessToken: 'ya29.test' }).ok, true);
  assert.equal(
    validateCredentialShape('gmail', {
      refreshToken: '1//ref',
      clientId: 'cid',
      clientSecret: 'csec',
    }).ok,
    true,
  );
  assert.equal(validateCredentialShape('gmail', { refreshToken: '1//ref' }).ok, false);
  assert.equal(validateCredentialShape('gmail', {}).ok, false);

  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'gmail-probe.sqlite');
    const vaultDir = join(dir, 'vault');

    // 1. Offline default probe (no outbound network calls)
    const appOffline = buildApp({ dbPath, vaultDir });
    try {
      await appOffline.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_gmail_valid',
          channel: 'gmail',
          labelIds: ['INBOX'],
          credential: {
            kind: 'gmail_oauth',
            accessToken: 'ya29.valid_token',
            refreshToken: '1//valid_refresh',
            clientId: 'cid_1',
            clientSecret: 'csec_1',
            expiresAt: '2030-01-01T00:00:00.000Z',
          },
        },
      });
      const okProbe = await appOffline.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_gmail_valid/probe',
        payload: {},
      });
      assert.equal(okProbe.statusCode, 200);
      assert.equal(okProbe.json().ok, true);
      assert.equal(okProbe.json().details.mode, 'gmail_oauth_validation');
      assert.equal(okProbe.json().details.accessConfigured, true);
      assert.equal(okProbe.json().details.refreshConfigured, true);
      assert.equal(okProbe.json().details.clientConfigured, true);

      // Incomplete Gmail credential (only refreshToken without clientId/clientSecret) fails probe
      await appOffline.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_gmail_incomplete',
          channel: 'gmail',
          labelIds: ['INBOX'],
          credential: {
            kind: 'gmail_oauth',
            refreshToken: '1//only_refresh',
          },
        },
      });
      const badProbe = await appOffline.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_gmail_incomplete/probe',
        payload: {},
      });
      assert.equal(badProbe.statusCode, 401);
      assert.equal(badProbe.json().ok, false);
      assert.equal(badProbe.json().error, 'credential_incomplete');
      assert.equal(badProbe.json().credentialStatus, 'invalid');
    } finally {
      await appOffline.close();
    }

    // 2. Custom connectionProbers.gmail handling revoked OAuth grant
    const appCustom = buildApp({
      dbPath,
      vaultDir,
      connectionProbers: {
        gmail: async () => ({
          ok: false,
          code: 'invalid_grant',
          error: 'invalid_grant',
          message: 'Gmail OAuth grant revoked',
        }),
      },
    });
    try {
      const revokedProbe = await appCustom.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_gmail_valid/probe',
        payload: {},
      });
      assert.equal(revokedProbe.statusCode, 401);
      assert.equal(revokedProbe.json().ok, false);
      assert.equal(revokedProbe.json().credentialStatus, 'revoked');
      assert.equal(revokedProbe.json().connectionStatus, 'revoked');
    } finally {
      await appCustom.close();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. Monitoring API Wiring (/api/v1/monitoring/*)
// ═══════════════════════════════════════════════════════════════════════════

test('Monitoring API: auth guard, lazy schema, NEVERDIA subscription, collect via monitoringFetch, reprint dedupe & human review persistence', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'monitoring-api.sqlite');
    const vaultDir = join(dir, 'vault');
    const ADMIN_KEY = 'adm_wiring_secret_123';
    const START = '2026-06-05T00:00:00.000Z';
    const END = '2026-06-06T00:00:00.000Z';
    const IR_FEED = 'https://ir.neverdia.test/feed.json';
    const WIRE_FEED = 'https://wire.test/feed.json';
    const OFFICIAL_URL = 'https://ir.neverdia.test/posts/h1-guidance';

    const feeds = new Map([
      [
        IR_FEED,
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'NEVERDIA IR',
          items: [
            {
              id: 'archive_old',
              url: 'https://ir.neverdia.test/posts/archive-old',
              title: 'Archive notice',
              content_text: 'Earlier archive item',
              date_published: '2026-05-20T00:00:00Z',
            },
            {
              id: 'ir_guidance',
              url: OFFICIAL_URL,
              title: 'NEVERDIA 2026年上半年业绩预告',
              content_text: 'NEVERDIA 预计2026年上半年营业收入同比增长 8%-12%。',
              date_published: '2026-06-05T08:00:00Z',
            },
          ],
        }),
      ],
      [
        WIRE_FEED,
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Industry Wire',
          items: [
            {
              id: 'wire_old',
              url: 'https://wire.test/old',
              title: 'Older wire story',
              content_text: 'Unrelated history',
              date_published: '2026-05-15T00:00:00Z',
            },
            {
              id: 'reprint_1',
              url: 'https://wire.test/reprint-1',
              external_url: OFFICIAL_URL,
              title: '转载：NEVERDIA 上半年营收预增 8%-12%',
              content_text: '据公告显示，NEVERDIA 上半年营收增长 8%-12%。',
              date_published: '2026-06-05T09:30:00Z',
              _briefdesk: { kind: 'repost', original_url: OFFICIAL_URL },
            },
            {
              id: 'reprint_2',
              url: 'https://wire.test/reprint-2',
              title: '转述：NEVERDIA 2026 H1 业绩预告',
              content_text: '引用 NEVERDIA 官方公告，2026年上半年营收预计预增 8% 至 12%。',
              date_published: '2026-06-05T11:00:00Z',
              _briefdesk: { kind: 'repost' },
            },
            {
              id: 'user_feedback',
              url: 'https://wire.test/review-1',
              title: 'NEVERDIA 新品定价讨论',
              content_text: 'NEVERDIA 新版价格太贵，性价比失望。',
              date_published: '2026-06-05T14:00:00Z',
            },
            {
              id: 'excluded_item',
              url: 'https://wire.test/job-1',
              title: 'NEVERDIA 校园招聘启事',
              content_text: 'NEVERDIA 招聘工程师',
              date_published: '2026-06-05T15:00:00Z',
            },
          ],
        }),
      ],
    ]);

    const app = buildServer({
      dbPath,
      vaultDir,
      requireAuth: true,
      adminKey: ADMIN_KEY,
      monitoringFetch: async (url) => {
        const body = feeds.get(url);
        if (!body) return new Response('Not Found', { status: 404 });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/feed+json' } });
      },
    });

    try {
      // Lazy schema check: monitoring tables are NOT created until first monitoring route call
      const tablesBefore = app.store.db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'monitoring_%'")
        .all();
      assert.equal(tablesBefore.length, 0);

      // Auth guard enforces 401 without credentials on all monitoring routes
      const unauthList = await app.inject({ method: 'GET', url: '/api/v1/monitoring/subscriptions' });
      assert.equal(unauthList.statusCode, 401);
      const unauthCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/monitoring/subscriptions',
        payload: { brand: 'NEVERDIA', sources: [IR_FEED] },
      });
      assert.equal(unauthCreate.statusCode, 401);

      // Obtain a paired device session token
      const pairCode = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        headers: { 'x-briefdesk-admin-key': ADMIN_KEY },
        payload: { deviceName: 'Integration Mac' },
      });
      assert.equal(pairCode.statusCode, 200);
      const exchanged = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pairCode.json().code, deviceName: 'Integration Mac' },
      });
      assert.equal(exchanged.statusCode, 200);
      const authHeaders = { authorization: `Bearer ${exchanged.json().token}` };

      // 1. Create NEVERDIA subscription
      const saveRes = await app.inject({
        method: 'POST',
        url: '/api/v1/monitoring/subscriptions',
        headers: authHeaders,
        payload: {
          id: 'sub_neverdia',
          name: 'NEVERDIA',
          brand: 'NEVERDIA',
          aliases: ['Neverdia Corp'],
          competitors: [{ name: 'RivalChip', aliases: ['RC'] }],
          excludeTerms: ['招聘'],
          frequency: 'daily',
          sources: [
            { url: IR_FEED, name: 'NEVERDIA IR' },
            { url: WIRE_FEED, name: 'Industry Wire' },
          ],
        },
      });
      assert.equal(saveRes.statusCode, 200);
      assert.equal(saveRes.json().ok, true);
      assert.equal(saveRes.json().created, true);
      assert.equal(saveRes.json().subscription.id, 'sub_neverdia');

      // List subscriptions
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/monitoring/subscriptions',
        headers: authHeaders,
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().subscriptions.length, 1);
      assert.equal(listRes.json().subscriptions[0].brand, 'NEVERDIA');

      // 2. Collect via injected monitoringFetch
      const collectRes = await app.inject({
        method: 'POST',
        url: '/api/v1/monitoring/subscriptions/sub_neverdia/collect',
        headers: authHeaders,
        payload: {
          from: START,
          to: END,
          nowMs: Date.parse(END),
        },
      });
      assert.equal(collectRes.statusCode, 200);
      const collectBody = collectRes.json();
      assert.equal(collectBody.ok, true);
      assert.equal(collectBody.status, 'complete');
      // 1 official announcement + 2 reprints + 1 feedback = 4 matched (excluded_item filtered out)
      assert.equal(collectBody.matchedCount, 4);
      assert.equal(collectBody.items.length, 4);

      // 3. Generate report with window/from/to -> verify reprint dedupe!
      const reportRes = await app.inject({
        method: 'GET',
        url: `/api/v1/monitoring/subscriptions/sub_neverdia/report?window=daily&from=${encodeURIComponent(START)}&to=${encodeURIComponent(END)}`,
        headers: authHeaders,
      });
      assert.equal(reportRes.statusCode, 200);
      const report = reportRes.json();
      assert.equal(report.ok, true);
      assert.equal(report.coverage.status, 'complete');
      assert.equal(report.observedCount, 4); // 1 official + 2 reprints + 1 feedback
      assert.equal(report.sampleSize, 2); // reprints deduplicated into the official announcement!
      assert.equal(report.originalEvidenceCount, 2);
      const guidanceEvent = report.events.find((e) => e.originalUrl === OFFICIAL_URL);
      assert.ok(guidanceEvent);
      assert.equal(guidanceEvent.repostCount, 2);
      assert.match(report.markdown, /NEVERDIA舆情日报/);
      assert.match(report.markdown, /去重后新增独立样本 2 条/);

      const feedbackEvent = report.events.find((e) => e.evidence?.nativeId === 'user_feedback');
      assert.ok(feedbackEvent);
      assert.equal(feedbackEvent.evidence.sentiment, 'negative');
      assert.deepEqual(feedbackEvent.evidence.topics, ['price']);

      // 4. Persist manual human review correction & verify updated report
      const feedbackItemId = feedbackEvent.evidence.id;
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/api/v1/monitoring/subscriptions/sub_neverdia/items/${feedbackItemId}/review`,
        headers: authHeaders,
        payload: {
          sentiment: 'mixed',
          topics: ['price', 'features'],
        },
      });
      assert.equal(reviewRes.statusCode, 200);
      assert.equal(reviewRes.json().ok, true);
      assert.equal(reviewRes.json().review.sentiment, 'mixed');
      assert.deepEqual(reviewRes.json().review.topics, ['price', 'features']);

      const updatedReportRes = await app.inject({
        method: 'GET',
        url: `/api/v1/monitoring/subscriptions/sub_neverdia/report?window=daily&to=${encodeURIComponent(END)}`,
        headers: authHeaders,
      });
      assert.equal(updatedReportRes.statusCode, 200);
      const updatedReport = updatedReportRes.json();
      const updatedFeedbackEvent = updatedReport.events.find((e) => e.evidence?.id === feedbackItemId);
      assert.equal(updatedFeedbackEvent.evidence.sentiment, 'mixed');
      assert.deepEqual(updatedFeedbackEvent.evidence.topics, ['price', 'features']);
      assert.ok(updatedReport.feedback.some((f) => f.topic === 'features' && f.count === 1));

      // Verify 404 on unknown subscription / unknown item
      const notFoundSub = await app.inject({
        method: 'GET',
        url: '/api/v1/monitoring/subscriptions/sub_missing/report',
        headers: authHeaders,
      });
      assert.equal(notFoundSub.statusCode, 404);
      const notFoundItem = await app.inject({
        method: 'POST',
        url: '/api/v1/monitoring/subscriptions/sub_neverdia/items/999999/review',
        headers: authHeaders,
        payload: { excluded: true },
      });
      assert.equal(notFoundItem.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. Identity P2 API Wiring (/api/v1/identity/p2/*)
// ═══════════════════════════════════════════════════════════════════════════

test('Identity P2 API: auth guard, signature extraction with anti-hallucination, P2 recompute with continuity & mid-zone assist, and calibration status', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'identity-p2-api.sqlite');
    const vaultDir = join(dir, 'vault');
    const ADMIN_KEY = 'adm_p2_secret_456';

    const app = buildApp({
      dbPath,
      vaultDir,
      requireAuth: true,
      adminKey: ADMIN_KEY,
      provider: createProvider('mock'),
    });
    const authHeaders = { 'x-briefdesk-admin-key': ADMIN_KEY };

    try {
      // Auth enforcement on all 3 P2 routes
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/v1/identity/p2/calibration' })).statusCode,
        401,
      );
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/v1/identity/p2/extract-signature', payload: {} })).statusCode,
        401,
      );
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/v1/identity/p2/recompute', payload: {} })).statusCode,
        401,
      );

      // Seed email source with bilingual signature + authoritative title + quoted chain
      const ingestEmail = await app.store.ingestSources({
        connection: { id: 'conn_mail_p2', channel: 'email' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_p2_email_1',
            nativeId: 'mail-p2-1',
            channel: 'email',
            occurredAt: '2026-06-01T09:00:00Z',
            sender: {
              channel: 'email',
              nativeId: 'colin.ryan@cobaltcap.com',
              displayName: 'Colin Ryan',
              attrs: [
                {
                  type: 'title',
                  rawValue: 'Senior Managing Director',
                  authority: 'authoritative',
                  source: 'corp_directory',
                },
              ],
            },
            text: [
              'Hi Andy,',
              '附上 Project Cobalt 的结构方案、溢价与下行保护分析。',
              '',
              'Best regards,',
              '科林·瑞安 | Colin Ryan',
              'Managing Director, Cobalt Capital Ltd.',
              'Mobile: +86 138-0013-8888',
              'Email: colin.ryan@cobaltcap.com',
              '',
              'On May 30, 2026, Someone <other@vendor.com> wrote:',
              '> Mobile: +86 139-0000-0000',
            ].join('\n'),
          },
        ],
      });
      const emailIdentityId = ingestEmail.sources[0].senderIdentityId;

      // 1. POST /api/v1/identity/p2/extract-signature with anti-hallucination & authoritative preservation
      const sigRes = await app.inject({
        method: 'POST',
        url: '/api/v1/identity/p2/extract-signature',
        headers: authHeaders,
        payload: {
          identityId: emailIdentityId,
          sourceVersionId: 'sv_p2_email_1',
          outboundApproved: true,
          mockHints: {
            signatureParse: {
              fields: [
                { type: 'name', value: '科林·瑞安', quote: '科林·瑞安' },
                { type: 'company', value: 'Cobalt Capital Ltd.', quote: 'Cobalt Capital Ltd.' },
                { type: 'title', value: 'Managing Director', quote: 'Managing Director' },
                { type: 'phone', value: '+86 138-0013-8888', quote: '+86 138-0013-8888' },
                // Hallucinated fields that do NOT appear in signature block:
                { type: 'company', value: 'Fake Hallucinated Ventures', quote: 'Fake Hallucinated Ventures' },
                { type: 'phone', value: '+86 139-0000-0000', quote: '+86 139-0000-0000' },
              ],
            },
          },
        },
      });
      assert.equal(sigRes.statusCode, 200);
      const sigBody = sigRes.json();
      assert.equal(sigBody.ok, true);
      assert.equal(sigBody.outboundApproved, true);
      assert.equal(sigBody.usedModel, true);
      // Both hallucinated company and quoted-chain phone MUST be rejected
      assert.equal(sigBody.rejectedFields.length, 2);
      // Verified non-authoritative attrs persisted as 'inferred'
      assert.ok(sigBody.persisted.some((a) => a.type === 'company' && a.authority === 'inferred'));
      assert.ok(sigBody.persisted.some((a) => a.type === 'phone' && a.authority === 'inferred'));
      // Authoritative title MUST NOT be overwritten
      assert.ok(sigBody.skippedAuthoritative.some((a) => a.type === 'title'));

      // Verify persisted attributes exist in SQLite identity_attr
      const persistedRows = app.store.db
        .prepare("SELECT type, authority, source FROM identity_attr WHERE identity_id = ? AND source = 'email_signature'")
        .all(emailIdentityId);
      assert.ok(persistedRows.length >= 2);
      assert.ok(persistedRows.every((r) => r.authority === 'inferred'));

      // 2. Seed a Feishu IM follow-up (same person with partial name & bilingual topic continuity) -> mid-zone + continuity
      await app.store.ingestSources({
        connection: { id: 'conn_feishu_p2', channel: 'feishu' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [
          {
            id: 'sv_p2_feishu_1',
            nativeId: 'om-p2-feishu-1',
            channel: 'feishu',
            occurredAt: '2026-06-03T11:00:00Z',
            sender: {
              channel: 'feishu',
              nativeId: 'ou_colin_im',
              displayName: 'Colin',
            },
            text: 'Following up on Project Cobalt structure, premium and downside protection analysis before committee.',
          },
        ],
      });

      const recomputeRes = await app.inject({
        method: 'POST',
        url: '/api/v1/identity/p2/recompute',
        headers: authHeaders,
        payload: {
          outboundApprovedSourceIds: ['sv_p2_email_1', 'sv_p2_feishu_1'],
          useCalibratedWeights: false,
          adminEnableAutoMerge: false,
          nowMs: Date.parse('2026-06-05T00:00:00Z'),
        },
      });
      assert.equal(recomputeRes.statusCode, 200);
      const recomputeBody = recomputeRes.json();
      assert.equal(recomputeBody.ok, true);
      assert.ok(recomputeBody.continuitySignals.length >= 1);
      assert.ok(recomputeBody.suggestions.length >= 1);
      // Mid-zone judge evaluations ran and never auto-merged
      const evalEntries = Object.values(recomputeBody.midZoneEvaluations || {});
      assert.ok(evalEntries.length >= 1);
      assert.equal(evalEntries[0].canAutoMerge, false);
      assert.equal(evalEntries[0].mode, 'attributes_and_quotes');
      assert.equal(recomputeBody.autoMerged.length, 0);

      // 3. GET /api/v1/identity/p2/calibration on fresh history -> not calibrated, not eligible for auto-merge
      const calBeforeRes = await app.inject({
        method: 'GET',
        url: '/api/v1/identity/p2/calibration',
        headers: authHeaders,
      });
      assert.equal(calBeforeRes.statusCode, 200);
      const calBefore = calBeforeRes.json();
      assert.equal(calBefore.ok, true);
      assert.equal(calBefore.calibrated, false);
      assert.equal(calBefore.sampleCount, 0);
      assert.equal(calBefore.empiricalPrecision, 0);
      assert.equal(calBefore.eligibleForAutoMerge, false);
      assert.ok(typeof calBefore.weights.phone_match === 'number');

      // Seed 200 confirmed + 1 rejected historical decisions -> precision 200/201 >= 0.995
      const insertEvent = app.store.db.prepare(
        `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at)
         VALUES (?, ?, 'user', ?, '2026-06-04T00:00:00Z')`,
      );
      for (let i = 0; i < 200; i += 1) {
        insertEvent.run(
          `evt_confirm_${i}`,
          'confirm',
          JSON.stringify({
            decision: 'confirmed',
            score: 14,
            breakdown: [
              { signal: 'phone_match', weight: 8 },
              { signal: 'company_match', weight: 3 },
              { signal: 'name_exact', weight: 3 },
            ],
          }),
        );
      }
      insertEvent.run(
        'evt_reject_0',
        'reject',
        JSON.stringify({
          decision: 'rejected',
          score: 2,
          breakdown: [{ signal: 'name_same_surname', weight: 1 }],
        }),
      );

      const calAfterRes = await app.inject({
        method: 'GET',
        url: '/api/v1/identity/p2/calibration',
        headers: authHeaders,
      });
      assert.equal(calAfterRes.statusCode, 200);
      const calAfter = calAfterRes.json();
      assert.equal(calAfter.ok, true);
      assert.equal(calAfter.calibrated, true);
      assert.equal(calAfter.sampleCount, 201);
      assert.ok(calAfter.empiricalPrecision >= 0.995);
      assert.equal(calAfter.eligibleForAutoMerge, true);
      assert.ok(calAfter.trainingMetrics);
    } finally {
      await app.close();
    }
  });
});
