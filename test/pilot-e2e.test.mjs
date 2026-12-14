import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFeishuCollector } from '../src/collectors/feishu-collector.mjs';
import { createCollectorRunner } from '../src/collectors/runner.mjs';
import { BACKUP_MAGIC, createEncryptedBackup, restoreEncryptedBackup } from '../src/db/backup.mjs';
import { readEvidenceFile, readRawBlob, sha256 } from '../src/db/vault.mjs';
import { feishuClient } from '../src/feishu.mjs';
import { createMockProvider } from '../src/model/provider.mjs';
import { createFeishuNotifier, derivePlatformUuid } from '../src/notify/feishu-notifier.mjs';
import { buildApp } from '../src/server/app.mjs';
import { processNextJob } from '../src/server/worker.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-pilot-e2e-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Lightweight RFC 3501 mock IMAP server over localhost TCP so real ImapFlow runs offline
 * and allows inspecting exact IMAP wire commands (EXAMINE vs SELECT/STORE) & \Seen flags.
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
    socket.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] BriefDesk Pilot Mock IMAP ready\r\n');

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
          socket.write(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] Logged in\r\n`);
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
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeFeishuMsg({
  chatId = 'oc_cobalt',
  messageId,
  text,
  createTimeMs,
  openId = 'ou_colin',
  senderName = 'Colin',
  parentId = null,
}) {
  return {
    chat_id: chatId,
    message_id: messageId,
    msg_type: 'text',
    create_time: String(createTimeMs),
    update_time: String(createTimeMs),
    deleted: false,
    updated: false,
    ...(parentId ? { parent_id: parentId } : {}),
    sender: {
      id: openId,
      id_type: 'open_id',
      sender_type: 'user',
      tenant_key: 'tenant_cobalt',
      sender_name: senderName,
    },
    body: { content: JSON.stringify({ text }) },
  };
}

test('Five-workday pilot E2E acceptance: pairing, encrypted sync, P1 merge, 3-stage judge, Feishu DM, gaps/R4/homonyms, outage resilience, draft/decision, recall/replay, revocation & WAL backup/restore', async () => {
  await withTempDir(async (dir) => {
    const primaryDir = join(dir, 'primary');
    const dbPath = join(primaryDir, 'briefdesk.sqlite');
    const vaultDir = join(primaryDir, 'vault');
    const keyFilePath = join(primaryDir, 'master.key');
    const backupPath = join(dir, 'backups', 'pilot-day5.bdbak');
    const restoredDir = join(dir, 'restored-host');
    const restoredDbPath = join(restoredDir, 'briefdesk.sqlite');
    const restoredVaultDir = join(restoredDir, 'vault');
    const restoredKeyFilePath = join(restoredDir, 'master.key');

    const adminKey = 'bd_pilot_admin_secret_2026';
    const recoveryKey = 'BriefDesk-Pilot-Recovery-Key-2026!';
    const imapSecret = 'pilot_imap_app_password_991';
    const feishuAppSecret = 'pilot_feishu_app_secret_882';
    const notifyAppSecret = 'pilot_notify_feishu_secret_773';

    // Anchor the 5-workday simulated clock at or ahead of wall-clock Date.now() so worker leases & IMAP lookback align cleanly
    const baseNow = Date.now();
    const day0Ms = baseNow - 12 * 3_600_000;
    const day1Ms = baseNow + 60_000;
    const day2Ms = day1Ms + 86_400_000;
    const day3Ms = day2Ms + 86_400_000;
    const day4Ms = day3Ms + 86_400_000;
    let currentNowMs = day1Ms;

    // ── Day 1 EML payload (Colin Outlook Email) ─────────────────────────────
    const day1EmailTimeIso = new Date(day1Ms - 3_600_000).toISOString();
    const day1Eml = [
      'From: "Colin Ryan" <Colin@Cobalt.com>',
      'To: "Andy" <andy@briefdesk.local>',
      'Subject: =?UTF-8?B?UHJvamVjdCBDb2JhbHQg57uT5p6E5pa55qGI6K6o6K66?=',
      `Date: ${new Date(day1Ms - 3_600_000).toUTCString()}`,
      'Message-ID: <cobalt-day1-001@cobalt.com>',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'Hi Andy，请协助推进 Project Cobalt 的结构方案，希望本周内对比溢价、票息和下行保护条款。',
    ].join('\r\n');

    const imapServer = await startMockImapServer({
      INBOX: {
        uidValidity: 202612,
        uidNext: 2,
        messages: [
          {
            uid: 1,
            flags: [],
            internalDate: day1EmailTimeIso,
            raw: day1Eml,
          },
        ],
      },
    });

    // ── Stateful Mock Provider (supports outage simulation & call counting) ─
    const baseMock = createMockProvider({ model: 'mock-deepseek-flash' });
    let modelOutage = false;
    let modelCalls = 0;
    const pilotProvider = {
      name: 'mock',
      endpoint: 'mock://local',
      model: 'mock-deepseek-flash',
      async generate(params) {
        if (modelOutage) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:19999');
        }
        modelCalls += 1;
        return baseMock.generate(params);
      },
    };

    // ── Stateful Mock Feishu API (429 retry, pagination drop, recovery) ─────
    let feishuDayMode = 'day1';
    let day1HistoryCalls = 0;
    let day1RateLimitHits = 0;
    const feishuDmCalls = [];
    const feishuCollectorsByConn = new Map();

    const mockFeishuSyncFetch = async (url) => {
      if (url.pathname.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return Response.json({ code: 0, tenant_access_token: 'tok_feishu_sync', expire: 7200 });
      }
      if (url.pathname.endsWith('/open-apis/im/v1/messages')) {
        const chatId = url.searchParams.get('container_id');
        const pageToken = url.searchParams.get('page_token');

        if (chatId === 'oc_cobalt') {
          if (feishuDayMode === 'day1') {
            day1HistoryCalls += 1;
            if (day1HistoryCalls === 1) {
              day1RateLimitHits += 1;
              return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited' }), {
                status: 429,
                headers: { 'Retry-After': '0', 'Content-Type': 'application/json' },
              });
            }
            return Response.json({
              code: 0,
              data: {
                has_more: false,
                items: [
                  makeFeishuMsg({
                    chatId: 'oc_cobalt',
                    messageId: 'om_colin_day1',
                    text: '群里同步一下（未@机器人）：Project Cobalt 结构分析初版大概什么时候能看？',
                    createTimeMs: day1Ms - 1_800_000,
                    openId: 'ou_colin',
                    senderName: 'Colin',
                  }),
                ],
              },
            });
          }

          if (feishuDayMode === 'day2') {
            return Response.json({ code: 0, data: { has_more: false, items: [] } });
          }

          if (feishuDayMode === 'day3_interrupt') {
            if (!pageToken) {
              return Response.json({
                code: 0,
                data: {
                  has_more: true,
                  page_token: 'day3_p2',
                  items: [
                    makeFeishuMsg({
                      chatId: 'oc_cobalt',
                      messageId: 'om_day3_p1',
                      text: 'Day 3 第1页消息：已把 Cobalt 参数发法务预审。',
                      createTimeMs: day3Ms - 3_600_000,
                      openId: 'ou_colin',
                      senderName: 'Colin',
                    }),
                  ],
                },
              });
            }
            return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited page 2' }), {
              status: 429,
              headers: { 'Retry-After': '0', 'Content-Type': 'application/json' },
            });
          }

          if (feishuDayMode === 'day3_recover') {
            if (!pageToken) {
              return Response.json({
                code: 0,
                data: {
                  has_more: true,
                  page_token: 'day3_p2',
                  items: [
                    makeFeishuMsg({
                      chatId: 'oc_cobalt',
                      messageId: 'om_day3_p1',
                      text: 'Day 3 第1页消息：已把 Cobalt 参数发法务预审。',
                      createTimeMs: day3Ms - 3_600_000,
                      openId: 'ou_colin',
                      senderName: 'Colin',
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
                  makeFeishuMsg({
                    chatId: 'oc_cobalt',
                    messageId: 'om_day3_p2',
                    text: 'Day 3 第2页补拉消息：法务反馈无新增障碍。',
                    createTimeMs: day3Ms - 1_800_000,
                    openId: 'ou_colin',
                    senderName: 'Colin',
                  }),
                ],
              },
            });
          }

          if (feishuDayMode === 'day3_overlap_dedupe') {
            return Response.json({
              code: 0,
              data: {
                has_more: false,
                items: [
                  makeFeishuMsg({
                    chatId: 'oc_cobalt',
                    messageId: 'om_day3_p2',
                    text: 'Day 3 第2页补拉消息：法务反馈无新增障碍。',
                    createTimeMs: day3Ms - 1_800_000,
                    openId: 'ou_colin',
                    senderName: 'Colin',
                  }),
                ],
              },
            });
          }
        }

        if (chatId === 'oc_echo') {
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              items: [
                makeFeishuMsg({
                  chatId: 'oc_echo',
                  messageId: 'om_echo_zw_1',
                  text: '我们买方团队建议 Echo 协议先按 6 个月锁定期沟通。',
                  createTimeMs: day2Ms - 7_200_000,
                  openId: 'ou_zhangwei_1',
                  senderName: '张伟',
                }),
                makeFeishuMsg({
                  chatId: 'oc_echo',
                  messageId: 'om_echo_zw_2',
                  text: '@张伟 收到，我们法务这边建议 Echo 按 12 个月锁定期推进。',
                  createTimeMs: day2Ms - 6_300_000,
                  openId: 'ou_zhangwei_2',
                  senderName: '张伟',
                  parentId: 'om_echo_zw_1',
                }),
              ],
            },
          });
        }
      }
      throw new Error(`Unexpected Feishu sync fetch: ${url}`);
    };

    const mockFeishuNotifyFetch = async (url, init) => {
      const urlStr = String(url);
      const body = init?.body ? JSON.parse(init.body) : null;
      if (urlStr.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        assert.equal(body.app_id, 'cli_pilot_notify');
        assert.equal(body.app_secret, notifyAppSecret);
        return Response.json({ code: 0, tenant_access_token: 'tok_notify_dm', expire: 7200 });
      }
      if (urlStr.includes('/open-apis/im/v1/messages?receive_id_type=open_id')) {
        feishuDmCalls.push({ url: urlStr, body });
        return Response.json({
          code: 0,
          data: { message_id: `om_pilot_dm_${feishuDmCalls.length}` },
        });
      }
      throw new Error(`Unexpected Feishu notify fetch: ${urlStr}`);
    };

    const app = buildApp({
      dbPath,
      vaultDir,
      keyFilePath,
      provider: pilotProvider,
      reviewProvider: pilotProvider,
      requireAuth: true,
      adminKey,
      serveUi: true,
      collectorRunner: ({ store }) =>
        createCollectorRunner({
          store,
          now: () => currentNowMs,
          sleep: async () => {},
          collectorFactories: {
            feishu: ({ store: st, connectionConfig, credential, now: runnerNow }) => {
              const chats = connectionConfig.scope?.chats || {};
              const collector = createFeishuCollector({
                store: st,
                client: feishuClient({
                  appId: credential.appId,
                  appSecret: credential.appSecret,
                  fetchRequest: mockFeishuSyncFetch,
                  baseRetryMs: 1,
                  maxRetryMs: 5,
                  maxRetries: 1,
                  sleep: async () => {},
                }),
                chats,
                now: runnerNow,
                resolveUserProfile: async ({ openId }) => {
                  if (openId === 'ou_colin') {
                    // External group contact: union_id/user_id/name/en_name/mobile/title (no directory email -> P1 suggestion queue!)
                    return {
                      open_id: 'ou_colin',
                      union_id: 'on_colin_union',
                      user_id: 'uid_colin',
                      name: 'Colin Ryan',
                      en_name: 'Colin',
                      mobile: '+8613800138000',
                      job_title: 'Managing Director',
                    };
                  }
                  if (openId === 'ou_zhangwei_1' || openId === 'ou_zhangwei_2') {
                    return {
                      open_id: openId,
                      name: '张伟',
                    };
                  }
                  return null;
                },
              });
              feishuCollectorsByConn.set(connectionConfig.id, collector);
              return collector;
            },
          },
        }),
      notifier: ({ store }) =>
        createFeishuNotifier({
          store,
          appId: 'cli_pilot_notify',
          appSecret: notifyAppSecret,
          approvedOpenIds: ['ou_andy_approved'],
          instanceBaseUrl: 'https://briefdesk.pilot.internal:8443',
          fetchRequest: mockFeishuNotifyFetch,
          now: () => currentNowMs,
        }),
    });

    // Track primary artifacts for Day 5 backup/restore verification
    let macToken;
    let macSessionId;
    let macStudioToken;
    let colinPersonId;
    let colinWorkItemId;
    let echoWorkItemId;
    let colinFeishuSvId;
    let preConns;
    let preColinDetail;
    let preColinRuns;
    let preNotifs;
    const expectedEmls = [];

    try {
      // ======================================================================
      // DAY 1: Pairing, encrypted credentials, preflight, dual-source sync,
      //        P1 confirm merge, 3-stage judge, Feishu DM & idempotent replay
      // ======================================================================
      const health0 = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(health0.statusCode, 200);
      assert.equal(health0.json().requireAuth, true);
      assert.equal(health0.json().journalMode, 'wal');

      const unauthBrief = await app.inject({ method: 'GET', url: '/api/v1/brief' });
      assert.equal(unauthBrief.statusCode, 401);

      // 1.1 One-time pairing code -> Bearer device session token
      const pairRes = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        payload: { adminKey, deviceName: 'Andy MacBook Pro', ttlSeconds: 600 },
      });
      assert.equal(pairRes.statusCode, 200);
      const pairingCode = pairRes.json().code;
      assert.ok(pairingCode.startsWith('BD-'));

      const exRes = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pairingCode, deviceName: 'Andy MacBook Pro', platform: 'macos' },
      });
      assert.equal(exRes.statusCode, 200);
      macToken = exRes.json().token;
      macSessionId = exRes.json().session.id;
      const authHeaders = { authorization: `Bearer ${macToken}` };

      // Consumed code cannot be replayed
      const replayCode = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pairingCode, deviceName: 'Rogue', platform: 'linux' },
      });
      assert.equal(replayCode.statusCode, 409);

      // 1.2 Register encrypted IMAP + Feishu connections
      const regImap = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        headers: authHeaders,
        payload: {
          id: 'conn_imap_cobalt',
          channel: 'email',
          displayName: '腾讯企业邮 (Cobalt)',
          scope: {
            folders: [{ path: 'INBOX', projectId: 'proj_cobalt', projectName: 'Project Cobalt' }],
            lookbackDays: 30,
          },
          credential: {
            kind: 'imap',
            imap: {
              host: '127.0.0.1',
              port: imapServer.port,
              secure: false,
              doSTARTTLS: false,
              auth: { user: 'andy@briefdesk.local', pass: imapSecret },
            },
          },
        },
      });
      assert.equal(regImap.statusCode, 200);
      assert.equal(regImap.json().connection.hasCredential, true);
      assert.equal(regImap.body.includes(imapSecret), false);

      const regFeishu = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        headers: authHeaders,
        payload: {
          id: 'conn_feishu_cobalt',
          channel: 'feishu',
          tenantKey: 'tenant_cobalt',
          displayName: 'Cobalt 内部群',
          scope: {
            chats: {
              oc_cobalt: {
                connectionId: 'conn_feishu_cobalt',
                tenantKey: 'tenant_cobalt',
                displayName: 'Cobalt 内部群',
                projectId: 'proj_cobalt',
                projectName: 'Project Cobalt',
                sinceMs: day0Ms,
                lookbackDays: 7,
              },
            },
          },
          credential: {
            kind: 'feishu_app',
            appId: 'cli_pilot_feishu',
            appSecret: feishuAppSecret,
          },
        },
      });
      assert.equal(regFeishu.statusCode, 200);
      assert.equal(regFeishu.json().connection.hasCredential, true);
      assert.equal(regFeishu.body.includes(feishuAppSecret), false);

      // Verify master.key 0600 permissions & encrypted SQLite rows leak zero plaintext
      if (process.platform !== 'win32') {
        const keyStat = await stat(keyFilePath);
        assert.equal(keyStat.mode & 0o777, 0o600);
      }
      const rawCredDump = JSON.stringify(app.store.db.prepare('SELECT * FROM credential').all());
      assert.equal(rawCredDump.includes(imapSecret), false);
      assert.equal(rawCredDump.includes(feishuAppSecret), false);

      // Probe IMAP connection via real ImapFlow EXAMINE
      const probeImap = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_imap_cobalt/probe',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(probeImap.statusCode, 200);
      assert.equal(probeImap.json().ok, true);
      assert.equal(probeImap.json().details.mode, 'imap_examine');
      assert.equal(probeImap.json().details.readOnly, true);

      // 1.3 Run Model Preflight
      const pf1 = await app.inject({
        method: 'POST',
        url: '/api/v1/preflight/model',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(pf1.statusCode, 200);
      assert.equal(pf1.json().ok, true);
      assert.equal(pf1.json().schemaValid, true);
      assert.ok(pf1.json().preflight.inputTokens > 0);
      assert.ok(pf1.json().preflight.estimatedCostUsd > 0);

      // 1.4 Sync IMAP (real ImapFlow TCP EXAMINE) + Feishu (429 retry + identity attrs) via collectorRunner
      const day1Sync = await app.inject({
        method: 'POST',
        url: '/api/v1/sync',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(day1Sync.statusCode, 200);
      assert.equal(day1Sync.json().ok, true);
      assert.equal(day1Sync.json().succeeded, 2);
      assert.equal(day1Sync.json().createdCount, 2);
      assert.equal(day1RateLimitHits, 1);

      // Verify IMAP EXAMINE-only wire commands & unread flag preservation & raw .eml vault storage
      assert.ok(imapServer.commandsLog.some((c) => c.cmd === 'EXAMINE'));
      assert.equal(imapServer.commandsLog.some((c) => c.cmd === 'SELECT'), false);
      assert.equal(
        imapServer.commandsLog.some((c) => c.cmd === 'STORE' || (c.cmd === 'UID' && c.args.startsWith('STORE'))),
        false,
      );
      assert.ok(imapServer.commandsLog.some((c) => c.cmd === 'UID' && c.args.startsWith('FETCH') && c.args.includes('BODY.PEEK[]')));
      assert.equal(imapServer.mailboxes.get('INBOX').messages[0].flags.has('\\Seen'), false);

      const day1EmailSv = app.store.db.prepare(`SELECT * FROM source_version WHERE native_id = 'imap:INBOX:202612:1'`).get();
      assert.ok(day1EmailSv);
      const day1EvJson = await readEvidenceFile(vaultDir, day1EmailSv.file_path, day1EmailSv.content_hash);
      assert.ok(day1EvJson.metadata.rawEml?.relativePath);
      const day1RawBlob = await readRawBlob(vaultDir, day1EvJson.metadata.rawEml.relativePath, day1EvJson.metadata.rawEml.contentHash);
      assert.equal(day1RawBlob.toString('utf8'), day1Eml);
      expectedEmls.push({
        nativeId: 'imap:INBOX:202612:1',
        relativePath: day1EvJson.metadata.rawEml.relativePath,
        contentHash: day1EvJson.metadata.rawEml.contentHash,
        rawText: day1Eml,
      });

      const day1FeishuSv = app.store.db.prepare(`SELECT * FROM source_version WHERE native_id = 'om_colin_day1'`).get();
      assert.ok(day1FeishuSv);
      colinFeishuSvId = day1FeishuSv.id;
      const feishuAttrs = app.store.db
        .prepare(`SELECT type, norm_value, authority FROM identity_attr WHERE identity_id = ?`)
        .all(day1FeishuSv.sender_identity_id);
      assert.ok(feishuAttrs.some((a) => a.type === 'union_id' && a.norm_value === 'on_colin_union' && a.authority === 'authoritative'));
      assert.ok(feishuAttrs.some((a) => a.type === 'phone' && a.norm_value === '+8613800138000'));

      // 1.5 P1 Identity Suggestion Queue -> User confirms merge of Colin
      const recompute1 = await app.inject({
        method: 'POST',
        url: '/api/v1/identity-suggestions/recompute',
        headers: authHeaders,
        payload: { weeklyCap: 5, minScore: 4 },
      });
      assert.equal(recompute1.statusCode, 200);
      assert.equal(recompute1.json().suggestions.length, 1);
      const colinSug = recompute1.json().suggestions[0];
      assert.equal(colinSug.status, 'suggested');
      assert.ok(colinSug.breakdown.length >= 2);

      const confirmColin = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${colinSug.identity_id}/decision`,
        headers: { ...authHeaders, 'idempotency-key': 'pilot-day1-merge-colin' },
        payload: { personId: colinSug.person_id, decision: 'same' },
      });
      assert.equal(confirmColin.statusCode, 200);
      assert.equal(confirmColin.json().merged, true);
      colinPersonId = confirmColin.json().targetPersonId;

      // 1.6 Worker runs 3-stage pipeline -> publishes Colin dual-source card + judgment_run
      let drainedDay1 = 0;
      while (true) {
        const out = await processNextJob({
          store: app.store,
          provider: pilotProvider,
          reviewProvider: pilotProvider,
          workerId: 'pilot-worker-1',
          nowMs: currentNowMs,
        });
        if (!out.processed) break;
        drainedDay1 += 1;
        assert.equal(out.workItem.status, 'published');
        colinWorkItemId = out.workItem.id;
      }
      assert.equal(drainedDay1, 2);

      const colinDetail1 = await app.inject({
        method: 'GET',
        url: `/api/v1/work-items/${colinWorkItemId}`,
        headers: authHeaders,
      });
      assert.equal(colinDetail1.statusCode, 200);
      assert.equal(colinDetail1.json().item.status, 'published');
      assert.equal(colinDetail1.json().item.evidence.length, 2);
      assert.ok(colinDetail1.json().item.evidence.some((e) => e.channel === 'email'));
      assert.ok(colinDetail1.json().item.evidence.some((e) => e.channel === 'feishu'));

      const colinRuns1 = await app.inject({
        method: 'GET',
        url: `/api/v1/work-items/${colinWorkItemId}/runs`,
        headers: authHeaders,
      });
      assert.equal(colinRuns1.statusCode, 200);
      assert.equal(colinRuns1.json().runs.length, 2);
      assert.equal(colinRuns1.json().runs[0].finalStatus, 'published');
      assert.equal(colinRuns1.json().runs[0].evidenceVersions.length, 2);

      // 1.7 Send Feishu personal DM notification + idempotent replay (zero duplicate send)
      const unapprovedDm = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'pilot-day1-blocked',
          recipientOpenId: 'ou_unapproved_intruder',
          workItemId: colinWorkItemId,
        },
      });
      assert.equal(unapprovedDm.statusCode, 403);
      assert.equal(feishuDmCalls.length, 0);

      const dm1 = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'pilot-day1-dm-colin',
          recipientOpenId: 'ou_andy_approved',
          workItemId: colinWorkItemId,
          ruleKey: 'daily_brief',
        },
      });
      assert.equal(dm1.statusCode, 200);
      assert.equal(dm1.json().ok, true);
      assert.equal(dm1.json().status, 'delivered');
      assert.equal(dm1.json().idempotentReplay, false);
      assert.equal(dm1.json().delivery.platformUuid, derivePlatformUuid('pilot-day1-dm-colin'));
      assert.equal(feishuDmCalls.length, 1);
      assert.ok(feishuDmCalls[0].body.content.includes(`workItem=${colinWorkItemId}`));

      const dmReplay = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/send',
        headers: authHeaders,
        payload: {
          idempotencyKey: 'pilot-day1-dm-colin',
          recipientOpenId: 'ou_andy_approved',
          workItemId: colinWorkItemId,
          ruleKey: 'daily_brief',
        },
      });
      assert.equal(dmReplay.statusCode, 200);
      assert.equal(dmReplay.json().idempotentReplay, true);
      assert.equal(dmReplay.json().delivery.id, dm1.json().delivery.id);
      assert.equal(feishuDmCalls.length, 1);

      // ======================================================================
      // DAY 2: Unparsed PDF/Excel attachments, From != Sender (R4 isolation),
      //        two homonyms "张伟" (-6 penalty), and model outage resilience
      // ======================================================================
      currentNowMs = day2Ms;
      feishuDayMode = 'day2';

      // Register Echo group connection for the two "张伟" scenario
      const regEcho = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        headers: authHeaders,
        payload: {
          id: 'conn_feishu_echo',
          channel: 'feishu',
          tenantKey: 'tenant_cobalt',
          displayName: 'Echo 项目群',
          scope: {
            chats: {
              oc_echo: {
                connectionId: 'conn_feishu_echo',
                tenantKey: 'tenant_cobalt',
                displayName: 'Echo 项目群',
                projectId: 'proj_echo',
                projectName: 'Project Echo',
                sinceMs: day0Ms,
                lookbackDays: 7,
              },
            },
          },
          credential: {
            kind: 'feishu_app',
            appId: 'cli_pilot_feishu',
            appSecret: feishuAppSecret,
          },
        },
      });
      assert.equal(regEcho.statusCode, 200);

      // Push UID 2 (multipart PDF + Excel) and UID 3 (R4 From != Sender) to IMAP server
      const boundary = '----=_Pilot_Day2_Boundary';
      const day2AttachmentEml = [
        'From: "Colin Ryan" <colin@cobalt.com>',
        'To: "Andy" <andy@briefdesk.local>',
        'Subject: Cobalt TermSheet PDF & Model Excel',
        `Date: ${new Date(day2Ms - 7_200_000).toUTCString()}`,
        'Message-ID: <cobalt-day2-att@cobalt.com>',
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        'MIME-Version: 1.0',
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('Hi Andy，附上 Cobalt 最新条款 PDF 和财务测算 Excel，请查收。', 'utf8').toString('base64'),
        `--${boundary}`,
        'Content-Type: application/pdf; name="Cobalt_TermSheet.pdf"',
        'Content-Disposition: attachment; filename="Cobalt_TermSheet.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4 pilot binary pdf payload', 'utf8').toString('base64'),
        `--${boundary}`,
        'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="Cobalt_Model_v2.xlsx"',
        'Content-Disposition: attachment; filename="Cobalt_Model_v2.xlsx"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('PK\x03\x04 pilot binary xlsx payload', 'utf8').toString('base64'),
        `--${boundary}--`,
        '',
      ].join('\r\n');

      const day2DelegatedEml = [
        'From: "Colin Ryan" <colin@cobalt.com>',
        'Sender: "Assistant Li" <assistant@cobalt.com>',
        'To: "Andy" <andy@briefdesk.local>',
        'Subject: Delegated Scheduling Followup',
        `Date: ${new Date(day2Ms - 3_600_000).toUTCString()}`,
        'Message-ID: <cobalt-day2-delegate@cobalt.com>',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        '代发邮件：请确认周四下午沟通 Cobalt 排期。',
      ].join('\r\n');

      const inboxBox = imapServer.mailboxes.get('INBOX');
      inboxBox.messages.push(
        { uid: 2, flags: new Set(), internalDate: new Date(day2Ms - 7_200_000).toISOString(), raw: day2AttachmentEml },
        { uid: 3, flags: new Set(), internalDate: new Date(day2Ms - 3_600_000).toISOString(), raw: day2DelegatedEml },
      );
      inboxBox.uidNext = 4;

      // 2.1 Simulate transient model outage -> preflight reports error, collector sync STILL succeeds!
      modelOutage = true;
      const pfOutage = await app.inject({
        method: 'POST',
        url: '/api/v1/preflight/model',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(pfOutage.statusCode, 200);
      assert.equal(pfOutage.json().ok, false);
      assert.match(pfOutage.json().error, /ECONNREFUSED/);

      const day2SyncDuringOutage = await app.inject({
        method: 'POST',
        url: '/api/v1/sync',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(day2SyncDuringOutage.statusCode, 200);
      assert.equal(day2SyncDuringOutage.json().ok, true);
      assert.equal(day2SyncDuringOutage.json().createdCount, 4);

      // Attempting judgment while model is down fails safely and preserves job in pending queue
      await assert.rejects(
        () =>
          processNextJob({
            store: app.store,
            provider: pilotProvider,
            reviewProvider: pilotProvider,
            workerId: 'pilot-worker-outage',
            nowMs: currentNowMs,
          }),
        /ECONNREFUSED/,
      );
      assert.ok(app.store.getStats().counts.jobsPending >= 2);

      // Verify IMAP emails remained unread & .eml blobs saved cleanly
      for (const msg of inboxBox.messages) {
        assert.equal(msg.flags.has('\\Seen'), false);
      }

      // 2.2 Verify unparsed PDF/Excel attachments honestly annotated
      const attSv = app.store.db.prepare(`SELECT * FROM source_version WHERE native_id = 'imap:INBOX:202612:2'`).get();
      assert.ok(attSv);
      const attEvidence = await readEvidenceFile(vaultDir, attSv.file_path, attSv.content_hash);
      assert.equal(attEvidence.metadata.hasUnparsedAttachments, true);
      assert.deepEqual(
        attEvidence.metadata.unparsedAttachments.map((a) => ({ filename: a.filename, parsed: a.parsed, status: a.status })),
        [
          { filename: 'Cobalt_TermSheet.pdf', parsed: false, status: 'unparsed' },
          { filename: 'Cobalt_Model_v2.xlsx', parsed: false, status: 'unparsed' },
        ],
      );
      assert.ok(attEvidence.metadata.coverageGaps.some((g) => g.includes('Cobalt_TermSheet.pdf')));
      assert.ok(attEvidence.metadata.coverageGaps.some((g) => g.includes('Cobalt_Model_v2.xlsx')));
      expectedEmls.push({
        nativeId: 'imap:INBOX:202612:2',
        relativePath: attEvidence.metadata.rawEml.relativePath,
        contentHash: attEvidence.metadata.rawEml.contentHash,
        rawText: day2AttachmentEml,
      });

      const delSv = app.store.db.prepare(`SELECT * FROM source_version WHERE native_id = 'imap:INBOX:202612:3'`).get();
      const delEvidence = await readEvidenceFile(vaultDir, delSv.file_path, delSv.content_hash);
      expectedEmls.push({
        nativeId: 'imap:INBOX:202612:3',
        relativePath: delEvidence.metadata.rawEml.relativePath,
        contentHash: delEvidence.metadata.rawEml.contentHash,
        rawText: day2DelegatedEml,
      });

      // 2.3 Verify R4 From != Sender isolation (Assistant Li cannot merge with Colin)
      const assistantIdent = app.store.db.prepare(`SELECT * FROM identity WHERE native_id = 'assistant@cobalt.com'`).get();
      assert.ok(assistantIdent);
      const assistantLink = app.store.db
        .prepare(`SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')`)
        .get(assistantIdent.id);
      assert.ok(assistantLink);
      assert.notEqual(assistantLink.person_id, colinPersonId);

      const r4MergeAttempt = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${colinPersonId}/merge`,
        headers: authHeaders,
        payload: { sourcePersonId: assistantLink.person_id },
      });
      assert.equal(r4MergeAttempt.statusCode, 409);
      assert.equal(r4MergeAttempt.json().error, 'identity_conflict');

      // 2.4 Verify two "张伟" interacting in oc_echo receive -6 penalty -> 0 merge suggestions
      const recomputeDay2 = await app.inject({
        method: 'POST',
        url: '/api/v1/identity-suggestions/recompute',
        headers: authHeaders,
        payload: { weeklyCap: 5, minScore: 4 },
      });
      assert.equal(recomputeDay2.statusCode, 200);
      assert.equal(recomputeDay2.json().suggestions.length, 0);

      // 2.5 Recover model endpoint & drain Day 2 jobs
      modelOutage = false;
      currentNowMs += 10_000;
      const pfRecovered = await app.inject({
        method: 'POST',
        url: '/api/v1/preflight/model',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(pfRecovered.statusCode, 200);
      assert.equal(pfRecovered.json().ok, true);

      while (true) {
        const out = await processNextJob({
          store: app.store,
          provider: pilotProvider,
          reviewProvider: pilotProvider,
          workerId: 'pilot-worker-2',
          nowMs: currentNowMs,
        });
        if (!out.processed) break;
        if (out.workItem.publishKey.includes(':proj_echo')) {
          echoWorkItemId = out.workItem.id;
        } else if (out.workItem.publishKey.includes(':proj_cobalt')) {
          colinWorkItemId = out.workItem.id;
        }
      }
      assert.ok(colinWorkItemId);
      assert.ok(echoWorkItemId);

      // Verify Colin timeline exposes unparsed attachment notice
      const colinTlDay2 = await app.inject({
        method: 'GET',
        url: `/api/v1/people/${colinPersonId}/timeline`,
        headers: authHeaders,
      });
      assert.equal(colinTlDay2.statusCode, 200);
      assert.ok(colinTlDay2.json().timeline.some((e) => e.hasUnparsedAttachments && e.attachmentNotice));

      // ======================================================================
      // DAY 3: Interrupted Feishu pagination keeps watermark & exposes partial,
      //        recovery backfill advances watermark with 0 dupes, draft & decision
      // ======================================================================
      currentNowMs = day3Ms;
      const cursorBeforeDay3 = app.store.getSyncCursor('conn_feishu_cobalt', 'oc_cobalt');
      const watermarkBeforeDay3 = cursorBeforeDay3.parsedValue.watermarkMs;

      // 3.1 Interrupted page 2 -> watermark MUST NOT advance & GET /api/v1/connections exposes partial
      feishuDayMode = 'day3_interrupt';
      const partialSync = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_cobalt/sync',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(partialSync.statusCode, 200);
      assert.equal(partialSync.json().ok, false);
      assert.equal(partialSync.json().coverageStatus, 'partial');

      const connsDuringGap = await app.inject({
        method: 'GET',
        url: '/api/v1/connections',
        headers: authHeaders,
      });
      assert.equal(connsDuringGap.statusCode, 200);
      const feishuConnGap = connsDuringGap.json().connections.find((c) => c.id === 'conn_feishu_cobalt');
      assert.equal(feishuConnGap.status, 'error');
      assert.equal(feishuConnGap.coverageStatus, 'partial');
      assert.equal(feishuConnGap.cursors[0].parsedCursor.watermarkMs, watermarkBeforeDay3);

      const tlDuringGap = await app.inject({
        method: 'GET',
        url: `/api/v1/people/${colinPersonId}/timeline`,
        headers: authHeaders,
      });
      assert.equal(tlDuringGap.statusCode, 200);
      assert.ok(tlDuringGap.json().sourceNotices.some((n) => n.type === 'coverage_gap' && n.coverageStatus === 'partial'));

      // 3.2 Recover & backfill -> advances watermark, then overlap resync verifies 0 duplicate source_versions
      feishuDayMode = 'day3_recover';
      const recoverSync = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_cobalt/sync',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(recoverSync.statusCode, 200);
      assert.equal(recoverSync.json().ok, true);
      assert.equal(recoverSync.json().coverageStatus, 'complete');
      assert.equal(recoverSync.json().fetchedCount, 2);
      assert.equal(recoverSync.json().createdCount, 2);
      assert.equal(recoverSync.json().deduplicatedCount, 0);

      const cursorAfterRecover = app.store.getSyncCursor('conn_feishu_cobalt', 'oc_cobalt');
      assert.equal(cursorAfterRecover.coverageStatus, 'complete');
      assert.equal(cursorAfterRecover.parsedValue.watermarkMs, day3Ms);
      assert.ok(cursorAfterRecover.parsedValue.watermarkMs > watermarkBeforeDay3);

      // Re-run incremental overlap sync -> om_day3_p2 is deduplicated cleanly (zero duplicates)
      feishuDayMode = 'day3_overlap_dedupe';
      currentNowMs = day3Ms + 60_000;
      const overlapSync = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_cobalt/sync',
        headers: authHeaders,
        payload: {},
      });
      assert.equal(overlapSync.statusCode, 200);
      assert.equal(overlapSync.json().ok, true);
      assert.equal(overlapSync.json().fetchedCount, 1);
      assert.equal(overlapSync.json().createdCount, 0);
      assert.equal(overlapSync.json().deduplicatedCount, 1);
      assert.equal(app.store.getStats().counts.sourceVersions, 8); // 3 IMAP + 2 Echo + 3 Cobalt Feishu (0 dupes)

      // Drain Day 3 worker job so Colin's work item reflects latest state cleanly
      while (true) {
        const out = await processNextJob({
          store: app.store,
          provider: pilotProvider,
          reviewProvider: pilotProvider,
          workerId: 'pilot-worker-3',
          nowMs: currentNowMs,
        });
        if (!out.processed) break;
      }

      // 3.3 Save draft via PUT /api/v1/work-items/:id/draft & submit idempotent decision
      const draftRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/work-items/${colinWorkItemId}/draft`,
        headers: authHeaders,
        payload: {
          content: 'Hi Colin，已查阅 TermSheet PDF 与 Model Excel 摘要，明天上午回复溢价与票息对照初稿。',
        },
      });
      assert.equal(draftRes.statusCode, 200);
      assert.equal(draftRes.json().draft.sourceVersionsChanged, false);

      const draftGet = await app.inject({
        method: 'GET',
        url: `/api/v1/work-items/${colinWorkItemId}/draft`,
        headers: authHeaders,
      });
      assert.equal(draftGet.statusCode, 200);
      assert.equal(draftGet.json().exists, true);

      const dec1 = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${colinWorkItemId}/decisions`,
        headers: { ...authHeaders, 'idempotency-key': 'pilot-day3-dec-1' },
        payload: { action: 'proceed', note: 'Day 3 审阅草稿并推进' },
      });
      assert.equal(dec1.statusCode, 201);
      assert.equal(dec1.json().created, true);

      const decReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${colinWorkItemId}/decisions`,
        headers: { ...authHeaders, 'idempotency-key': 'pilot-day3-dec-1' },
        payload: { action: 'proceed', note: 'Day 3 审阅草稿并推进' },
      });
      assert.equal(decReplay.statusCode, 200);
      assert.equal(decReplay.json().created, false);
      assert.equal(decReplay.json().idempotentReplay, true);
      assert.equal(decReplay.json().decision.id, dec1.json().decision.id);

      // ======================================================================
      // DAY 4: Recall + permission narrowing + deterministic replay (0 model
      //        calls) -> pending_verification; revoke device session -> 401
      // ======================================================================
      currentNowMs = day4Ms;
      const callsBeforeDay4 = modelCalls;

      // 4.1 Permission narrowing on Echo work item -> zero model calls, downgrades to pending_verification
      const narrowReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${echoWorkItemId}/replay`,
        headers: authHeaders,
        payload: { allowedSourceIds: [], apply: true },
      });
      assert.equal(narrowReplay.statusCode, 200);
      assert.equal(narrowReplay.json().permissionsNarrowed, true);
      assert.equal(narrowReplay.json().previousWorkItemStatus, 'published');
      assert.equal(narrowReplay.json().replayedStatus, 'pending_verification');
      assert.equal(narrowReplay.json().currentWorkItemStatus, 'pending_verification');
      assert.equal(narrowReplay.json().applied, true);
      assert.equal(modelCalls, callsBeforeDay4);

      // 4.2 Recall one cited Feishu message (om_colin_day1) + replay Colin work item -> 0 model calls -> pending_verification
      const cobaltFeishuCollector = feishuCollectorsByConn.get('conn_feishu_cobalt');
      assert.ok(cobaltFeishuCollector);
      const recallOut = cobaltFeishuCollector.handleRecallEvent({
        chat_id: 'oc_cobalt',
        message_id: 'om_colin_day1',
        recall_time: String(day4Ms),
      });
      assert.equal(recallOut.ok, true);
      assert.equal(recallOut.retractedCount, 1);
      assert.ok(recallOut.invalidatedWorkItems >= 1);

      const recallReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${colinWorkItemId}/replay`,
        headers: authHeaders,
        payload: { apply: true },
      });
      assert.equal(recallReplay.statusCode, 200);
      assert.equal(recallReplay.json().previousRunStatus, 'published');
      assert.equal(recallReplay.json().replayedStatus, 'pending_verification');
      assert.equal(recallReplay.json().currentWorkItemStatus, 'pending_verification');
      assert.equal(recallReplay.json().applied, true);
      assert.equal(recallReplay.json().programCheck.hasStaleVersion, true);
      assert.ok(recallReplay.json().diffs.some((d) => d.code === 'retracted_source' && d.sourceId === colinFeishuSvId));
      assert.equal(modelCalls, callsBeforeDay4); // Strictly ZERO model calls during replay!

      const colinAfterRecall = await app.inject({
        method: 'GET',
        url: `/api/v1/work-items/${colinWorkItemId}`,
        headers: authHeaders,
      });
      assert.equal(colinAfterRecall.statusCode, 200);
      assert.equal(colinAfterRecall.json().item.status, 'pending_verification');
      const recalledEvidence = colinAfterRecall.json().item.evidence.find((e) => e.sourceVersionId === colinFeishuSvId);
      assert.equal(recalledEvidence.retracted, true);

      // 4.3 Pair a second Mac Studio session via admin key, revoke Day 1 MacBook session -> immediate 401 on MacBook token
      const pair2 = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/codes',
        headers: { 'x-briefdesk-admin-key': adminKey },
        payload: { deviceName: 'Andy Mac Studio', ttlSeconds: 600 },
      });
      assert.equal(pair2.statusCode, 200);
      const ex2 = await app.inject({
        method: 'POST',
        url: '/api/v1/pairing/exchange',
        payload: { code: pair2.json().code, deviceName: 'Andy Mac Studio', platform: 'macos' },
      });
      assert.equal(ex2.statusCode, 200);
      macStudioToken = ex2.json().token;

      const revokeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${macSessionId}/revoke`,
        headers: { 'x-briefdesk-admin-key': adminKey },
      });
      assert.equal(revokeRes.statusCode, 200);
      assert.equal(revokeRes.json().revoked, true);

      const revokedBrief = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: authHeaders,
      });
      assert.equal(revokedBrief.statusCode, 401);
      assert.equal(revokedBrief.json().error, 'session_revoked_or_invalid');

      const studioBrief = await app.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${macStudioToken}` },
      });
      assert.equal(studioBrief.statusCode, 200);

      // ======================================================================
      // DAY 5: Live WAL encrypted backup -> verifyOnly -> restore to new dir ->
      //        re-boot buildApp & verify full parity + Web UI entry
      // ======================================================================
      const studioHeaders = { authorization: `Bearer ${macStudioToken}` };
      preConns = (await app.inject({ method: 'GET', url: '/api/v1/connections', headers: studioHeaders })).json().connections;
      preColinDetail = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${colinWorkItemId}`, headers: studioHeaders })).json().item;
      preColinRuns = (await app.inject({ method: 'GET', url: `/api/v1/work-items/${colinWorkItemId}/runs`, headers: studioHeaders })).json().runs;
      preNotifs = (await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: studioHeaders })).json().notifications;

      // Create AES-256-GCM encrypted backup while SQLite WAL store is actively open
      const bakRes = await createEncryptedBackup({
        dbPath,
        vaultDir,
        outputPath: backupPath,
        recoveryKey,
        keyFilePath,
      });
      assert.equal(bakRes.ok, true);
      assert.equal(bakRes.hasMasterKey, true);
      assert.ok(bakRes.vaultFileCount >= expectedEmls.length + 5);
      assert.equal(existsSync(backupPath), true);

      const rawBakBytes = await readFile(backupPath);
      assert.equal(rawBakBytes.subarray(0, BACKUP_MAGIC.length).toString('ascii'), BACKUP_MAGIC);
      assert.equal(rawBakBytes.includes(imapSecret), false);
      assert.equal(rawBakBytes.includes(feishuAppSecret), false);
      assert.equal(rawBakBytes.includes('Hi Andy'), false);
    } finally {
      await app.close();
      await imapServer.close();
    }

    // 5.1 verifyOnly check on encrypted backup
    const verifyRes = await restoreEncryptedBackup({
      backupPath,
      recoveryKey,
      verifyOnly: true,
    });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.verified, true);
    assert.equal(verifyRes.verifyOnly, true);
    assert.equal(verifyRes.integrityCheck, 'ok');
    assert.ok(verifyRes.vaultFilesVerified >= expectedEmls.length + 5);

    // 5.2 Restore to brand new directory
    const restoreRes = await restoreEncryptedBackup({
      backupPath,
      targetDbPath: restoredDbPath,
      targetVaultDir: restoredVaultDir,
      targetKeyFilePath: restoredKeyFilePath,
      recoveryKey,
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restored, true);
    assert.equal(restoreRes.integrityCheck, 'ok');
    assert.equal(restoreRes.vaultFilesRestored, verifyRes.vaultFilesVerified);

    // 5.3 Boot fresh buildApp on restored directory & verify 100% parity + Web UI
    const restoredApp = buildApp({
      dbPath: restoredDbPath,
      vaultDir: restoredVaultDir,
      keyFilePath: restoredKeyFilePath,
      provider: pilotProvider,
      reviewProvider: pilotProvider,
      requireAuth: true,
      adminKey,
      serveUi: true,
    });

    try {
      // Web UI entry GET / & static assets work (and leak zero sensitive business items when unauthenticated)
      const uiHtml = await restoredApp.inject({ method: 'GET', url: '/' });
      assert.equal(uiHtml.statusCode, 200);
      assert.match(uiHtml.headers['content-type'], /text\/html/);
      for (const marker of ['BriefDesk', '我的简报', '客户跟进', '判断依据', '回复草稿']) {
        assert.ok(uiHtml.body.includes(marker));
      }
      assert.equal(uiHtml.body.includes('Hi Colin'), false);

      const uiCss = await restoredApp.inject({ method: 'GET', url: '/ui/styles.css' });
      assert.equal(uiCss.statusCode, 200);
      const uiJs = await restoredApp.inject({ method: 'GET', url: '/ui/app.mjs' });
      assert.equal(uiJs.statusCode, 200);
      const uiSvg = await restoredApp.inject({ method: 'GET', url: '/favicon.svg' });
      assert.equal(uiSvg.statusCode, 200);

      // Revoked MacBook session remains rejected (401); Mac Studio session succeeds (200)
      const restoredRevoked = await restoredApp.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: { authorization: `Bearer ${macToken}` },
      });
      assert.equal(restoredRevoked.statusCode, 401);

      const studioHeaders = { authorization: `Bearer ${macStudioToken}` };
      const restoredBrief = await restoredApp.inject({
        method: 'GET',
        url: '/api/v1/brief',
        headers: studioHeaders,
      });
      assert.equal(restoredBrief.statusCode, 200);
      assert.equal(restoredBrief.json().items.length, 2);
      assert.ok(restoredBrief.json().items.every((item) => item.status === 'pending_verification'));

      // Connections, coverage & encrypted credentials match primary 1:1
      const postConns = (await restoredApp.inject({ method: 'GET', url: '/api/v1/connections', headers: studioHeaders })).json().connections;
      assert.deepEqual(postConns, preConns);
      for (const expectedId of ['conn_imap_cobalt', 'conn_feishu_cobalt', 'conn_feishu_echo']) {
        const c = postConns.find((x) => x.id === expectedId);
        assert.ok(c);
        assert.equal(c.status, 'active');
        assert.equal(c.coverageStatus, 'complete');
      }
      assert.equal(restoredApp.store.loadConnectionCredential('conn_imap_cobalt').data.imap.auth.pass, imapSecret);
      assert.equal(restoredApp.store.loadConnectionCredential('conn_feishu_cobalt').data.appSecret, feishuAppSecret);

      // Raw .eml blobs match original SHA-256 and exact content byte-for-byte
      assert.equal(expectedEmls.length, 3);
      for (const eml of expectedEmls) {
        const restoredBlob = await readRawBlob(restoredVaultDir, eml.relativePath, eml.contentHash);
        assert.equal(sha256(restoredBlob), eml.contentHash);
        assert.equal(restoredBlob.toString('utf8'), eml.rawText);
      }

      // Work item, draft, decisions, judgment_run & notification_delivery match primary 1:1
      const postColin = (
        await restoredApp.inject({ method: 'GET', url: `/api/v1/work-items/${colinWorkItemId}`, headers: studioHeaders })
      ).json().item;
      assert.deepEqual(postColin, preColinDetail);
      assert.equal(postColin.status, 'pending_verification');
      assert.equal(postColin.draft.content, 'Hi Colin，已查阅 TermSheet PDF 与 Model Excel 摘要，明天上午回复溢价与票息对照初稿。');
      assert.equal(postColin.decisions.length, 1);
      assert.equal(postColin.decisions[0].idempotency_key, 'pilot-day3-dec-1');
      assert.equal(postColin.decisions[0].action, 'proceed');

      const postRuns = (
        await restoredApp.inject({ method: 'GET', url: `/api/v1/work-items/${colinWorkItemId}/runs`, headers: studioHeaders })
      ).json().runs;
      assert.deepEqual(postRuns, preColinRuns);
      assert.ok(postRuns.length >= 2);
      assert.equal(postRuns[0].finalStatus, 'published');
      assert.ok(postRuns[0].traces.length >= 3);

      const postNotifs = (
        await restoredApp.inject({ method: 'GET', url: '/api/v1/notifications', headers: studioHeaders })
      ).json().notifications;
      assert.deepEqual(postNotifs, preNotifs);
      assert.equal(postNotifs.length, 1);
      assert.equal(postNotifs[0].idempotencyKey, 'pilot-day1-dm-colin');
      assert.equal(postNotifs[0].platformUuid, derivePlatformUuid('pilot-day1-dm-colin'));
      assert.equal(postNotifs[0].status, 'delivered');
      assert.equal(postNotifs[0].workItemId, colinWorkItemId);
    } finally {
      await restoredApp.close();
    }
  });
});
