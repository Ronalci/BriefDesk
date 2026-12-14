import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMsGraphCollector } from '../src/collectors/msgraph-collector.mjs';
import { createCollectorRunner } from '../src/collectors/runner.mjs';
import { createWecomClient, createWecomCollector } from '../src/collectors/wecom-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile, readRawBlob } from '../src/db/vault.mjs';
import { feishuClient } from '../src/feishu.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m3-ext-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startMinimalImapServer(rawMessage) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = '';
    socket.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] Mock IMAP ready\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!line.trim()) continue;
        const sp = line.indexOf(' ');
        const tag = line.slice(0, sp);
        const rest = line.slice(sp + 1).trim();
        const sp2 = rest.indexOf(' ');
        const cmd = (sp2 === -1 ? rest : rest.slice(0, sp2)).toUpperCase();
        const args = sp2 === -1 ? '' : rest.slice(sp2 + 1).trim();

        if (cmd === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1 UIDPLUS\r\n');
          socket.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (cmd === 'LOGIN') {
          socket.write(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] Logged in\r\n`);
        } else if (cmd === 'LIST' || cmd === 'LSUB') {
          socket.write(`* ${cmd} () "/" "INBOX"\r\n`);
          socket.write(`${tag} OK ${cmd} completed\r\n`);
        } else if (cmd === 'EXAMINE') {
          socket.write('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n');
          socket.write('* 1 EXISTS\r\n');
          socket.write('* 0 RECENT\r\n');
          socket.write('* OK [UIDVALIDITY 501] UIDs valid\r\n');
          socket.write('* OK [UIDNEXT 2] Predicted next UID\r\n');
          socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (cmd === 'UID') {
          if (args.toUpperCase().startsWith('SEARCH')) {
            socket.write('* SEARCH 1\r\n');
            socket.write(`${tag} OK UID SEARCH completed\r\n`);
          } else if (args.toUpperCase().startsWith('FETCH')) {
            const rawBuf = Buffer.from(rawMessage, 'utf8');
            socket.write(`* 1 FETCH (UID 1 FLAGS () INTERNALDATE "01-Jun-2026 09:00:00 +0000" RFC822.SIZE ${rawBuf.length} BODY[] {${rawBuf.length}}\r\n`);
            socket.write(rawBuf);
            socket.write(')\r\n');
            socket.write(`${tag} OK UID FETCH completed\r\n`);
          }
        } else if (cmd === 'LOGOUT') {
          socket.write('* BYE logout\r\n');
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} OK ${cmd} completed\r\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ── 1. MS Graph: OAuth2 refresh + encrypted writeback, pagination, delta, 429 Retry-After, MIME/JSON ──

test('MS Graph collector: OAuth2 refresh persists encrypted credential, handles 429 Retry-After, nextLink & deltaLink', async () => {
  await withTempDir(async (dir) => {
    const tNow = Date.parse('2026-06-10T10:00:00.000Z');
    const store = createStore({ dbPath: join(dir, 'graph.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      store.upsertConnectionConfig({
        id: 'conn_msgraph_1',
        channel: 'msgraph',
        displayName: 'M365 邮箱',
        scope: { folders: ['Inbox'] },
        credential: {
          kind: 'msgraph_oauth',
          tenantId: 'tenant_cobalt',
          clientId: 'client_123',
          clientSecret: 'client_secret_xyz',
          accessToken: 'expired_access_tok',
          refreshToken: 'refresh_tok_1',
          expiresAt: '2026-06-10T09:00:00.000Z', // already expired before tNow
        },
      });

      const rawEmlMsg1 = [
        'From: "Colin Ryan" <colin@cobalt.com>',
        'To: "Andy" <andy@briefdesk.local>',
        'Subject: MS Graph MIME Test',
        'Message-ID: <graph-mime-1@cobalt.com>',
        'Date: Wed, 10 Jun 2026 09:30:00 +0800',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        '这是来自 Microsoft Graph /$value 的原始 EML 正文。',
      ].join('\r\n');

      let tokenRefreshCalls = 0;
      let page1Attempts = 0;
      let phase = 'round_1';
      const sleepWaits = [];

      const collector = createMsGraphCollector({
        store,
        now: () => tNow,
        baseRetryMs: 10,
        maxRetryMs: 500,
        sleep: async (ms) => {
          sleepWaits.push(ms);
        },
        connectionConfig: {
          id: 'conn_msgraph_1',
          displayName: 'M365 邮箱',
          folders: [{ id: 'Inbox', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
        },
        async fetchRequest(url, opts) {
          const href = url.toString();

          // OAuth2 token refresh endpoint
          if (url.pathname.endsWith('/oauth2/v2.0/token')) {
            tokenRefreshCalls += 1;
            const bodyParams = new URLSearchParams(opts.body);
            assert.equal(bodyParams.get('grant_type'), 'refresh_token');
            assert.equal(bodyParams.get('refresh_token'), 'refresh_tok_1');
            assert.equal(bodyParams.get('client_id'), 'client_123');
            return Response.json({
              token_type: 'Bearer',
              expires_in: 3600,
              access_token: 'fresh_access_tok_2',
              refresh_token: 'refresh_tok_2',
            });
          }

          assert.equal(opts.method, 'GET');
          assert.equal(opts.headers.Authorization, 'Bearer fresh_access_tok_2');

          // MIME endpoint: provide for msg_1, 404 for others
          if (url.pathname.endsWith('/messages/msg_1/$value')) {
            return new Response(rawEmlMsg1, { status: 200, headers: { 'Content-Type': 'message/rfc822' } });
          }
          if (url.pathname.endsWith('/$value')) {
            return new Response('Not Found', { status: 404 });
          }

          if (phase === 'round_1') {
            if (url.pathname.endsWith('/mailFolders/Inbox/messages/delta') && !url.searchParams.has('$skiptoken')) {
              page1Attempts += 1;
              if (page1Attempts === 1) {
                return new Response(JSON.stringify({ error: { code: 'TooManyRequests' } }), {
                  status: 429,
                  headers: { 'Retry-After': '0.05', 'Content-Type': 'application/json' },
                });
              }
              return Response.json({
                value: [
                  {
                    id: 'msg_1',
                    subject: 'MS Graph MIME Test',
                    receivedDateTime: '2026-06-10T01:30:00.000Z',
                    internetMessageId: '<graph-mime-1@cobalt.com>',
                    from: { emailAddress: { name: 'Colin Ryan', address: 'colin@cobalt.com' } },
                    body: { contentType: 'text', content: '这是来自 Microsoft Graph /$value 的原始 EML 正文。' },
                    hasAttachments: false,
                  },
                ],
                '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$skiptoken=page2',
              });
            }

            if (href.includes('$skiptoken=page2')) {
              return Response.json({
                value: [
                  {
                    id: 'msg_2',
                    subject: 'HTML Only Mail',
                    receivedDateTime: '2026-06-10T02:00:00.000Z',
                    internetMessageId: '<graph-html-2@cobalt.com>',
                    from: { emailAddress: { name: 'Colin Ryan', address: 'colin@cobalt.com' } },
                    body: {
                      contentType: 'html',
                      content: '<div><p>请确认本周五前签署。</p><br/><p>谢谢！</p></div>',
                    },
                    hasAttachments: false,
                  },
                ],
                '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=delta_1',
              });
            }
          }

          if (phase === 'round_2_delta') {
            assert.equal(href, 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=delta_1');
            return Response.json({
              value: [
                // Repeat msg_2 (dedupe) + new msg_3
                {
                  id: 'msg_2',
                  subject: 'HTML Only Mail',
                  receivedDateTime: '2026-06-10T02:00:00.000Z',
                  internetMessageId: '<graph-html-2@cobalt.com>',
                  from: { emailAddress: { name: 'Colin Ryan', address: 'colin@cobalt.com' } },
                  body: {
                    contentType: 'html',
                    content: '<div><p>请确认本周五前签署。</p><br/><p>谢谢！</p></div>',
                  },
                  hasAttachments: false,
                },
                {
                  id: 'msg_3',
                  subject: 'Delta New Message',
                  receivedDateTime: '2026-06-10T03:00:00.000Z',
                  internetMessageId: '<graph-delta-3@cobalt.com>',
                  from: { emailAddress: { name: 'Colin Ryan', address: 'colin@cobalt.com' } },
                  body: { contentType: 'text', content: '增量拉取到的第三封邮件。' },
                  hasAttachments: false,
                },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=delta_2',
            });
          }

          assert.fail(`Unexpected Graph fetch: ${href}`);
        },
      });

      // Round 1: proactive token refresh + 429 retry + 2-page nextLink -> deltaLink
      const r1 = await collector.syncAll();
      assert.equal(r1.length, 1);
      assert.equal(r1[0].ok, true);
      assert.equal(r1[0].pagesFetched, 2);
      assert.equal(r1[0].createdCount, 2);
      assert.equal(r1[0].coverageStatus, 'complete');
      assert.equal(r1[0].deltaLink, 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=delta_1');
      assert.equal(tokenRefreshCalls, 1);
      assert.equal(sleepWaits.length, 1);
      assert.equal(sleepWaits[0], 50); // Retry-After: 0.05s -> 50ms

      // Verify refreshed token was written back encrypted into store
      const updatedCred = store.loadConnectionCredential({ connectionId: 'conn_msgraph_1', nowMs: tNow });
      assert.equal(updatedCred.status, 'active');
      assert.equal(updatedCred.data.accessToken, 'fresh_access_tok_2');
      assert.equal(updatedCred.data.refreshToken, 'refresh_tok_2');
      assert.equal(updatedCred.expiresAt, new Date(tNow + 3600 * 1000).toISOString());

      // Verify msg_1 saved .eml blob and msg_2 converted HTML & saved raw Graph JSON blob
      const sv1 = store.db.prepare("SELECT * FROM source_version WHERE native_id = 'msgraph:Inbox:msg_1'").get();
      const ev1 = await readEvidenceFile(store.vaultDir, sv1.file_path, sv1.content_hash);
      const emlBytes = await readRawBlob(store.vaultDir, ev1.metadata.rawEml.relativePath, ev1.metadata.rawEml.contentHash);
      assert.equal(emlBytes.toString('utf8'), rawEmlMsg1);

      const sv2 = store.db.prepare("SELECT * FROM source_version WHERE native_id = 'msgraph:Inbox:msg_2'").get();
      const ev2 = await readEvidenceFile(store.vaultDir, sv2.file_path, sv2.content_hash);
      assert.equal(ev2.text, '请确认本周五前签署。\n\n谢谢！');
      const jsonBlob = await readRawBlob(store.vaultDir, ev2.metadata.rawGraphJson.relativePath, ev2.metadata.rawGraphJson.contentHash);
      assert.equal(JSON.parse(jsonBlob.toString('utf8')).id, 'msg_2');

      // Round 2: delta incremental sync deduplicates msg_2 and ingests msg_3
      phase = 'round_2_delta';
      const r2 = await collector.syncAll();
      assert.equal(r2[0].ok, true);
      assert.equal(r2[0].fetchedCount, 2);
      assert.equal(r2[0].createdCount, 1);
      assert.equal(r2[0].deduplicatedCount, 1);
      assert.equal(r2[0].deltaLink, 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=delta_2');
      assert.equal(store.getStats().counts.sourceVersions, 3);
    } finally {
      store.close();
    }
  });
});

// ── 2. MS Graph: interrupted pagination watermark guard & invalid_grant revocation ──

test('MS Graph collector: interrupted pagination does not advance deltaLink, and invalid_grant marks credential revoked & gap', async () => {
  await withTempDir(async (dir) => {
    const tNow = Date.parse('2026-06-11T10:00:00.000Z');
    const store = createStore({ dbPath: join(dir, 'graph-gap.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      store.upsertConnectionConfig({
        id: 'conn_msgraph_gap',
        channel: 'msgraph',
        displayName: 'M365 Gap Test',
        credential: {
          kind: 'msgraph_oauth',
          accessToken: 'valid_tok',
          refreshToken: 'ref_tok',
          expiresAt: '2026-06-12T00:00:00.000Z',
        },
      });

      let mode = 'init_ok';
      const collector = createMsGraphCollector({
        store,
        now: () => tNow,
        maxRetries: 1,
        baseRetryMs: 1,
        sleep: async () => {},
        fetchMime: false,
        connectionConfig: {
          id: 'conn_msgraph_gap',
          folders: ['Inbox'],
        },
        async fetchRequest(url) {
          const href = url.toString();
          if (url.pathname.endsWith('/oauth2/v2.0/token')) {
            if (mode === 'revoked_refresh') {
              return Response.json(
                { error: 'invalid_grant', error_description: 'AADSTS700082: refresh token revoked' },
                { status: 400 },
              );
            }
            return Response.json({ access_token: 'valid_tok_2', refresh_token: 'ref_tok_2', expires_in: 3600 });
          }

          if (mode === 'init_ok') {
            return Response.json({
              value: [
                {
                  id: 'g_1',
                  subject: 'Initial',
                  receivedDateTime: '2026-06-10T01:00:00.000Z',
                  internetMessageId: '<g1@cobalt.com>',
                  from: { emailAddress: { name: 'Colin', address: 'colin@cobalt.com' } },
                  body: { contentType: 'text', content: '初始邮件' },
                },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=d_init',
            });
          }

          if (mode === 'fail_page_2') {
            if (href.includes('deltatoken=d_init')) {
              return Response.json({
                value: [
                  {
                    id: 'g_2',
                    subject: 'Page 1 partial',
                    receivedDateTime: '2026-06-11T01:00:00.000Z',
                    internetMessageId: '<g2@cobalt.com>',
                    from: { emailAddress: { name: 'Colin', address: 'colin@cobalt.com' } },
                    body: { contentType: 'text', content: '第1页邮件' },
                  },
                ],
                '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$skiptoken=p2',
              });
            }
            return new Response('Service Unavailable', { status: 503 });
          }

          if (mode === 'revoked_refresh') {
            return new Response('Unauthorized', { status: 401 });
          }

          assert.fail(`Unexpected url in mode=${mode}: ${href}`);
        },
      });

      // 1. Initial sync -> deltaLink = d_init
      const r1 = await collector.syncAll();
      assert.equal(r1[0].ok, true);
      assert.equal(r1[0].deltaLink, 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=d_init');

      // 2. Page 2 fails -> deltaLink MUST NOT advance, coverageStatus = 'partial', no half-page committed
      mode = 'fail_page_2';
      const r2 = await collector.syncAll();
      assert.equal(r2[0].ok, false);
      assert.equal(r2[0].coverageStatus, 'partial');
      assert.equal(r2[0].deltaLink, 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=d_init');
      assert.equal(store.getStats().counts.sourceVersions, 1);

      const cursorAfterFail = store.getSyncCursor('conn_msgraph_gap', 'Inbox');
      assert.equal(cursorAfterFail.coverageStatus, 'partial');
      assert.equal(
        cursorAfterFail.parsedValue.deltaLink,
        'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=d_init',
      );

      // 3. 401 + refresh invalid_grant -> marks credential & connection 'revoked' and coverageStatus 'gap'
      mode = 'revoked_refresh';
      const r3 = await collector.syncAll();
      assert.equal(r3[0].ok, false);
      assert.equal(r3[0].revoked, true);
      assert.equal(r3[0].coverageStatus, 'gap');

      const connMeta = store.listConnections(tNow)[0];
      assert.equal(connMeta.status, 'revoked');
      assert.equal(connMeta.credentialStatus, 'revoked');
      assert.equal(connMeta.coverageStatus, 'gap');
    } finally {
      store.close();
    }
  });
});

// ── 3. MS Graph: R4 From!=Sender, thread headers, cross-folder move & unparsed attachment gaps ──

test('MS Graph collector: extracts thread headers, cross-folder clues, R4 From!=Sender isolation & attachment gaps', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'graph-r4.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const msgDelegated = {
        id: 'graph_inbox_1',
        subject: 'Cobalt Term Sheet Review',
        receivedDateTime: '2026-06-12T08:00:00.000Z',
        internetMessageId: '<Cobalt-Thread-99@cobalt.com>',
        internetMessageHeaders: [
          { name: 'In-Reply-To', value: '<cobalt-root@cobalt.com>' },
          { name: 'References', value: '<cobalt-root@cobalt.com> <cobalt-0527@cobalt.com>' },
        ],
        from: { emailAddress: { name: 'Colin Ryan', address: 'colin@cobalt.com' } },
        sender: { emailAddress: { name: 'Assistant Li', address: 'assistant@cobalt.com' } },
        toRecipients: [{ emailAddress: { name: 'Andy', address: 'andy@briefdesk.local' } }],
        body: { contentType: 'text', content: '由助理代发：请审核附上的条款清单与说明。' },
        hasAttachments: true,
        attachments: [
          {
            id: 'att_txt',
            name: 'readme.txt',
            contentType: 'text/plain',
            size: 32,
            contentBytes: Buffer.from('文本附件补充说明：周四前确认。', 'utf8').toString('base64'),
          },
          {
            id: 'att_pdf',
            name: 'Cobalt_TermSheet_v2.pdf',
            contentType: 'application/pdf',
            size: 204800,
          },
        ],
      };

      const msgMoved = {
        ...msgDelegated,
        id: 'graph_archive_88',
        attachments: [],
        hasAttachments: false,
      };

      const collector = createMsGraphCollector({
        store,
        fetchMime: false,
        connectionConfig: {
          id: 'conn_msgraph_r4',
          folders: ['Inbox', 'Archive'],
          auth: { accessToken: 'tok_r4', expiresAt: '2027-01-01T00:00:00.000Z' },
        },
        async fetchRequest(url) {
          if (url.pathname.includes('/mailFolders/Inbox/messages/delta')) {
            return Response.json({
              value: [msgDelegated],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/delta?$deltatoken=in_1',
            });
          }
          if (url.pathname.includes('/mailFolders/Archive/messages/delta')) {
            return Response.json({
              value: [msgMoved],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/Archive/messages/delta?$deltatoken=ar_1',
            });
          }
          assert.fail(`Unexpected URL: ${url}`);
        },
      });

      const results = await collector.syncAll();
      assert.equal(results.length, 2);
      assert.equal(results[0].ok, true);
      assert.equal(results[1].ok, true);
      assert.equal(results[1].crossFolderMatches, 1);

      // Verify R4: From & Sender created distinct identities/people with permanent 'cannot' constraint
      const fromIdent = store.db.prepare("SELECT * FROM identity WHERE native_id = 'colin@cobalt.com'").get();
      const senderIdent = store.db.prepare("SELECT * FROM identity WHERE native_id = 'assistant@cobalt.com'").get();
      assert.ok(fromIdent && senderIdent);
      const fromLink = store.db.prepare("SELECT person_id FROM identity_link WHERE identity_id = ?").get(fromIdent.id);
      const senderLink = store.db.prepare("SELECT person_id FROM identity_link WHERE identity_id = ?").get(senderIdent.id);
      assert.notEqual(fromLink.person_id, senderLink.person_id);
      const mergeAttempt = store.mergePeople({
        targetPersonId: fromLink.person_id,
        sourcePersonId: senderLink.person_id,
      });
      assert.equal(mergeAttempt.ok, false);
      assert.equal(mergeAttempt.error, 'identity_conflict');

      // Verify thread clues & cross-folder move linkage
      const clues = store.findEmailCluesByMessageId('conn_msgraph_r4', 'cobalt-thread-99@cobalt.com');
      assert.equal(clues.length, 2);
      assert.deepEqual(clues.map((c) => c.folder), ['Inbox', 'Archive']);
      assert.equal(clues[0].in_reply_to, 'cobalt-root@cobalt.com');
      assert.deepEqual(clues[0].references, ['<cobalt-root@cobalt.com>', '<cobalt-0527@cobalt.com>']);

      // Verify simple text attachment parsed & binary PDF attachment explicitly marked unparsed
      const svInbox = store.db.prepare("SELECT * FROM source_version WHERE native_id = 'msgraph:Inbox:graph_inbox_1'").get();
      const evInbox = await readEvidenceFile(store.vaultDir, svInbox.file_path, svInbox.content_hash);
      assert.match(evInbox.text, /文本附件补充说明：周四前确认/);
      assert.equal(evInbox.metadata.hasUnparsedAttachments, true);
      assert.deepEqual(
        evInbox.metadata.attachments.map((a) => ({ filename: a.filename, parsed: a.parsed, status: a.status })),
        [
          { filename: 'readme.txt', parsed: true, status: 'parsed' },
          { filename: 'Cobalt_TermSheet_v2.pdf', parsed: false, status: 'unparsed' },
        ],
      );
      assert.ok(evInbox.metadata.coverageGaps.some((g) => g.includes('Cobalt_TermSheet_v2.pdf')));
    } finally {
      store.close();
    }
  });
});

// ── 4. WeCom: seq pagination, disconnect re-pull dedupe, recall invalidation ──

test('WeCom collector: seq incremental pagination, scope filtering, disconnect re-pull dedupe & recall invalidation', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'wecom-seq.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      let phase = 'round_1';
      const collector = createWecomCollector({
        store,
        batchSize: 2,
        baseRetryMs: 1,
        maxRetryMs: 5,
        sleep: async () => {},
        now: () => Date.parse('2026-06-12T12:00:00.000Z'),
        connectionConfig: {
          id: 'conn_wecom_main',
          tenantKey: 'ww_corp_01',
          displayName: '企微会话存档',
          approvedRooms: [{ roomId: 'wr_cobalt', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
          approvedMembers: ['emp_alice', 'wm_colin'],
        },
        async fetchSeqMessages({ seq }) {
          if (phase === 'round_1') {
            if (seq === 0) {
              return {
                hasMore: true,
                chatdata: [
                  {
                    seq: 1,
                    msgid: 'wc_msg_1',
                    action: 'send',
                    from: 'wm_colin',
                    tolist: ['emp_alice'],
                    roomid: 'wr_cobalt',
                    msgtime: 1781236800000,
                    msgtype: 'text',
                    text: { content: '企微消息 1：请发最新报价单' },
                  },
                  {
                    seq: 2,
                    msgid: 'wc_msg_unapproved_room',
                    action: 'send',
                    from: 'emp_bob',
                    tolist: ['emp_carol'],
                    roomid: 'wr_other',
                    msgtime: 1781236810000,
                    msgtype: 'text',
                    text: { content: '未批准群聊消息应被过滤' },
                  },
                ],
              };
            }
            if (seq === 2) {
              return {
                hasMore: false,
                chatdata: [
                  {
                    seq: 3,
                    msgid: 'wc_msg_3',
                    action: 'send',
                    from: 'emp_alice',
                    tolist: ['wm_colin'],
                    roomid: 'wr_cobalt',
                    msgtime: 1781236820000,
                    msgtype: 'text',
                    text: { content: '企微消息 3：今天下午发送' },
                  },
                ],
              };
            }
          }

          if (phase === 'round_2_fail_page2') {
            if (seq === 3) {
              return {
                hasMore: true,
                chatdata: [
                  {
                    seq: 4,
                    msgid: 'wc_msg_4',
                    action: 'send',
                    from: 'wm_colin',
                    tolist: ['emp_alice'],
                    roomid: 'wr_cobalt',
                    msgtime: 1781236830000,
                    msgtype: 'text',
                    text: { content: '企微消息 4：周四前必须确认' },
                  },
                ],
              };
            }
            const netErr = new Error('ECONNRESET sidecar disconnect');
            throw netErr;
          }

          if (phase === 'round_3_recover_overlap') {
            assert.equal(seq, 3); // Watermark MUST still be 3 after disconnect!
            return {
              hasMore: false,
              chatdata: [
                // Overlapping wc_msg_3 re-returned -> must deduplicate cleanly
                {
                  seq: 3,
                  msgid: 'wc_msg_3',
                  action: 'send',
                  from: 'emp_alice',
                  tolist: ['wm_colin'],
                  roomid: 'wr_cobalt',
                  msgtime: 1781236820000,
                  msgtype: 'text',
                  text: { content: '企微消息 3：今天下午发送' },
                },
                {
                  seq: 4,
                  msgid: 'wc_msg_4',
                  action: 'send',
                  from: 'wm_colin',
                  tolist: ['emp_alice'],
                  roomid: 'wr_cobalt',
                  msgtime: 1781236830000,
                  msgtype: 'text',
                  text: { content: '企微消息 4：周四前必须确认' },
                },
                {
                  seq: 5,
                  msgid: 'wc_msg_5',
                  action: 'send',
                  from: 'wm_colin',
                  tolist: ['emp_alice'],
                  roomid: 'wr_cobalt',
                  msgtime: 1781236840000,
                  msgtype: 'text',
                  text: { content: '企微消息 5：附会议纪要' },
                },
              ],
            };
          }

          if (phase === 'round_4_recall') {
            assert.equal(seq, 5);
            return {
              hasMore: false,
              chatdata: [
                {
                  seq: 6,
                  msgid: 'wc_recall_evt_6',
                  action: 'recall',
                  from: 'wm_colin',
                  tolist: ['emp_alice'],
                  roomid: 'wr_cobalt',
                  msgtime: 1781236900000,
                  msgtype: 'revoke',
                  revoke: { pre_msgid: 'wc_msg_4' },
                },
              ],
            };
          }

          assert.fail(`Unexpected fetchSeqMessages phase=${phase} seq=${seq}`);
        },
        async getExternalContact(id) {
          if (id === 'wm_colin') {
            return {
              external_contact: { external_userid: 'wm_colin', name: 'Colin', type: 1 },
              follow_user: [{ userid: 'emp_alice', remark_mobiles: ['13800138000'] }],
            };
          }
          return null;
        },
        async getInternalUser(id) {
          if (id === 'emp_alice') {
            return { userid: 'emp_alice', name: 'Alice', email: 'alice@briefdesk.local' };
          }
          return null;
        },
      });

      // 1. Multi-page sync (seq 0 -> 3), filters out unapproved room
      const r1 = await collector.syncAll();
      assert.equal(r1.ok, true);
      assert.equal(r1.seq, 3);
      assert.equal(r1.pagesFetched, 2);
      assert.equal(r1.filteredOutCount, 1);
      assert.equal(r1.createdCount, 2);
      const cursor1 = store.getSyncCursor('conn_wecom_main', 'wecom_seq');
      assert.equal(cursor1.coverageStatus, 'complete');
      assert.equal(cursor1.parsedValue.seq, 3);

      // 2. Page 2 network failure keeps seq at 3 and marks coverageStatus = 'partial'
      phase = 'round_2_fail_page2';
      const r2 = await collector.syncAll();
      assert.equal(r2.ok, false);
      assert.equal(r2.seq, 3);
      assert.equal(r2.coverageStatus, 'partial');
      assert.equal(store.getSyncCursor('conn_wecom_main', 'wecom_seq').parsedValue.seq, 3);

      // 3. Reconnect re-pulls from seq=3 with overlap -> deduplicates wc_msg_3, ingests 4 & 5, advances seq to 5
      phase = 'round_3_recover_overlap';
      const r3 = await collector.syncAll();
      assert.equal(r3.ok, true);
      assert.equal(r3.seq, 5);
      assert.equal(r3.createdCount, 2);
      assert.equal(r3.deduplicatedCount, 1);
      assert.equal(store.getStats().counts.sourceVersions, 4);

      const aliceIdent = store.db.prepare("SELECT * FROM identity WHERE channel = 'wecom' AND native_id = 'emp_alice'").get();
      assert.equal(aliceIdent.message_count, 1); // NOT double-counted on overlap!

      // 4. Create a published work item citing wc_msg_4, then receive recall event -> marks work item stale
      const sv4 = store.db.prepare("SELECT id, sender_identity_id FROM source_version WHERE native_id = 'wecom:wc_msg_4'").get();
      const colinLink = store.db.prepare("SELECT person_id FROM identity_link WHERE identity_id = ?").get(sv4.sender_identity_id);
      const wi = store.upsertWorkItem({
        publishKey: 'wi:wecom-recall-test',
        personId: colinLink.person_id,
        status: 'published',
        title: 'WeCom Recall Check',
        summary: 'Summary',
        candidate: { title: 'WeCom Recall Check', citations: [{ sourceId: sv4.id, version: 1, quote: '周四前必须确认' }] },
        citations: [{ sourceVersionId: sv4.id, quote: '周四前必须确认' }],
      });

      phase = 'round_4_recall';
      const r4 = await collector.syncAll();
      assert.equal(r4.ok, true);
      assert.equal(r4.seq, 6);
      assert.equal(r4.retractedCount, 1);
      assert.equal(r4.invalidatedWorkItems, 1);

      const wiAfter = await store.getWorkItemWithEvidence(wi.id);
      assert.equal(wiAfter.status, 'stale');
      assert.equal(wiAfter.evidence[0].retracted, true);
    } finally {
      store.close();
    }
  });
});

// ── 5. WeCom: external contact attrs, R2 email auto-merge (both orders) & file attachment gaps ──

test('WeCom collector: writes external contact remark_mobiles/corp attrs, auto-links internal R2 email & flags file gaps', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'wecom-id.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      // Pre-seed email for Alice (email arrives BEFORE WeCom)
      const seedAlice = await store.ingestSources({
        connection: { id: 'conn_email_seed', channel: 'email' },
        sources: [{
          nativeId: 'seed-alice-1',
          channel: 'email',
          occurredAt: '2026-06-12T08:00:00.000Z',
          sender: { channel: 'email', nativeId: 'alice@briefdesk.local', displayName: 'Alice Wang' },
          text: 'Internal email from Alice',
        }],
      });
      const aliceEmailPersonId = seedAlice.sources[0].personId;

      const wecomClient = createWecomClient({
        corpId: 'ww_cobalt_demo',
        corpSecret: 'corp_sec_demo',
        sidecarUrl: 'http://127.0.0.1:9999',
        async fetchRequest(url) {
          if (url.pathname === '/cgi-bin/gettoken') {
            return Response.json({ errcode: 0, access_token: 'wc_tok_1', expires_in: 7200 });
          }
          if (url.pathname === '/getchatdata') {
            return Response.json({
              errcode: 0,
              hasMore: false,
              chatdata: [
                {
                  seq: 10,
                  msgid: 'wc_ext_1',
                  action: 'send',
                  from: 'wm_colin_ext',
                  tolist: ['emp_alice'],
                  roomid: 'wr_deal',
                  msgtime: 1781237000, // 10-digit seconds timestamp
                  msgtype: 'file',
                  file: {
                    filename: 'Cobalt_Valuation_Model.xlsx',
                    fileext: 'xlsx',
                    filesize: 524288,
                    md5sum: 'abc123md5',
                    sdkfileid: 'sdk_file_001',
                  },
                },
                {
                  seq: 11,
                  msgid: 'wc_int_alice',
                  action: 'send',
                  from: 'emp_alice',
                  tolist: ['wm_colin_ext'],
                  roomid: 'wr_deal',
                  msgtime: 1781237100000,
                  msgtype: 'text',
                  text: { content: '已收到模型，正在复核。' },
                },
                {
                  seq: 12,
                  msgid: 'wc_int_bob',
                  action: 'send',
                  from: 'emp_bob',
                  tolist: ['wm_colin_ext'],
                  roomid: 'wr_deal',
                  msgtime: 1781237200000,
                  msgtype: 'text',
                  text: { content: '法务条款也已就绪。' },
                },
              ],
            });
          }
          if (url.pathname === '/cgi-bin/externalcontact/get') {
            return Response.json({
              errcode: 0,
              external_contact: {
                external_userid: 'wm_colin_ext',
                name: 'Colin Ryan',
                type: 1,
                corp_name: 'Cobalt Capital',
              },
              follow_user: [
                {
                  userid: 'emp_alice',
                  remark: 'Colin 客户负责人',
                  remark_corp_name: 'Cobalt 资本',
                  remark_mobiles: ['138-0013-8000', '+8613900139000'],
                },
              ],
            });
          }
          if (url.pathname === '/cgi-bin/user/get') {
            const uid = url.searchParams.get('userid');
            if (uid === 'emp_alice') {
              return Response.json({
                errcode: 0,
                userid: 'emp_alice',
                name: 'Alice Wang',
                biz_mail: 'alice@briefdesk.local',
                position: 'VP',
              });
            }
            if (uid === 'emp_bob') {
              return Response.json({
                errcode: 0,
                userid: 'emp_bob',
                name: 'Bob Chen',
                email: 'bob@briefdesk.local',
              });
            }
          }
          assert.fail(`Unexpected WeCom fetch: ${url}`);
        },
      });

      const collector = createWecomCollector({
        store,
        client: wecomClient,
        connectionConfig: {
          id: 'conn_wecom_http',
          tenantKey: 'ww_cobalt_demo',
          approvedRooms: ['wr_deal'],
        },
      });

      const res = await collector.syncAll();
      assert.equal(res.ok, true);
      assert.equal(res.seq, 12);
      assert.equal(res.createdCount, 3);

      // Verify external contact attributes (channel='wecom', external_userid, wecom_type, corp_name, remark_corp_name, remark_mobiles)
      const colinSrc = res.sources.find((s) => s.nativeId === 'wecom:wc_ext_1');
      const colinPerson = store.getPerson(colinSrc.personId);
      assert.equal(colinPerson.identities[0].channel, 'wecom');
      assert.equal(colinPerson.identities[0].native_id, 'wm_colin_ext');

      const attrs = colinPerson.attrs;
      assert.ok(attrs.some((a) => a.type === 'external_userid' && a.raw_value === 'wm_colin_ext'));
      assert.ok(attrs.some((a) => a.type === 'wecom_type' && a.raw_value === '1'));
      assert.ok(attrs.some((a) => a.type === 'corp_name' && a.raw_value === 'Cobalt Capital'));
      assert.ok(attrs.some((a) => a.type === 'remark_corp_name' && a.raw_value === 'Cobalt 资本'));
      assert.ok(
        attrs.some(
          (a) =>
            a.type === 'phone' &&
            a.source === 'wecom_remark' &&
            a.authority === 'observed' &&
            a.norm_value === '13800138000',
        ),
      );
      assert.ok(
        attrs.some(
          (a) =>
            a.type === 'phone' &&
            a.source === 'wecom_remark' &&
            a.authority === 'observed' &&
            a.norm_value === '+8613900139000',
        ),
      );

      // Verify file attachment gap on wc_ext_1
      const svFile = store.db.prepare("SELECT * FROM source_version WHERE native_id = 'wecom:wc_ext_1'").get();
      const evFile = await readEvidenceFile(store.vaultDir, svFile.file_path, svFile.content_hash);
      assert.equal(evFile.metadata.hasUnparsedAttachments, true);
      assert.equal(evFile.metadata.attachments[0].filename, 'Cobalt_Valuation_Model.xlsx');
      assert.equal(evFile.metadata.attachments[0].parsed, false);
      assert.equal(evFile.metadata.attachments[0].status, 'unparsed');
      assert.ok(evFile.metadata.coverageGaps.some((g) => g.includes('Cobalt_Valuation_Model.xlsx')));

      // Verify Alice R2 auto-merged WeCom internal member with pre-existing email identity
      const aliceSrc = res.sources.find((s) => s.nativeId === 'wecom:wc_int_alice');
      assert.equal(aliceSrc.personId, aliceEmailPersonId);
      const alicePerson = store.getPerson(aliceEmailPersonId);
      assert.equal(alicePerson.identities.length, 2);
      assert.ok(
        alicePerson.attrs.some(
          (a) => a.type === 'email' && a.norm_value === 'alice@briefdesk.local' && a.authority === 'authoritative',
        ),
      );

      // Verify symmetric R2: Bob email arrives AFTER WeCom internal member -> still auto-merges!
      const bobSrc = res.sources.find((s) => s.nativeId === 'wecom:wc_int_bob');
      const bobLateEmail = await store.ingestSources({
        connection: { id: 'conn_email_seed', channel: 'email' },
        sources: [{
          nativeId: 'late-bob-1',
          channel: 'email',
          occurredAt: '2026-06-12T10:00:00.000Z',
          sender: { channel: 'email', nativeId: 'bob@briefdesk.local', displayName: 'Bob Chen' },
          text: 'Email from Bob after WeCom',
        }],
      });
      assert.equal(bobLateEmail.sources[0].personId, bobSrc.personId);
    } finally {
      store.close();
    }
  });
});

// ── 6. Runner & API: mixed 4-channel sync, failure isolation, model outage decoupling, & HTTP endpoints ──

test('Collector runner & HTTP API: 4-channel orchestration isolates failures, decouples from model outage, and exposes /sync endpoints', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'runner.sqlite');
    const vaultDir = join(dir, 'vault');

    // 1. Without collectorRunner configured -> /sync endpoints return 503 collector_runner_not_configured
    const appNoRunner = buildApp({ dbPath: join(dir, 'no-runner.sqlite'), vaultDir: join(dir, 'v-no') });
    try {
      const rConn = await appNoRunner.inject({ method: 'POST', url: '/api/v1/connections/c1/sync', payload: {} });
      assert.equal(rConn.statusCode, 503);
      assert.equal(rConn.json().error, 'collector_runner_not_configured');

      const rAll = await appNoRunner.inject({ method: 'POST', url: '/api/v1/sync', payload: {} });
      assert.equal(rAll.statusCode, 503);
      assert.equal(rAll.json().error, 'collector_runner_not_configured');
    } finally {
      await appNoRunner.close();
    }

    // 2. Full 4-channel runner with unreachable model endpoint + 1 revoked channel + 3 healthy channels
    const imapEml = [
      'From: "Colin Ryan" <colin@cobalt.com>',
      'Subject: IMAP Runner Sync',
      'Date: Mon, 01 Jun 2026 09:00:00 +0800',
      'Message-ID: <runner-imap-1@cobalt.com>',
      '',
      'Runner 统一调度拉取的 IMAP 邮件。',
    ].join('\r\n');
    const imapServer = await startMinimalImapServer(imapEml);

    const failingProvider = {
      name: 'anthropic',
      model: 'deepseek-flash',
      endpoint: 'https://api.deepseek.com/anthropic/v1/messages',
      async generate() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:19999');
      },
    };

    const app = buildApp({
      dbPath,
      vaultDir,
      provider: failingProvider,
      collectorRunner: ({ store }) =>
        createCollectorRunner({
          store,
          connections: [
            {
              id: 'conn_feishu_runner',
              channel: 'feishu',
              displayName: '飞书 Cobalt 群',
              chats: { oc_cobalt: { connectionId: 'conn_feishu_runner', sinceMs: Date.parse('2026-06-01T00:00:00Z') } },
              client: feishuClient({
                appId: 'cli_runner',
                appSecret: 'sec_runner',
                async fetchRequest(url) {
                  if (url.pathname.endsWith('/internal')) {
                    return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 });
                  }
                  return Response.json({
                    code: 0,
                    data: {
                      has_more: false,
                      items: [
                        {
                          chat_id: 'oc_cobalt',
                          message_id: 'om_runner_1',
                          msg_type: 'text',
                          create_time: String(Date.parse('2026-06-01T02:00:00Z')),
                          sender: { id: 'ou_colin', id_type: 'open_id', sender_type: 'user', sender_name: 'Colin' },
                          body: { content: JSON.stringify({ text: '飞书群同步消息' }) },
                        },
                      ],
                    },
                  });
                },
              }),
            },
            {
              id: 'conn_imap_runner',
              channel: 'email',
              displayName: 'IMAP 邮箱',
              folders: ['INBOX'],
              imap: {
                host: '127.0.0.1',
                port: imapServer.port,
                secure: false,
                doSTARTTLS: false,
                auth: { user: 'andy@briefdesk.local', pass: 'secret_imap_pass' },
              },
            },
            {
              id: 'conn_msgraph_revoked',
              channel: 'msgraph',
              displayName: 'MS Graph (已撤权)',
              folders: ['Inbox'],
              async fetchRequest() {
                return Response.json({ error: { code: 'ErrorAccessDenied', message: 'Access revoked' } }, { status: 403 });
              },
            },
            {
              id: 'conn_feishu_network_fail',
              channel: 'feishu',
              displayName: '飞书异常连接',
              chats: { oc_broken: { connectionId: 'conn_feishu_network_fail', sinceMs: Date.parse('2026-06-01T00:00:00Z') } },
              client: feishuClient({
                appId: 'cli_err',
                appSecret: 'sec_err',
                maxRetries: 0,
                sleep: async () => {},
                async fetchRequest() {
                  throw new Error('ENETUNREACH network failure');
                },
              }),
            },
            {
              id: 'conn_wecom_runner',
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
                      msgid: 'wc_runner_1',
                      action: 'send',
                      from: 'wm_colin',
                      tolist: ['emp_alice'],
                      roomid: 'wr_cobalt',
                      msgtime: Date.parse('2026-06-01T03:00:00Z'),
                      msgtype: 'text',
                      text: { content: '企微 Runner 同步消息' },
                    },
                  ],
                };
              },
            },
          ],
        }),
    });

    try {
      // Register msgraph credential in store so we also verify revocation updates stored credential & redaction
      await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_msgraph_revoked',
          channel: 'msgraph',
          displayName: 'MS Graph (已撤权)',
          folders: ['Inbox'],
          credential: {
            kind: 'msgraph_oauth',
            accessToken: 'revoked_tok_secret',
            refreshToken: 'revoked_ref_secret',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
      });

      // Confirm model endpoint is unreachable
      const preflight = await app.inject({ method: 'POST', url: '/api/v1/preflight/model', payload: {} });
      assert.equal(preflight.json().ok, false);
      assert.match(preflight.json().error, /ECONNREFUSED/);

      // Trigger single connection sync via POST /api/v1/connections/:id/sync (WeCom)
      const wecomSync = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_wecom_runner/sync',
        payload: {},
      });
      assert.equal(wecomSync.statusCode, 200);
      assert.equal(wecomSync.json().ok, true);
      assert.equal(wecomSync.json().createdCount, 1);
      assert.equal(wecomSync.json().connection.coverageStatus, 'complete');

      // Unknown connection sync -> 404
      const missingSync = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_does_not_exist/sync',
        payload: {},
      });
      assert.equal(missingSync.statusCode, 404);
      assert.equal(missingSync.json().error, 'connection_not_found');

      // Trigger unified sync across all 5 sources while model is down, msgraph is revoked (403) & one feishu connection fails
      const allSync = await app.inject({ method: 'POST', url: '/api/v1/sync', payload: {} });
      assert.equal(allSync.statusCode, 200);
      const syncBody = allSync.json();
      assert.equal(syncBody.total, 5);
      assert.equal(syncBody.succeeded, 3);
      assert.equal(syncBody.failed, 2);
      assert.equal(syncBody.revokedCount, 1);
      assert.equal(syncBody.ok, false);
      assert.equal(JSON.stringify(syncBody).includes('revoked_tok_secret'), false);
      assert.equal(JSON.stringify(syncBody).includes('secret_imap_pass'), false);

      // Inspect GET /api/v1/connections -> 3 complete, 1 revoked + gap, 1 error + gap; 3 ingested sources + pending jobs queued
      const listResp = await app.inject({ method: 'GET', url: '/api/v1/connections' });
      assert.equal(listResp.statusCode, 200);
      const byId = new Map(listResp.json().connections.map((c) => [c.id, c]));
      assert.equal(byId.get('conn_feishu_runner').status, 'active');
      assert.equal(byId.get('conn_feishu_runner').coverageStatus, 'complete');
      assert.equal(byId.get('conn_feishu_runner').sourceCount, 1);

      assert.equal(byId.get('conn_imap_runner').status, 'active');
      assert.equal(byId.get('conn_imap_runner').coverageStatus, 'complete');
      assert.equal(byId.get('conn_imap_runner').sourceCount, 1);

      assert.equal(byId.get('conn_wecom_runner').status, 'active');
      assert.equal(byId.get('conn_wecom_runner').coverageStatus, 'complete');
      assert.equal(byId.get('conn_wecom_runner').sourceCount, 1);

      assert.equal(byId.get('conn_msgraph_revoked').status, 'revoked');
      assert.equal(byId.get('conn_msgraph_revoked').credentialStatus, 'revoked');
      assert.equal(byId.get('conn_msgraph_revoked').coverageStatus, 'gap');

      assert.equal(byId.get('conn_feishu_network_fail').status, 'error');
      assert.equal(byId.get('conn_feishu_network_fail').coverageStatus, 'gap');

      assert.equal(app.store.getStats().counts.sourceVersions, 3);
      assert.equal(app.store.getStats().counts.jobsPending, 3);
    } finally {
      await app.close();
      await imapServer.close();
    }
  });
});
