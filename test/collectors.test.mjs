import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFeishuCollector } from '../src/collectors/feishu-collector.mjs';
import { createImapCollector, parseRawEmail } from '../src/collectors/imap-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile, readRawBlob } from '../src/db/vault.mjs';
import { feishuClient } from '../src/feishu.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m3-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeFeishuHistoryMsg(id, text, createTimeMs, overrides = {}) {
  return {
    chat_id: 'oc_cobalt',
    message_id: id,
    msg_type: 'text',
    create_time: String(createTimeMs),
    update_time: String(createTimeMs),
    deleted: false,
    updated: false,
    sender: {
      id: 'ou_colin',
      id_type: 'open_id',
      sender_type: 'user',
      tenant_key: 'tenant_demo',
      sender_name: 'Colin Ryan',
    },
    body: { content: JSON.stringify({ text }) },
    ...overrides,
  };
}

function makeFeishuRealtimeEvent(id, text, createTimeMs, overrides = {}) {
  return {
    event_type: 'im.message.receive_v1',
    tenant_key: 'tenant_demo',
    sender: {
      sender_id: {
        open_id: 'ou_colin',
        union_id: 'on_colin_union',
        user_id: 'uid_colin',
      },
      sender_type: 'user',
      tenant_key: 'tenant_demo',
    },
    message: {
      message_id: id,
      chat_id: 'oc_cobalt',
      chat_type: 'group',
      message_type: 'text',
      create_time: String(createTimeMs),
      content: JSON.stringify({ text }),
    },
    ...overrides,
  };
}

/**
 * Lightweight RFC 3501 mock IMAP server over localhost TCP so real ImapFlow runs end-to-end offline.
 */
async function startMockImapServer(initialMailboxes) {
  const mailboxes = new Map();
  for (const [name, box] of Object.entries(initialMailboxes)) {
    mailboxes.set(name, {
      uidValidity: box.uidValidity,
      uidNext: box.uidNext ?? (Math.max(0, ...box.messages.map((m) => m.uid)) + 1),
      messages: box.messages.map((m) => ({ ...m, flags: new Set(m.flags || []) })),
    });
  }

  const commandsLog = [];
  let forceAuthFailure = false;

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function formatImapInternalDate(iso) {
    const d = new Date(iso);
    const day = String(d.getUTCDate()).padStart(2, '0');
    const mon = MONTHS[d.getUTCMonth()];
    const year = d.getUTCFullYear();
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return `${day}-${mon}-${year} ${hh}:${mm}:${ss} +0000`;
  }

  function parseImapDate(token) {
    const clean = token.replace(/^"|"$/g, '');
    const m = clean.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (!m) return 0;
    const monIdx = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
    return Date.UTC(Number(m[3]), monIdx, Number(m[1]));
  }

  function expandUidSet(setStr, messages) {
    const maxUid = messages.reduce((max, m) => Math.max(max, m.uid), 0);
    const result = new Set();
    for (const part of setStr.split(',')) {
      if (part.includes(':')) {
        const [aRaw, bRaw] = part.split(':');
        const a = aRaw === '*' ? maxUid : Number(aRaw);
        const b = bRaw === '*' ? maxUid : Number(bRaw);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (const m of messages) {
          if (m.uid >= lo && m.uid <= hi) result.add(m.uid);
        }
      } else {
        const uid = part === '*' ? maxUid : Number(part);
        if (messages.some((m) => m.uid === uid)) result.add(uid);
      }
    }
    return [...result].sort((a, b) => a - b);
  }

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let buffer = '';
    let selectedBox = null;

    socket.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] BriefDesk Mock IMAP ready\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!line.trim()) continue;

        const firstSpace = line.indexOf(' ');
        const tag = line.slice(0, firstSpace);
        const rest = line.slice(firstSpace + 1).trim();
        const secondSpace = rest.indexOf(' ');
        const cmd = (secondSpace === -1 ? rest : rest.slice(0, secondSpace)).toUpperCase();
        const args = secondSpace === -1 ? '' : rest.slice(secondSpace + 1).trim();

        commandsLog.push({ tag, cmd, args });

        if (cmd === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1 UIDPLUS\r\n');
          socket.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (cmd === 'LOGIN') {
          if (forceAuthFailure) {
            socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          } else {
            socket.write(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] Logged in\r\n`);
          }
        } else if (cmd === 'LIST' || cmd === 'LSUB') {
          const m = args.match(/^"([^"]*)"\s+"([^"]*)"$/);
          const pattern = m ? m[2] : args.replace(/^"|"$/g, '');
          if (pattern === '') {
            socket.write(`* ${cmd} (\\Noselect) "/" ""\r\n`);
          } else if (pattern === '*' || pattern === '%') {
            for (const name of mailboxes.keys()) {
              socket.write(`* ${cmd} () "/" "${name}"\r\n`);
            }
          } else if (mailboxes.has(pattern)) {
            socket.write(`* ${cmd} () "/" "${pattern}"\r\n`);
          }
          socket.write(`${tag} OK ${cmd} completed\r\n`);
        } else if (cmd === 'EXAMINE' || cmd === 'SELECT') {
          const boxName = args.replace(/^"|"$/g, '');
          const box = mailboxes.get(boxName);
          if (!box) {
            socket.write(`${tag} NO Mailbox does not exist\r\n`);
            continue;
          }
          selectedBox = { name: boxName, readOnly: cmd === 'EXAMINE' };
          socket.write('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n');
          socket.write(`* ${box.messages.length} EXISTS\r\n`);
          socket.write('* 0 RECENT\r\n');
          socket.write(`* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid\r\n`);
          socket.write(`* OK [UIDNEXT ${box.uidNext}] Predicted next UID\r\n`);
          socket.write(`${tag} OK [${cmd === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] ${cmd} completed\r\n`);
        } else if (cmd === 'UID') {
          const box = selectedBox ? mailboxes.get(selectedBox.name) : null;
          if (!box) {
            socket.write(`${tag} NO No mailbox selected\r\n`);
            continue;
          }
          const sp = args.indexOf(' ');
          const subCmd = (sp === -1 ? args : args.slice(0, sp)).toUpperCase();
          const subArgs = sp === -1 ? '' : args.slice(sp + 1).trim();

          if (subCmd === 'SEARCH') {
            let matching = [...box.messages];
            const uidMatch = subArgs.match(/\bUID\s+([^\s]+)/i);
            const sinceMatch = subArgs.match(/\bSINCE\s+([^\s]+)/i);
            if (uidMatch) {
              const allowed = new Set(expandUidSet(uidMatch[1], box.messages));
              matching = matching.filter((m) => allowed.has(m.uid));
            }
            if (sinceMatch) {
              const sinceMs = parseImapDate(sinceMatch[1]);
              matching = matching.filter((m) => Date.parse(m.internalDate) >= sinceMs);
            }
            const uids = matching.map((m) => m.uid).sort((a, b) => a - b);
            socket.write(`* SEARCH${uids.length ? ` ${uids.join(' ')}` : ''}\r\n`);
            socket.write(`${tag} OK UID SEARCH completed\r\n`);
          } else if (subCmd === 'FETCH') {
            const sp2 = subArgs.indexOf(' ');
            const uidRange = subArgs.slice(0, sp2);
            const targetUids = new Set(expandUidSet(uidRange, box.messages));

            box.messages.forEach((msg, i) => {
              if (!targetUids.has(msg.uid)) return;
              const rawBuf = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(msg.raw, 'utf8');
              const flagsStr = [...msg.flags].join(' ');
              const internalDateStr = formatImapInternalDate(msg.internalDate);
              socket.write(
                `* ${i + 1} FETCH (UID ${msg.uid} FLAGS (${flagsStr}) INTERNALDATE "${internalDateStr}" RFC822.SIZE ${rawBuf.length} BODY[] {${rawBuf.length}}\r\n`,
              );
              socket.write(rawBuf);
              socket.write(')\r\n');
            });
            socket.write(`${tag} OK UID FETCH completed\r\n`);
          } else if (subCmd === 'STORE') {
            socket.write(`${tag} NO Read-only mailbox\r\n`);
          } else {
            socket.write(`${tag} BAD Unsupported UID command\r\n`);
          }
        } else if (cmd === 'STORE') {
          socket.write(`${tag} NO Read-only mailbox\r\n`);
        } else if (cmd === 'NOOP') {
          socket.write(`${tag} OK NOOP completed\r\n`);
        } else if (cmd === 'LOGOUT') {
          socket.write('* BYE Mock IMAP logging out\r\n');
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} BAD Unknown command ${cmd}\r\n`);
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();

  return {
    port: address.port,
    commandsLog,
    mailboxes,
    setForceAuthFailure(val) {
      forceAuthFailure = Boolean(val);
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ── Feishu Collector Tests ────────────────────────────────────────────────────

test('Feishu collector: >100 message multi-page backfill, overlap deduplication, 429/5xx retry & token refresh', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'feishu.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const chatId = 'oc_cobalt';
      const t0 = Date.parse('2026-12-01T00:00:00+08:00');
      const t1 = Date.parse('2026-12-01T02:00:00+08:00');
      const t2 = Date.parse('2026-12-01T03:00:00+08:00');

      // Generate 125 messages across 3 pages (50 + 50 + 25) to prove the 100-message hard cap is gone
      const all125 = Array.from({ length: 125 }, (_, i) =>
        makeFeishuHistoryMsg(`om_hist_${i + 1}`, `普通群消息 #${i + 1}：推进 Cobalt 方案`, t0 + (i + 1) * 30_000),
      );

      let tokenCalls = 0;
      let currentToken = 'tok_initial_expired';
      let page1Attempts = 0;
      let page2Attempts = 0;
      let phase = 'backfill_125';

      const client = feishuClient({
        appId: 'app_test',
        appSecret: 'secret_test',
        baseRetryMs: 1,
        maxRetryMs: 10,
        sleep: async () => {},
        async fetchRequest(url, opts) {
          if (url.pathname.endsWith('/internal')) {
            tokenCalls += 1;
            currentToken = tokenCalls === 1 ? 'tok_initial_expired' : `tok_fresh_${tokenCalls}`;
            return Response.json({ code: 0, tenant_access_token: currentToken, expire: 7200 });
          }

          const pageToken = url.searchParams.get('page_token');
          const authHeader = opts.headers.Authorization;

          if (phase === 'backfill_125') {
            if (!pageToken) {
              page1Attempts += 1;
              // Simulate expired tenant_access_token on very first call
              if (authHeader === 'Bearer tok_initial_expired') {
                return Response.json({ code: 99991663, msg: 'token invalid' }, { status: 401 });
              }
              // Simulate HTTP 429 rate limit on next attempt
              if (page1Attempts === 2) {
                return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited' }), {
                  status: 429,
                  headers: { 'Retry-After': '0', 'Content-Type': 'application/json' },
                });
              }
              return Response.json({
                code: 0,
                data: { has_more: true, page_token: 'p2', items: all125.slice(0, 50) },
              });
            }
            if (pageToken === 'p2') {
              page2Attempts += 1;
              // Simulate transient HTTP 503 before succeeding
              if (page2Attempts === 1) {
                return new Response('upstream unavailable', { status: 503 });
              }
              return Response.json({
                code: 0,
                data: { has_more: true, page_token: 'p3', items: all125.slice(50, 100) },
              });
            }
            if (pageToken === 'p3') {
              return Response.json({
                code: 0,
                data: { has_more: false, items: all125.slice(100, 125) },
              });
            }
          }

          if (phase === 'overlap_incremental') {
            // Verify overlap window moved start_time back by overlapMs (5 min = 300s) before t1
            const startSec = Number(url.searchParams.get('start_time'));
            assert.equal(startSec, Math.floor((t1 - 5 * 60_000) / 1000));
            return Response.json({
              code: 0,
              data: {
                has_more: false,
                items: [
                  all125[124], // boundary duplicate from overlap window
                  makeFeishuHistoryMsg('om_new_126', '新增普通消息 126', t1 + 60_000),
                  makeFeishuHistoryMsg('om_new_127', '新增普通消息 127', t1 + 120_000),
                ],
              },
            });
          }

          assert.fail(`Unexpected fetch ${url}`);
        },
      });

      const collector = createFeishuCollector({
        store,
        client,
        overlapMs: 5 * 60_000,
        chats: {
          [chatId]: {
            connectionId: 'conn_feishu_cobalt',
            tenantKey: 'tenant_demo',
            displayName: 'Cobalt 内部群',
            projectId: 'proj_cobalt',
            projectName: 'Project Cobalt',
            sinceMs: t0,
          },
        },
      });

      const res1 = await collector.backfillChat(chatId, { endMs: t1 });
      assert.equal(res1.ok, true);
      assert.equal(res1.pagesFetched, 3);
      assert.equal(res1.fetchedCount, 125);
      assert.equal(res1.createdCount, 125);
      assert.equal(res1.coverageStatus, 'complete');
      assert.equal(res1.watermarkMs, t1);
      assert.equal(tokenCalls, 2); // refreshed expired token automatically
      assert.equal(store.getStats().counts.sourceVersions, 125);

      const cursorAfter1 = store.getSyncCursor('conn_feishu_cobalt', chatId);
      assert.equal(cursorAfter1.coverageStatus, 'complete');
      assert.equal(cursorAfter1.parsedValue.watermarkMs, t1);

      // Phase 2: overlap window re-fetches om_hist_125 + 2 new messages -> dedupes om_hist_125 cleanly
      phase = 'overlap_incremental';
      const res2 = await collector.backfillChat(chatId, { endMs: t2 });
      assert.equal(res2.ok, true);
      assert.equal(res2.fetchedCount, 3);
      assert.equal(res2.createdCount, 2);
      assert.equal(res2.deduplicatedCount, 1);
      assert.equal(res2.watermarkMs, t2);
      assert.equal(store.getStats().counts.sourceVersions, 127);
    } finally {
      store.close();
    }
  });
});

test('Feishu collector: interrupted pagination does not advance watermark and marks partial/gap, plus revocation handling', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'feishu-gap.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const chatId = 'oc_cobalt';
      const t0 = Date.parse('2026-12-01T00:00:00+08:00');
      const t1 = Date.parse('2026-12-01T01:00:00+08:00');
      const t2 = Date.parse('2026-12-01T02:00:00+08:00');
      const t3 = Date.parse('2026-12-01T03:00:00+08:00');

      let mode = 'ok_t1';
      const client = feishuClient({
        appId: 'app_test',
        appSecret: 'secret_test',
        maxRetries: 1,
        baseRetryMs: 1,
        sleep: async () => {},
        async fetchRequest(url) {
          if (url.pathname.endsWith('/internal')) {
            return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 });
          }
          const pageToken = url.searchParams.get('page_token');
          if (mode === 'ok_t1') {
            return Response.json({
              code: 0,
              data: { has_more: false, items: [makeFeishuHistoryMsg('om_1', '初始消息', t0 + 60_000)] },
            });
          }
          if (mode === 'fail_page_2') {
            if (!pageToken) {
              return Response.json({
                code: 0,
                data: {
                  has_more: true,
                  page_token: 'p2',
                  items: [makeFeishuHistoryMsg('om_2', '第1页消息', t1 + 60_000)],
                },
              });
            }
            return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
          }
          if (mode === 'recover_t3') {
            if (!pageToken) {
              return Response.json({
                code: 0,
                data: {
                  has_more: true,
                  page_token: 'p2',
                  items: [makeFeishuHistoryMsg('om_2', '第1页消息', t1 + 60_000)],
                },
              });
            }
            return Response.json({
              code: 0,
              data: {
                has_more: false,
                items: [makeFeishuHistoryMsg('om_3', '第2页消息', t1 + 120_000)],
              },
            });
          }
          if (mode === 'revoked') {
            return Response.json({ code: 99991672, msg: 'no permission' }, { status: 403 });
          }
          assert.fail(`Unexpected mode ${mode}`);
        },
      });

      const collector = createFeishuCollector({
        store,
        client,
        chats: { [chatId]: { connectionId: 'conn_feishu', sinceMs: t0 } },
      });

      // 1. Initial sync sets watermark to t1
      const ok1 = await collector.backfillChat(chatId, { endMs: t1 });
      assert.equal(ok1.ok, true);
      assert.equal(ok1.watermarkMs, t1);

      // 2. Page 2 fails with 429 -> watermark MUST stay at t1 and coverageStatus becomes 'partial'
      mode = 'fail_page_2';
      const partialFail = await collector.backfillChat(chatId, { endMs: t2 });
      assert.equal(partialFail.ok, false);
      assert.equal(partialFail.coverageStatus, 'partial');
      assert.equal(partialFail.watermarkMs, t1);

      const cursorAfterFail = store.getSyncCursor('conn_feishu', chatId);
      assert.equal(cursorAfterFail.coverageStatus, 'partial');
      assert.equal(cursorAfterFail.parsedValue.watermarkMs, t1);

      // 3. Recovery backfill completes full window [t1 - overlap, t3] -> watermark advances to t3, coverage 'complete'
      mode = 'recover_t3';
      const recovered = await collector.backfillChat(chatId, { endMs: t3 });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.coverageStatus, 'complete');
      assert.equal(recovered.watermarkMs, t3);
      assert.equal(store.getStats().counts.sourceVersions, 3);

      // 4. Permission revocation marks connection revoked and coverageStatus 'gap' without losing watermark
      mode = 'revoked';
      const revokedRes = await collector.backfillChat(chatId, { endMs: t3 + 60_000 });
      assert.equal(revokedRes.ok, false);
      assert.equal(revokedRes.revoked, true);
      assert.equal(revokedRes.coverageStatus, 'gap');
      const conns = store.listConnections();
      assert.equal(conns[0].status, 'revoked');
      assert.equal(conns[0].coverageStatus, 'gap');
    } finally {
      store.close();
    }
  });
});

test('Feishu collector: ordinary group messages via WSClient, reconnect backfill dedupe, recall/delete & identity attrs (R1/R2/R6)', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'feishu-rt.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const chatId = 'oc_cobalt';
      const t0 = Date.parse('2026-12-01T00:00:00+08:00');
      const t1 = Date.parse('2026-12-01T01:00:00+08:00');
      const t2 = Date.parse('2026-12-01T02:00:00+08:00');

      // Pre-seed email identity for Colin to verify R2 authoritative email auto-linking from Feishu contact directory
      const emailPre = await store.ingestSources({
        connection: { id: 'conn_mail_seed', channel: 'email' },
        sources: [{
          nativeId: 'seed-email-1',
          channel: 'email',
          occurredAt: new Date(t0).toISOString(),
          sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
          text: 'Initial email from Colin',
        }],
      });
      const emailPersonId = emailPre.sources[0].personId;

      let dispatchedHandlers = null;
      const client = feishuClient({
        appId: 'app_test',
        appSecret: 'secret_test',
        async fetchRequest(url) {
          if (url.pathname.endsWith('/internal')) {
            return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 });
          }
          // Backfill after reconnect returns both offline missed message and the realtime message + a deleted message
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              items: [
                makeFeishuHistoryMsg('om_offline_missed', '断网期间发出的普通群消息（未@机器人）', t0 + 120_000),
                makeFeishuHistoryMsg('om_realtime_plain', '普通群消息：不@机器人也要进库', t1 + 30_000),
                makeFeishuHistoryMsg('om_deleted_hist', '这条消息在历史里已删除', t1 + 40_000, { deleted: true }),
              ],
            },
          });
        },
      });

      const collector = createFeishuCollector({
        store,
        client,
        now: () => t2,
        resolveUserProfile: async ({ openId }) => {
          if (openId === 'ou_colin') {
            return {
              open_id: 'ou_colin',
              union_id: 'on_colin_union',
              user_id: 'uid_colin',
              name: 'Colin Ryan',
              enterprise_email: 'colin@cobalt.com',
            };
          }
          return null;
        },
        wsClientFactory: async ({ eventDispatcher }) => ({
          async start() {
            dispatchedHandlers = eventDispatcher;
          },
        }),
        chats: {
          [chatId]: {
            connectionId: 'conn_feishu_cobalt',
            tenantKey: 'tenant_demo',
            displayName: 'Cobalt 内部群',
            projectId: 'proj_cobalt',
            projectName: 'Project Cobalt',
            sinceMs: t0,
          },
        },
      });

      // Start WSClient without initial backfill yet so we simulate live event before reconnect backfill
      await collector.startRealtime({
        EventDispatcherClass: class {
          register(handlers) {
            this.handlers = handlers;
            return this;
          }
        },
        backfillOnStart: false,
      });

      // 1. Ordinary group message arrives via WSClient (NO @bot mention!)
      const rtRes = await dispatchedHandlers.handlers['im.message.receive_v1'](
        makeFeishuRealtimeEvent('om_realtime_plain', '普通群消息：不@机器人也要进库', t1 + 30_000),
      );
      assert.equal(rtRes.ok, true);
      assert.equal(rtRes.created, true);

      // Bot message arrives -> classified as kind='bot' (R6), no person created
      const botRes = await dispatchedHandlers.handlers['im.message.receive_v1'](
        makeFeishuRealtimeEvent('om_bot_msg', '机器人通知', t1 + 35_000, {
          sender: { sender_id: { open_id: 'ou_notify_bot' }, sender_type: 'app', tenant_key: 'tenant_demo' },
        }),
      );
      assert.equal(botRes.ingestResult.identities[0].kind, 'bot');
      assert.equal(botRes.ingestResult.identities[0].personId, null);

      // Verify R2 authoritative directory email auto-linked Colin's Feishu identity to emailPersonId
      assert.equal(rtRes.ingestResult.sources[0].personId, emailPersonId);
      const colinPerson = store.getPerson(emailPersonId);
      assert.equal(colinPerson.identities.length, 2);
      assert.ok(colinPerson.attrs.some((a) => a.type === 'union_id' && a.norm_value === 'on_colin_union' && a.authority === 'authoritative'));

      // Historical watermark MUST still be null before full backfill (live events don't mask offline gaps)
      assert.equal(store.getSyncCursor('conn_feishu_cobalt', chatId), null);

      // 2. Reconnect backfill runs -> fetches offline missed msg, dedupes om_realtime_plain, records deleted msg
      const bfRes = await collector.backfillChat(chatId, { endMs: t2 });
      assert.equal(bfRes.ok, true);
      assert.equal(bfRes.createdCount, 2); // om_offline_missed + om_deleted_hist (retracted)
      assert.equal(bfRes.deduplicatedCount, 1); // om_realtime_plain deduplicated!
      // Verify identity message_count was NOT double-counted on om_realtime_plain dedupe (1 email + 3 feishu msgs)
      const colinPersonAfter = store.getPerson(emailPersonId);
      const feishuIdent = colinPersonAfter.identities.find((i) => i.channel === 'feishu');
      assert.equal(feishuIdent.message_count, 3); // rt(1) + offline(1) + deleted_hist(1), NOT 4!

      // 3. Create a published work item citing om_realtime_plain, then recall it via im.message.recalled_v1
      const svId = rtRes.ingestResult.sources[0].id;
      const wi = store.upsertWorkItem({
        publishKey: 'wi:recall-test',
        personId: emailPersonId,
        status: 'published',
        title: 'Recall test card',
        summary: 'Summary',
        candidate: { title: 'Recall test card', citations: [{ sourceId: svId, version: 1, quote: '不@机器人也要进库' }] },
        citations: [{ sourceVersionId: svId, quote: '不@机器人也要进库' }],
      });
      assert.equal(wi.status, 'published');

      const recallRes = await dispatchedHandlers.handlers['im.message.recalled_v1']({
        message_id: 'om_realtime_plain',
        chat_id: chatId,
        recall_time: String(t2 + 10_000),
        recall_type: 'message_owner',
      });
      assert.equal(recallRes.retractedCount, 1);
      assert.equal(recallRes.invalidatedWorkItems, 1);

      const wiAfterRecall = await store.getWorkItemWithEvidence(wi.id);
      assert.equal(wiAfterRecall.status, 'stale');
      assert.equal(wiAfterRecall.evidence[0].retracted, true);
    } finally {
      store.close();
    }
  });
});

// ── IMAP Collector Tests (real ImapFlow over local TCP socket) ────────────────

test('IMAP collector: read-only EXAMINE preserves unseen flags, stores raw .eml atomically, & parses attachments honestly', async () => {
  await withTempDir(async (dir) => {
    const boundary = '----=_BriefDesk_Part_001';
    const rawMultipartEml = [
      'From: "Colin Ryan" <Colin@Cobalt.com>',
      'To: "Andy" <andy@briefdesk.local>',
      'Subject: =?UTF-8?B?Q29iYWx0IOe7k+aehOaWueahiOS4jumnhOS7tg==?=',
      'Date: Wed, 27 May 2026 09:30:00 +0800',
      'Message-ID: <cobalt-0527@cobalt.com>',
      'In-Reply-To: <cobalt-root@cobalt.com>',
      'References: <cobalt-root@cobalt.com> <cobalt-0525@cobalt.com>',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      'MIME-Version: 1.0',
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Hi Andy，\n请查收 Cobalt 结构方案条款，附件含 PDF 与 Excel 测算表。', 'utf8').toString('base64'),
      `--${boundary}`,
      'Content-Type: application/pdf; name="Cobalt_TermSheet.pdf"',
      'Content-Disposition: attachment; filename="Cobalt_TermSheet.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4 fake binary pdf bytes', 'utf8').toString('base64'),
      `--${boundary}`,
      'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="Model_v3.xlsx"',
      'Content-Disposition: attachment; filename*=UTF-8\'\'Model_v3.xlsx',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('PK\x03\x04 fake xlsx bytes', 'utf8').toString('base64'),
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const imapServer = await startMockImapServer({
      INBOX: {
        uidValidity: 1001,
        uidNext: 2,
        messages: [
          {
            uid: 1,
            flags: [], // Unread (\Seen absent)
            internalDate: '2026-05-27T01:30:00.000Z',
            raw: rawMultipartEml,
          },
        ],
      },
    });

    const store = createStore({ dbPath: join(dir, 'imap.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const collector = createImapCollector({
        store,
        now: () => Date.parse('2026-05-28T00:00:00.000Z'),
        connectionConfig: {
          id: 'conn_imap_exmail',
          displayName: '腾讯企业邮',
          lookbackDays: 30,
          folders: [{ path: 'INBOX', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
          imap: {
            host: '127.0.0.1',
            port: imapServer.port,
            secure: false,
            doSTARTTLS: false,
            auth: { user: 'andy@briefdesk.local', pass: 'app-password' },
          },
        },
      });

      const res = await collector.syncAll();
      assert.equal(res.length, 1);
      assert.equal(res[0].ok, true);
      assert.equal(res[0].readOnly, true);
      assert.equal(res[0].fetchedCount, 1);
      assert.equal(res[0].uidValidity, '1001');
      assert.equal(res[0].lastUid, 1);

      // Verify wire commands: EXAMINE used, SELECT and STORE never sent, BODY.PEEK[] used
      assert.ok(imapServer.commandsLog.some((c) => c.cmd === 'EXAMINE'));
      assert.equal(imapServer.commandsLog.some((c) => c.cmd === 'SELECT'), false);
      assert.equal(imapServer.commandsLog.some((c) => c.cmd === 'STORE' || (c.cmd === 'UID' && c.args.startsWith('STORE'))), false);
      const fetchCmd = imapServer.commandsLog.find((c) => c.cmd === 'UID' && c.args.startsWith('FETCH'));
      assert.ok(fetchCmd.args.includes('BODY.PEEK[]'));

      // Verify message remained UNSEEN on IMAP server
      assert.equal(imapServer.mailboxes.get('INBOX').messages[0].flags.has('\\Seen'), false);

      // Verify raw .eml saved atomically in vault & matches byte-for-byte
      const svRow = store.db.prepare('SELECT * FROM source_version LIMIT 1').get();
      const storedEvidence = await readEvidenceFile(store.vaultDir, svRow.file_path, svRow.content_hash);
      assert.match(storedEvidence.text, /请查收 Cobalt 结构方案条款/);
      assert.equal(storedEvidence.metadata.messageId, '<cobalt-0527@cobalt.com>');
      assert.equal(storedEvidence.metadata.inReplyTo, '<cobalt-root@cobalt.com>');
      assert.deepEqual(storedEvidence.metadata.references, ['<cobalt-root@cobalt.com>', '<cobalt-0525@cobalt.com>']);

      const rawBlob = await readRawBlob(
        store.vaultDir,
        storedEvidence.metadata.rawEml.relativePath,
        storedEvidence.metadata.rawEml.contentHash,
      );
      assert.equal(rawBlob.toString('utf8'), rawMultipartEml);

      // Verify unparsed attachments explicitly annotated in metadata & source_mail_clue
      assert.equal(storedEvidence.metadata.hasUnparsedAttachments, true);
      assert.deepEqual(
        storedEvidence.metadata.unparsedAttachments.map((a) => ({ filename: a.filename, parsed: a.parsed, status: a.status })),
        [
          { filename: 'Cobalt_TermSheet.pdf', parsed: false, status: 'unparsed' },
          { filename: 'Model_v3.xlsx', parsed: false, status: 'unparsed' },
        ],
      );
      assert.ok(storedEvidence.metadata.coverageGaps.some((g) => g.includes('Cobalt_TermSheet.pdf')));
      assert.ok(storedEvidence.metadata.coverageGaps.some((g) => g.includes('Model_v3.xlsx')));
    } finally {
      store.close();
      await imapServer.close();
    }
  });
});

test('IMAP collector: UIDVALIDITY change triggers lookback rescan, cross-folder move preserves Message-ID clues, & R4 separates From != Sender', async () => {
  await withTempDir(async (dir) => {
    const cobaltMsg = [
      'From: "Colin Ryan" <colin@cobalt.com>',
      'Sender: "Assistant Li" <assistant@cobalt.com>',
      'To: "Andy" <andy@briefdesk.local>',
      'Subject: Cobalt Followup',
      'Date: Thu, 28 May 2026 08:00:00 +0800',
      'Message-ID: <cobalt-move-99@cobalt.com>',
      'In-Reply-To: <cobalt-0527@cobalt.com>',
      'References: <cobalt-0527@cobalt.com>',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '由助理代发：请确认下周二会议时间。',
    ].join('\r\n');

    const imapServer = await startMockImapServer({
      INBOX: {
        uidValidity: 100,
        uidNext: 6,
        messages: [
          { uid: 5, flags: [], internalDate: '2026-05-28T00:00:00.000Z', raw: cobaltMsg },
        ],
      },
      'Projects/Cobalt': {
        uidValidity: 900,
        uidNext: 1,
        messages: [],
      },
    });

    const store = createStore({ dbPath: join(dir, 'imap-adv.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const collector = createImapCollector({
        store,
        now: () => Date.parse('2026-05-29T00:00:00.000Z'),
        connectionConfig: {
          id: 'conn_imap_exmail',
          displayName: '网易企业邮',
          lookbackDays: 30,
          folders: ['INBOX', 'Projects/Cobalt'],
          imap: {
            host: '127.0.0.1',
            port: imapServer.port,
            secure: false,
            doSTARTTLS: false,
            auth: { user: 'andy@briefdesk.local', pass: 'secret' },
          },
        },
      });

      // 1. Initial sync of INBOX + empty Projects/Cobalt
      const r1 = await collector.syncAll();
      assert.equal(r1[0].ok, true);
      assert.equal(r1[0].lastUid, 5);
      assert.equal(r1[1].ok, true);
      assert.equal(r1[1].fetchedCount, 0);

      // Verify R4: From (colin@cobalt.com) and Sender (assistant@cobalt.com) created TWO separate identities & people, blocked from merging!
      const sv1 = store.db.prepare('SELECT * FROM source_version LIMIT 1').get();
      const fromIdent = store.db.prepare("SELECT * FROM identity WHERE native_id = 'colin@cobalt.com'").get();
      const senderIdent = store.db.prepare("SELECT * FROM identity WHERE native_id = 'assistant@cobalt.com'").get();
      assert.ok(fromIdent && senderIdent);
      assert.equal(sv1.sender_identity_id, fromIdent.id);

      const fromLink = store.db.prepare("SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')").get(fromIdent.id);
      const senderLink = store.db.prepare("SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')").get(senderIdent.id);
      assert.notEqual(fromLink.person_id, senderLink.person_id);

      const mergeBlocked = store.mergePeople({
        targetPersonId: fromLink.person_id,
        sourcePersonId: senderLink.person_id,
      });
      assert.equal(mergeBlocked.ok, false);
      assert.equal(mergeBlocked.error, 'identity_conflict');

      // 2. Move message from INBOX to Projects/Cobalt with new UID 42 -> Message-ID cross-folder clue preserved!
      const movedMsg = imapServer.mailboxes.get('INBOX').messages.pop();
      imapServer.mailboxes.get('Projects/Cobalt').messages.push({ ...movedMsg, uid: 42 });
      imapServer.mailboxes.get('Projects/Cobalt').uidNext = 43;

      // 3. Also simulate UIDVALIDITY change on INBOX (100 -> 200) with a new message at UID 1
      const newInboxMsg = [
        'From: "Colin Ryan" <colin@cobalt.com>',
        'To: "Andy" <andy@briefdesk.local>',
        'Subject: Post-rebuild message',
        'Date: Fri, 29 May 2026 09:00:00 +0800',
        'Message-ID: <cobalt-after-rebuild@cobalt.com>',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        '重建邮箱后的新邮件。',
      ].join('\r\n');
      const inboxBox = imapServer.mailboxes.get('INBOX');
      inboxBox.uidValidity = 200;
      inboxBox.uidNext = 2;
      inboxBox.messages = [
        { uid: 1, flags: [], internalDate: '2026-05-29T01:00:00.000Z', raw: newInboxMsg },
      ];

      const r2 = await collector.syncAll({ nowMs: Date.parse('2026-05-30T00:00:00.000Z') });
      // INBOX detected UIDVALIDITY change (100 -> 200) and automatically rescanned lookback -> got UID 1
      assert.equal(r2[0].ok, true);
      assert.equal(r2[0].uidValidityChanged, true);
      assert.equal(r2[0].uidValidity, '200');
      assert.equal(r2[0].lastUid, 1);
      assert.equal(r2[0].fetchedCount, 1);

      // Projects/Cobalt fetched moved mail UID 42 and linked it to INBOX (100, 5) via Message-ID
      assert.equal(r2[1].ok, true);
      assert.equal(r2[1].lastUid, 42);
      assert.equal(r2[1].crossFolderMatches, 1);

      const clues = store.findEmailCluesByMessageId('conn_imap_exmail', 'cobalt-move-99@cobalt.com');
      assert.equal(clues.length, 2);
      assert.deepEqual(
        clues.map((c) => ({ folder: c.folder, uidValidity: c.uid_validity, uid: c.uid })),
        [
          { folder: 'INBOX', uidValidity: '100', uid: 5 },
          { folder: 'Projects/Cobalt', uidValidity: '900', uid: 42 },
        ],
      );

      // Verify GET /api/v1/connections exposes connection & cursor coverage cleanly
      const app = buildApp({ dbPath: join(dir, 'api.sqlite'), vaultDir: join(dir, 'api-vault') });
      try {
        await app.store.ingestSources({
          connection: { id: 'conn_imap_demo', channel: 'email', displayName: 'IMAP 演示邮箱' },
          sources: [{
            nativeId: 'imap:INBOX:1:1',
            channel: 'email',
            occurredAt: '2026-05-29T01:00:00.000Z',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin' },
            text: 'API 覆盖查询测试',
          }],
          cursor: { scopeKey: 'INBOX', value: JSON.stringify({ uidValidity: '1', lastUid: 1 }), coverageStatus: 'complete' },
        });
        const connResp = await app.inject({ method: 'GET', url: '/api/v1/connections' });
        assert.equal(connResp.statusCode, 200);
        const body = connResp.json();
        assert.equal(body.ok, true);
        assert.equal(body.connections.length, 1);
        assert.equal(body.connections[0].id, 'conn_imap_demo');
        assert.equal(body.connections[0].coverageStatus, 'complete');
        assert.equal(body.connections[0].sourceCount, 1);
        assert.equal(body.connections[0].cursors[0].scopeKey, 'INBOX');
        assert.equal(body.connections[0].cursors[0].parsedCursor.lastUid, 1);
      } finally {
        await app.close();
      }
    } finally {
      store.close();
      await imapServer.close();
    }
  });
});

test('IMAP collector: authentication failure marks connection revoked & cursor gap without advancing UID', async () => {
  await withTempDir(async (dir) => {
    const imapServer = await startMockImapServer({
      INBOX: { uidValidity: 1, uidNext: 1, messages: [] },
    });
    imapServer.setForceAuthFailure(true);

    const store = createStore({ dbPath: join(dir, 'imap-auth.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const collector = createImapCollector({
        store,
        connectionConfig: {
          id: 'conn_imap_auth_fail',
          displayName: '失效邮箱连接',
          folders: ['INBOX'],
          imap: {
            host: '127.0.0.1',
            port: imapServer.port,
            secure: false,
            doSTARTTLS: false,
            auth: { user: 'andy@briefdesk.local', pass: 'wrong-pass' },
          },
        },
      });

      const res = await collector.syncAll();
      assert.equal(res[0].ok, false);
      assert.equal(res[0].revoked, true);
      assert.equal(res[0].coverageStatus, 'gap');

      const conns = store.listConnections();
      assert.equal(conns[0].status, 'revoked');
      assert.equal(conns[0].coverageStatus, 'gap');
    } finally {
      store.close();
      await imapServer.close();
    }
  });
});

test('parseRawEmail decodes quoted-printable GBK/UTF-8 text and HTML fallback cleanly', () => {
  const qpHtmlOnly = [
    'From: =?UTF-8?B?5byg5Lyf?= <wei@example.com>',
    'Subject: =?UTF-8?B?5rWL6K+V?= ',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<div>=E8=AF=B7=E7=A1=AE=E8=AE=A4<br/>=E4=B8=8B=E5=91=A8=E4=BA=A4=E4=BB=98=E3=80=82</div>',
  ].join('\r\n');

  const parsed = parseRawEmail(qpHtmlOnly);
  assert.equal(parsed.from[0].name, '张伟');
  assert.equal(parsed.from[0].address, 'wei@example.com');
  assert.equal(parsed.subject, '测试');
  assert.equal(parsed.text, '请确认\n下周交付。');
});

test('Feishu collector: message edits create new source_version and post/file attachments preserve coverage gaps', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'feishu-edit.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const chatId = 'oc_cobalt';
      const t0 = Date.parse('2026-12-01T00:00:00+08:00');
      const t1 = Date.parse('2026-12-01T01:00:00+08:00');
      const t2 = Date.parse('2026-12-01T02:00:00+08:00');

      let step = 1;
      const client = feishuClient({
        appId: 'app_test',
        appSecret: 'secret_test',
        async fetchRequest(url) {
          if (url.pathname.endsWith('/internal')) {
            return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 });
          }
          if (step === 1) {
            return Response.json({
              code: 0,
              data: {
                has_more: false,
                items: [
                  makeFeishuHistoryMsg('om_edit_1', '初版：周三发送', t0 + 10_000),
                  makeFeishuHistoryMsg('om_file_1', '', t0 + 20_000, {
                    msg_type: 'file',
                    body: { content: JSON.stringify({ file_name: 'Cobalt_Deck.pdf', file_key: 'file_k1' }) },
                  }),
                ],
              },
            });
          }
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              items: [
                makeFeishuHistoryMsg('om_edit_1', '修订：周四发送', t0 + 10_000, {
                  updated: true,
                  update_time: String(t1 + 5_000),
                }),
              ],
            },
          });
        },
      });

      const collector = createFeishuCollector({
        store,
        client,
        chats: { [chatId]: { connectionId: 'conn_feishu_edit', sinceMs: t0 } },
      });

      const r1 = await collector.backfillChat(chatId, { endMs: t1 });
      assert.equal(r1.createdCount, 2);

      const fileRow = store.db.prepare("SELECT * FROM source_version WHERE native_id = 'om_file_1'").get();
      const fileEv = await readEvidenceFile(store.vaultDir, fileRow.file_path, fileRow.content_hash);
      assert.match(fileEv.text, /Cobalt_Deck\.pdf/);
      assert.equal(fileEv.metadata.hasUnparsedAttachments, true);
      assert.equal(fileEv.metadata.attachments[0].status, 'unparsed');

      step = 2;
      const r2 = await collector.backfillChat(chatId, { endMs: t2 });
      assert.equal(r2.createdCount, 1);

      const versions = store.db
        .prepare("SELECT version, file_path, content_hash FROM source_version WHERE native_id = 'om_edit_1' ORDER BY version ASC")
        .all();
      assert.deepEqual(versions.map((v) => v.version), [1, 2]);
      const v2Ev = await readEvidenceFile(store.vaultDir, versions[1].file_path, versions[1].content_hash);
      assert.equal(v2Ev.text, '修订：周四发送');
    } finally {
      store.close();
    }
  });
});

test('IMAP collector: incremental sync filters RFC 3501 N:* max UID quirk and fetches only newer UIDs', async () => {
  await withTempDir(async (dir) => {
    const eml1 = [
      'From: "Colin" <colin@cobalt.com>',
      'Subject: Msg 1',
      'Date: Mon, 01 Jun 2026 09:00:00 +0800',
      'Message-ID: <inc-1@cobalt.com>',
      '',
      '第一封邮件。',
    ].join('\r\n');
    const eml2 = [
      'From: "Colin" <colin@cobalt.com>',
      'Subject: Msg 2',
      'Date: Mon, 01 Jun 2026 10:00:00 +0800',
      'Message-ID: <inc-2@cobalt.com>',
      '',
      '第二封增量邮件。',
    ].join('\r\n');

    const imapServer = await startMockImapServer({
      INBOX: {
        uidValidity: 777,
        uidNext: 2,
        messages: [{ uid: 1, flags: [], internalDate: '2026-06-01T01:00:00.000Z', raw: eml1 }],
      },
    });

    const store = createStore({ dbPath: join(dir, 'imap-inc.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      const collector = createImapCollector({
        store,
        now: () => Date.parse('2026-06-02T00:00:00.000Z'),
        connectionConfig: {
          id: 'conn_imap_inc',
          folders: ['INBOX'],
          imap: {
            host: '127.0.0.1',
            port: imapServer.port,
            secure: false,
            doSTARTTLS: false,
            auth: { user: 'andy@briefdesk.local', pass: 'secret' },
          },
        },
      });

      const s1 = await collector.syncFolder('INBOX');
      assert.equal(s1.ok, true);
      assert.equal(s1.lastUid, 1);
      assert.equal(s1.fetchedCount, 1);

      // Re-run with NO new messages -> UID SEARCH 2:* on server matches UID 1, must be filtered out
      const s2 = await collector.syncFolder('INBOX');
      assert.equal(s2.ok, true);
      assert.equal(s2.lastUid, 1);
      assert.equal(s2.fetchedCount, 0);

      // New UID 2 arrives -> incremental fetch retrieves ONLY UID 2
      imapServer.mailboxes.get('INBOX').messages.push({
        uid: 2,
        flags: [],
        internalDate: '2026-06-01T02:00:00.000Z',
        raw: eml2,
      });
      imapServer.mailboxes.get('INBOX').uidNext = 3;

      const s3 = await collector.syncFolder('INBOX');
      assert.equal(s3.ok, true);
      assert.equal(s3.lastUid, 2);
      assert.equal(s3.fetchedCount, 1);
      assert.equal(store.getStats().counts.sourceVersions, 2);
    } finally {
      store.close();
      await imapServer.close();
    }
  });
});
