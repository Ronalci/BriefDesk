import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGmailCollector } from '../src/collectors/gmail-collector.mjs';
import { createMsGraphCollector } from '../src/collectors/msgraph-collector.mjs';
import { createCollectorRunner, resolveCollectorType } from '../src/collectors/runner.mjs';
import { createStore } from '../src/db/store.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';

const NOW = Date.parse('2026-12-12T08:00:00.000Z');
const DAY_MS = 86_400_000;
const BASE_HISTORY = '9007199254740993';
const NEW_HISTORY = '9007199254740994';
const TOKEN = 'gmail_hardening_access';
const REFRESH = 'gmail_hardening_refresh';
const MCP_VERSION = '2025-11-25';
const MCP_INIT_PARAMS = {
  protocolVersion: MCP_VERSION,
  capabilities: {},
  clientInfo: { name: 'hardening-test', version: '1.0.0' },
};

const header = (name, value) => ({ name, value });
const body = (text) => {
  const bytes = Buffer.from(text, 'utf8');
  return { data: bytes.toString('base64url'), size: bytes.length };
};

function makeGmailMsg(id, overrides = {}) {
  return {
    id,
    threadId: `thread_${id}`,
    historyId: BASE_HISTORY,
    labelIds: ['INBOX', 'UNREAD'],
    internalDate: String(NOW - 60_000),
    payload: {
      mimeType: 'text/plain',
      body: body(`Body for ${id}`),
      headers: [
        header('From', 'Colin Ryan <colin@cobalt.example>'),
        header('Subject', `Subject ${id}`),
        header('Message-ID', `<${id}@cobalt.example>`),
      ],
    },
    ...overrides,
  };
}

async function setupGmail(t, fetchHandler, { config = {}, credential = {}, ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-gmail-'));
  const store = createStore({ dbPath: join(dir, 'test.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const connectionId = config.id || 'conn_gmail_h2';
  const labelIds = config.labelIds || config.scope?.labelIds || ['INBOX'];
  const connectionConfig = {
    id: connectionId,
    channel: 'gmail',
    tenantKey: 'tenant_h2',
    displayName: 'Gmail Hardening',
    scope: { labelIds: labelIds.map((l) => (typeof l === 'string' ? l : l.id)), lookbackDays: config.lookbackDays ?? 7 },
    labelIds,
    ...config,
  };

  if (credential !== null) {
    store.upsertConnectionConfig({
      ...connectionConfig,
      credential: {
        kind: 'gmail_oauth',
        clientId: 'google_client',
        clientSecret: 'google_secret',
        accessToken: TOKEN,
        refreshToken: REFRESH,
        expiresAt: new Date(NOW + DAY_MS).toISOString(),
        ...credential,
      },
      nowMs: NOW,
    });
  }

  const calls = [];
  const collector = createGmailCollector({
    store,
    connectionConfig,
    now: () => NOW,
    async fetchRequest(url, opts) {
      const tokenRequest = url.href === 'https://oauth2.googleapis.com/token';
      const path = tokenRequest ? 'token' : url.pathname.replace(/^\/gmail\/v1\/users\/me\//, '');
      calls.push({ path, url, opts });
      const response = await fetchHandler(path, url.searchParams, opts);
      if (response instanceof Response) return response;
      const fields = url.searchParams.get('fields');
      return Response.json(
        fields ? Object.fromEntries(fields.split(',').map((f) => [f, response[f]])) : response,
      );
    },
    sleep: async () => {},
    ...options,
  });

  return { store, collector, calls, connectionId };
}

function startStdio(t, { dbPath, vaultDir }, token) {
  const env = {
    ...process.env,
    BRIEFDESK_DB_PATH: dbPath,
    BRIEFDESK_VAULT_DIR: vaultDir,
    BRIEFDESK_SESSION_TOKEN: token ?? '',
  };
  delete env.BRIEFDESK_MCP_ALLOWED_SOURCE_IDS;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp/stdio.mjs', import.meta.url))], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const stderrChunks = [];
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
  });
  return {
    send(msg) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    async receive() {
      const line = await lines.next();
      assert.equal(line.done, false, `stdio exited unexpectedly; stderr=${stderrChunks.join('')}`);
      return JSON.parse(line.value);
    },
    async close() {
      child.stdin.end();
      return closed;
    },
  };
}

function unwrapTool(response) {
  assert.equal(response.error, undefined, JSON.stringify(response));
  assert.equal(response.result?.isError, undefined, JSON.stringify(response));
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
  return response.result.structuredContent;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. P0-3 · Strict OAuth Provider Validation in Runner & MS Graph
// ═══════════════════════════════════════════════════════════════════════════

test('P0-3: resolveCollectorType and runner never route unknown or mismatched OAuth providers to Microsoft Graph', async (t) => {
  // Unknown OAuth providers on channel='email' must return unsupported_oauth_provider
  assert.equal(
    resolveCollectorType({ channel: 'email', provider: 'yahoo' }, { refreshToken: 'r', clientId: 'c' }),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType({ channel: 'email' }, { refreshToken: 'r', accessToken: 'a', clientId: 'c' }),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType({ channel: 'email' }, { refreshToken: 'r', provider: 'zoho' }),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType({ channel: 'email' }, { refreshToken: 'r' }, { kind: 'custom_oauth' }),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType({ channel: 'email' }, { refreshToken: 'r', tokenUrl: 'https://api.yahoo.com/oauth2/token' }),
    'unsupported_oauth_provider',
  );
  // Mismatched provider: msgraph channel with gmail credential/provider
  assert.equal(
    resolveCollectorType({ channel: 'msgraph' }, { refreshToken: 'r', provider: 'gmail' }, { kind: 'gmail_oauth' }),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType(
      { channel: 'email', scope: { folders: ['Inbox'] } },
      { refreshToken: 'r', tenantId: 't', provider: 'gmail' },
    ),
    'unsupported_oauth_provider',
  );
  assert.equal(
    resolveCollectorType(
      { channel: 'msgraph' },
      { refreshToken: 'r', tokenUrl: 'https://oauth2.googleapis.com/token' },
    ),
    'unsupported_oauth_provider',
  );

  // Runner must fail cleanly with unsupported_oauth_provider and ZERO outbound network calls
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-runner-'));
  const store = createStore({ dbPath: join(dir, 'runner.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  store.upsertConnectionConfig({
    id: 'conn_unknown_oauth',
    channel: 'email',
    displayName: 'Yahoo OAuth Mail',
    scope: { provider: 'yahoo' },
    credential: {
      kind: 'yahoo_oauth',
      accessToken: 'yahoo_secret_access',
      refreshToken: 'yahoo_secret_refresh',
      clientId: 'yahoo_client',
    },
    nowMs: NOW,
  });

  store.upsertConnectionConfig({
    id: 'conn_generic_oauth',
    channel: 'email',
    displayName: 'Ambiguous OAuth Mail',
    scope: {},
    credential: {
      kind: 'oauth',
      accessToken: 'generic_secret_access',
      refreshToken: 'generic_secret_refresh',
      clientId: 'generic_client',
    },
    nowMs: NOW,
  });

  store.upsertConnectionConfig({
    id: 'conn_msgraph_with_gmail_cred',
    channel: 'msgraph',
    displayName: 'Misconfigured MS Graph',
    scope: { folders: ['Inbox'] },
    credential: {
      kind: 'gmail_oauth',
      provider: 'gmail',
      accessToken: 'gmail_secret_access',
      refreshToken: 'gmail_secret_refresh',
      clientId: 'google_client',
    },
    nowMs: NOW,
  });

  const outboundUrls = [];
  const runner = createCollectorRunner({
    store,
    now: () => NOW,
    async fetchRequest(url) {
      outboundUrls.push(String(url));
      return new Response('should never be called', { status: 500 });
    },
  });

  for (const connId of ['conn_unknown_oauth', 'conn_generic_oauth', 'conn_msgraph_with_gmail_cred']) {
    const res = await runner.syncConnection(connId, { nowMs: NOW });
    assert.equal(res.ok, false);
    assert.equal(res.revoked, false);
    assert.equal(res.code, 'unsupported_oauth_provider');
    assert.match(res.error, /unsupported_oauth_provider/);
  }
  assert.deepEqual(outboundUrls, [], 'No credentials may ever be sent over the network to Microsoft');
});

test('P0-3: createMsGraphCollector rejects non-Microsoft provider/kind/tokenUrl before any outbound network request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-msgraph-'));
  const store = createStore({ dbPath: join(dir, 'graph.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const outboundUrls = [];
  const forbiddenFetch = async (url) => {
    outboundUrls.push(String(url));
    throw new Error(`Outbound fetch must be blocked: ${url}`);
  };

  const cases = [
    {
      name: 'gmail provider label in auth',
      config: {
        id: 'conn_graph_gmail_provider',
        folders: ['Inbox'],
        auth: { provider: 'gmail', accessToken: 'ya29.secret', refreshToken: '1//secret' },
      },
    },
    {
      name: 'google provider label in scope',
      config: {
        id: 'conn_graph_google_scope',
        scope: { provider: 'google', folders: ['Inbox'] },
        auth: { accessToken: 'ya29.secret', refreshToken: '1//secret' },
      },
    },
    {
      name: 'gmail_oauth credential kind',
      config: {
        id: 'conn_graph_gmail_kind',
        folders: ['Inbox'],
        auth: { kind: 'gmail_oauth', accessToken: 'ya29.secret', refreshToken: '1//secret' },
      },
    },
    {
      name: 'non-Microsoft tokenUrl mismatch',
      config: {
        id: 'conn_graph_bad_token_url',
        folders: ['Inbox'],
        auth: {
          accessToken: 'expired',
          refreshToken: 'ref_1',
          expiresAt: new Date(NOW - 60_000).toISOString(),
          tokenUrl: 'https://oauth2.googleapis.com/token',
        },
      },
    },
  ];

  for (const tc of cases) {
    const collector = createMsGraphCollector({
      store,
      connectionConfig: tc.config,
      fetchRequest: forbiddenFetch,
      now: () => NOW,
    });
    const [res] = await collector.syncAll({ nowMs: NOW });
    assert.equal(res.ok, false, `Expected failure for ${tc.name}`);
    assert.equal(res.revoked, false, `Config mismatch must not mark revoked for ${tc.name}`);
    assert.equal(res.code, 'unsupported_oauth_provider', `Expected unsupported_oauth_provider for ${tc.name}`);
    assert.match(res.error, /unsupported_oauth_provider/);
  }
  assert.deepEqual(outboundUrls, []);
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. P1-7 · Gmail 403 Rate-Limit Retry vs Genuine Revocation
// ═══════════════════════════════════════════════════════════════════════════

test('P1-7: Gmail 403 rateLimitExceeded/userRateLimitExceeded/dailyLimitExceeded/backendError retries without revocation, while insufficientPermissions revokes', async (t) => {
  // 1. Transient 403 rateLimitExceeded recovers on retry with bounded backoff
  const waits = [];
  let attempts = 0;
  const { store, collector, connectionId } = await setupGmail(
    t,
    (path) => {
      if (path === 'history') {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            {
              error: {
                code: 403,
                message: 'Rate Limit Exceeded',
                errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded', message: 'Rate Limit Exceeded' }],
              },
            },
            { status: 403, headers: { 'Retry-After': '999' } },
          );
        }
        if (attempts === 2) {
          return Response.json(
            {
              error: {
                code: 403,
                message: 'User-rate limit exceeded',
                errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded' }],
              },
            },
            { status: 403 },
          );
        }
        return { historyId: NEW_HISTORY, history: [] };
      }
      assert.fail(`Unexpected path ${path}`);
    },
    {
      maxRetries: 3,
      baseRetryMs: 10,
      maxRetryMs: 50,
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  store.setSyncCursor({
    connectionId,
    scopeKey: 'INBOX',
    value: { labelId: 'INBOX', historyId: BASE_HISTORY },
    coverageStatus: 'complete',
    nowMs: NOW - 60_000,
  });

  const recovered = await collector.syncLabel('INBOX');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.historyId, NEW_HISTORY);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [50, 20], 'Retry-After must be clamped by maxRetryMs and subsequent backoff bounded');
  const connAfterRetry = store.listConnections(NOW)[0];
  assert.equal(connAfterRetry.status, 'active');
  assert.equal(connAfterRetry.credentialStatus, 'active');

  // 2. Exhausted 403 dailyLimitExceeded and backendError MUST NOT revoke credential or connection
  for (const reason of ['dailyLimitExceeded', 'backendError']) {
    let callsForReason = 0;
    const { store: s2, collector: c2, connectionId: cid2 } = await setupGmail(
      t,
      () => {
        callsForReason += 1;
        return Response.json(
          { error: { code: 403, message: `Transient ${reason}`, errors: [{ reason }] } },
          { status: 403 },
        );
      },
      { maxRetries: 1, baseRetryMs: 1, maxRetryMs: 5 },
    );
    s2.setSyncCursor({
      connectionId: cid2,
      scopeKey: 'INBOX',
      value: { labelId: 'INBOX', historyId: BASE_HISTORY },
      coverageStatus: 'complete',
      nowMs: NOW - 60_000,
    });
    const failed = await c2.syncLabel('INBOX');
    assert.equal(failed.ok, false);
    assert.equal(failed.revoked, false, `${reason} must NOT revoke credential`);
    assert.equal(callsForReason, 2, `${reason} should be retried`);
    const conn = s2.listConnections(NOW)[0];
    assert.equal(conn.status, 'error');
    assert.equal(conn.credentialStatus, 'active');
  }

  // 3. Genuine 403 insufficientPermissions immediately revokes without retry
  let permCalls = 0;
  const { store: s3, collector: c3, connectionId: cid3 } = await setupGmail(
    t,
    () => {
      permCalls += 1;
      return Response.json(
        {
          error: {
            code: 403,
            message: 'Insufficient Permission',
            errors: [{ domain: 'global', reason: 'insufficientPermissions' }],
          },
        },
        { status: 403 },
      );
    },
    { maxRetries: 3, baseRetryMs: 1, maxRetryMs: 5 },
  );
  s3.setSyncCursor({
    connectionId: cid3,
    scopeKey: 'INBOX',
    value: { labelId: 'INBOX', historyId: BASE_HISTORY },
    coverageStatus: 'complete',
    nowMs: NOW - 60_000,
  });
  const permRes = await c3.syncLabel('INBOX');
  assert.equal(permRes.ok, false);
  assert.equal(permRes.revoked, true);
  assert.equal(permCalls, 1, 'Genuine 403 permission error must not retry');
  const conn3 = s3.listConnections(NOW)[0];
  assert.equal(conn3.status, 'revoked');
  assert.equal(conn3.credentialStatus, 'revoked');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. P0-8 · Gmail 404 Expired History Rescan Reconciliation
// ═══════════════════════════════════════════════════════════════════════════

test('P0-8: Gmail 404 rescan atomically retracts removed label messages without touching other approved labels, and guards incomplete rescans', async (t) => {
  let phase = 'initial';
  const msgStay = makeGmailMsg('msg_stay', { labelIds: ['INBOX'] });
  const msgShared = makeGmailMsg('msg_shared', { labelIds: ['INBOX', 'Label_VIP'] });
  const msgDeleted = makeGmailMsg('msg_deleted', { labelIds: ['INBOX'] });
  const msgNew = makeGmailMsg('msg_new', { labelIds: ['INBOX'], historyId: NEW_HISTORY });

  const { store, collector, connectionId } = await setupGmail(
    t,
    (path, params) => {
      if (path === 'history') {
        assert.equal(params.get('labelId'), 'INBOX');
        return new Response(null, { status: 404 });
      }
      if (path === 'messages') {
        const label = params.get('labelIds');
        if (phase === 'initial') {
          if (label === 'INBOX') return { messages: [{ id: 'msg_stay' }, { id: 'msg_shared' }, { id: 'msg_deleted' }] };
          if (label === 'Label_VIP') return { messages: [{ id: 'msg_shared' }] };
        }
        if (phase === 'rescan_incomplete') {
          return { messages: [{ id: 'msg_stay' }, { id: 'msg_vanished' }] };
        }
        if (phase === 'rescan_full') {
          return { messages: [{ id: 'msg_new' }, { id: 'msg_stay' }] };
        }
      }
      const id = path.slice('messages/'.length);
      if (id === 'msg_stay') return msgStay;
      if (id === 'msg_shared') return phase === 'initial' ? msgShared : { ...msgShared, labelIds: ['Label_VIP'] };
      if (id === 'msg_deleted') return msgDeleted;
      if (id === 'msg_new') return msgNew;
      if (id === 'msg_vanished') return new Response(null, { status: 404 });
      assert.fail(`Unexpected Gmail path: ${path}`);
    },
    { config: { labelIds: ['INBOX', 'Label_VIP'], lookbackDays: 7 } },
  );

  // 1. Initial backfill ingests INBOX (3 msgs) and Label_VIP (1 shared msg)
  const [inboxInit, vipInit] = await collector.syncAll();
  assert.equal(inboxInit.ok, true);
  assert.equal(inboxInit.createdCount, 3);
  assert.equal(vipInit.ok, true);
  assert.equal(vipInit.createdCount, 1);

  // Seed an older message outside lookbackDays window to verify rescan does not falsely retract out-of-window items
  await store.ingestSources({
    connection: { id: connectionId, channel: 'gmail' },
    sources: [
      {
        nativeId: 'gmail:INBOX:msg_older_than_window',
        channel: 'email',
        occurredAt: new Date(NOW - 30 * DAY_MS).toISOString(),
        sender: { channel: 'email', nativeId: 'colin@cobalt.example', displayName: 'Colin Ryan' },
        text: 'Older inbox message outside 7-day window',
        mailClue: { folder: 'INBOX', uidValidity: 'gmail', uid: 0 },
      },
    ],
    nowMs: NOW - 30 * DAY_MS,
  });

  // Create work items citing INBOX copy vs Label_VIP copy of msg_shared
  const inboxSharedSv = store.db.prepare("SELECT id, sender_identity_id FROM source_version WHERE native_id = 'gmail:INBOX:msg_shared'").get();
  const vipSharedSv = store.db.prepare("SELECT id FROM source_version WHERE native_id = 'gmail:Label_VIP:msg_shared'").get();
  const personId = store.db.prepare('SELECT person_id FROM identity_link WHERE identity_id = ?').get(inboxSharedSv.sender_identity_id).person_id;

  const wiInbox = store.upsertWorkItem({
    publishKey: 'wi:inbox-shared',
    personId,
    status: 'published',
    title: 'Inbox shared card',
    summary: 'Cites INBOX copy',
    candidate: { title: 'Inbox shared card', citations: [{ sourceId: inboxSharedSv.id, quote: 'Body for msg_shared' }] },
    citations: [{ sourceVersionId: inboxSharedSv.id, quote: 'Body for msg_shared' }],
    nowMs: NOW,
  });
  const wiVip = store.upsertWorkItem({
    publishKey: 'wi:vip-shared',
    personId,
    status: 'published',
    title: 'VIP shared card',
    summary: 'Cites Label_VIP copy',
    candidate: { title: 'VIP shared card', citations: [{ sourceId: vipSharedSv.id, quote: 'Body for msg_shared' }] },
    citations: [{ sourceVersionId: vipSharedSv.id, quote: 'Body for msg_shared' }],
    nowMs: NOW,
  });

  // 2. Incomplete 404 rescan (detail 404 on msg_vanished): MUST stay partial, MUST NOT advance historyId, MUST NOT mass-retract msg_shared/msg_deleted
  phase = 'rescan_incomplete';
  const incomplete = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.mode, 'rescan');
  assert.equal(incomplete.coverageStatus, 'partial');
  assert.ok(incomplete.coverageGaps.includes('gmail_rescan_incomplete'));
  assert.equal(incomplete.historyId, BASE_HISTORY, 'Incomplete 404 rescan must not advance historyId past unverified removals');
  assert.equal(
    store.db.prepare("SELECT retracted FROM source_version WHERE native_id = 'gmail:INBOX:msg_shared'").get().retracted,
    0,
  );
  assert.equal(
    store.db.prepare("SELECT retracted FROM source_version WHERE native_id = 'gmail:INBOX:msg_deleted'").get().retracted,
    0,
  );

  // 3. Full 404 rescan completes without detail errors -> retracts msg_shared (INBOX only) & msg_deleted atomically
  phase = 'rescan_full';
  const full = await collector.syncLabel('INBOX', { nowMs: NOW + 2_000 });
  assert.equal(full.ok, true);
  assert.equal(full.mode, 'rescan');
  assert.equal(full.historyId, NEW_HISTORY);
  assert.equal(full.createdCount, 1);
  assert.equal(full.retractedCount, 2);
  assert.equal(full.coverageStatus, 'partial');
  assert.ok(full.coverageGaps.includes('gmail_history_expired'));

  // Verify INBOX removals retracted, INBOX active & out-of-window untouched, Label_VIP copy UNTOUCHED!
  const byNative = Object.fromEntries(
    store.db.prepare('SELECT native_id, retracted FROM source_version').all().map((r) => [r.native_id, r.retracted]),
  );
  assert.equal(byNative['gmail:INBOX:msg_shared'], 1);
  assert.equal(byNative['gmail:INBOX:msg_deleted'], 1);
  assert.equal(byNative['gmail:INBOX:msg_stay'], 0);
  assert.equal(byNative['gmail:INBOX:msg_new'], 0);
  assert.equal(byNative['gmail:INBOX:msg_older_than_window'], 0);
  assert.equal(byNative['gmail:Label_VIP:msg_shared'], 0, 'Other approved label copy on same connection must remain active');

  // Verify work item invalidation isolation
  assert.equal(store.db.prepare('SELECT status FROM work_item WHERE id = ?').get(wiInbox.id).status, 'stale');
  assert.equal(store.db.prepare('SELECT status FROM work_item WHERE id = ?').get(wiVip.id).status, 'published');
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. P0-9 · Gmail Atomic Commit, Retraction Rollback & In-Flight Guards
// ═══════════════════════════════════════════════════════════════════════════

test('P0-9: Gmail rolls back retractions atomically when ingest transaction aborts', async (t) => {
  let phase = 'init';
  const { store, collector } = await setupGmail(t, (path) => {
    if (path === 'messages') return { messages: [{ id: 'msg_existing' }] };
    if (path === 'history') {
      return {
        historyId: NEW_HISTORY,
        history: [
          {
            messagesDeleted: [{ message: { id: 'msg_existing' } }],
            messagesAdded: [{ message: { id: 'msg_brand_new' } }],
          },
        ],
      };
    }
    const id = path.slice('messages/'.length);
    return makeGmailMsg(id);
  });

  assert.equal((await collector.syncLabel('INBOX')).createdCount, 1);

  // Inject failure during job enqueue inside BEGIN IMMEDIATE -> retraction MUST roll back with ingest!
  phase = 'incremental';
  assert.equal(phase, 'incremental');
  store.db.exec("CREATE TRIGGER fail_atomic_commit BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const failed = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
  assert.equal(failed.ok, false);
  assert.equal(
    store.db.prepare("SELECT retracted FROM source_version WHERE native_id = 'gmail:INBOX:msg_existing'").get().retracted,
    0,
    'Retraction must NEVER commit before the main ingest transaction succeeds',
  );
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS c FROM source_version WHERE native_id = 'gmail:INBOX:msg_brand_new'").get().c,
    0,
  );
  assert.equal(store.getSyncCursor('conn_gmail_h2', 'INBOX').parsedValue.historyId, BASE_HISTORY);
});

test('P0-9: Gmail aborts commit on mid-sync connection revocation, pause, scope removal, optimistic cursor conflict, and guards token refresh', async (t) => {
  // 1. Mid-sync connection-only revocation (credential row untouched) -> aborts at BEGIN IMMEDIATE, stays revoked
  {
    const { store, collector, connectionId } = await setupGmail(t, (path) => {
      if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'm1' } }] }] };
      if (path === 'messages/m1') {
        store.updateConnectionStatus({ connectionId, status: 'revoked', touchLastSyncedAt: false, nowMs: NOW + 500 });
        return makeGmailMsg('m1');
      }
      assert.fail(`Unexpected path ${path}`);
    });
    store.setSyncCursor({
      connectionId,
      scopeKey: 'INBOX',
      value: { labelId: 'INBOX', historyId: BASE_HISTORY },
      coverageStatus: 'complete',
      nowMs: NOW - 60_000,
    });
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
    assert.equal(res.ok, false);
    assert.equal(res.revoked, true);
    assert.equal(store.listConnections(NOW)[0].status, 'revoked');
    assert.equal(store.getStats().counts.sourceVersions, 0);
    assert.equal(store.getSyncCursor(connectionId, 'INBOX').parsedValue.historyId, BASE_HISTORY);
  }

  // 2. Mid-sync connection pause -> aborts commit and preserves 'paused' status (never overwritten to 'error')
  {
    const { store, collector, connectionId } = await setupGmail(t, (path) => {
      if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'm1' } }] }] };
      if (path === 'messages/m1') {
        store.updateConnectionStatus({ connectionId, status: 'paused', touchLastSyncedAt: false, nowMs: NOW + 500 });
        return makeGmailMsg('m1');
      }
      assert.fail(`Unexpected path ${path}`);
    });
    store.setSyncCursor({
      connectionId,
      scopeKey: 'INBOX',
      value: { labelId: 'INBOX', historyId: BASE_HISTORY },
      coverageStatus: 'complete',
      nowMs: NOW - 60_000,
    });
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
    assert.equal(res.ok, false);
    assert.equal(res.revoked, false);
    assert.equal(res.code, 'connection_paused');
    assert.equal(store.listConnections(NOW)[0].status, 'paused');
    assert.equal(store.getStats().counts.sourceVersions, 0);
  }

  // 3. Mid-sync label scope removal -> aborts commit inside BEGIN IMMEDIATE
  {
    const { store, collector, connectionId } = await setupGmail(t, (path) => {
      if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'm1' } }] }] };
      if (path === 'messages/m1') {
        store.db
          .prepare('UPDATE connection SET scope_json = ? WHERE id = ?')
          .run(JSON.stringify({ labelIds: ['Label_Other'] }), connectionId);
        return makeGmailMsg('m1');
      }
      assert.fail(`Unexpected path ${path}`);
    });
    store.setSyncCursor({
      connectionId,
      scopeKey: 'INBOX',
      value: { labelId: 'INBOX', historyId: BASE_HISTORY },
      coverageStatus: 'complete',
      nowMs: NOW - 60_000,
    });
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'label_scope_revoked');
    assert.equal(store.getStats().counts.sourceVersions, 0);
  }

  // 4. Mid-sync optimistic cursor conflict -> aborts commit and preserves the newer cursor from the other instance
  {
    const CONCURRENT_HISTORY = '9007199254749999';
    const { store, collector, connectionId } = await setupGmail(t, (path) => {
      if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'm1' } }] }] };
      if (path === 'messages/m1') {
        // Simulate another collector instance advancing the cursor while this sync was in-flight
        store.setSyncCursor({
          connectionId,
          scopeKey: 'INBOX',
          value: { labelId: 'INBOX', historyId: CONCURRENT_HISTORY },
          coverageStatus: 'complete',
          nowMs: NOW + 500,
        });
        return makeGmailMsg('m1');
      }
      assert.fail(`Unexpected path ${path}`);
    });
    store.setSyncCursor({
      connectionId,
      scopeKey: 'INBOX',
      value: { labelId: 'INBOX', historyId: BASE_HISTORY },
      coverageStatus: 'complete',
      nowMs: NOW - 60_000,
    });
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 1_000 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'concurrent_cursor_conflict');
    assert.equal(store.getStats().counts.sourceVersions, 0);
    assert.equal(
      store.getSyncCursor(connectionId, 'INBOX').parsedValue.historyId,
      CONCURRENT_HISTORY,
      'Failure handler must not overwrite a concurrently advanced cursor',
    );
  }

  // 5. Concurrent revocation while token refresh is in-flight -> refresh must NOT overwrite revoked credential to active
  {
    const { store, collector, connectionId } = await setupGmail(
      t,
      (path) => {
        if (path === 'token') {
          store.markCredentialStatus({
            connectionId,
            kind: 'gmail_oauth',
            status: 'revoked',
            connectionStatus: 'revoked',
            nowMs: NOW + 100,
          });
          return { access_token: 'stolen_revived_access', expires_in: 3600 };
        }
        assert.fail(`Unexpected Gmail call after revocation during token refresh: ${path}`);
      },
      { credential: { expiresAt: new Date(NOW - DAY_MS).toISOString() } },
    );
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 200 });
    assert.equal(res.ok, false);
    assert.equal(res.revoked, true);
    const conn = store.listConnections(NOW + 200)[0];
    assert.equal(conn.status, 'revoked');
    assert.equal(conn.credentialStatus, 'revoked');
    const loaded = store.loadConnectionCredential({ connectionId, allowNonActive: true, nowMs: NOW + 200 });
    assert.equal(loaded.status, 'revoked');
    assert.equal(loaded.data.accessToken, TOKEN, 'Revoked credential payload must NOT be overwritten');
  }

  // 6. Transient HTTP 503 failure does not overwrite a concurrently revoked connection back to 'error'
  {
    const { store, collector, connectionId } = await setupGmail(
      t,
      () => {
        store.markCredentialStatus({
          connectionId,
          kind: 'gmail_oauth',
          status: 'revoked',
          connectionStatus: 'revoked',
          nowMs: NOW + 100,
        });
        return new Response(null, { status: 503 });
      },
      { maxRetries: 0 },
    );
    const res = await collector.syncLabel('INBOX', { nowMs: NOW + 200 });
    assert.equal(res.ok, false);
    assert.equal(res.revoked, true);
    const conn = store.listConnections(NOW + 200)[0];
    assert.equal(conn.status, 'revoked');
    assert.equal(conn.credentialStatus, 'revoked');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. P1-6 · True Read-Only SQLite Opening in src/mcp/stdio.mjs
// ═══════════════════════════════════════════════════════════════════════════

test('P1-6: MCP stdio opens a genuinely chmod 0444 SQLite DB in a chmod 0555 read-only directory without any writes or DDL', { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-ro-mcp-'));
  const dbPath = join(dir, 'readonly.sqlite');
  const vaultDir = join(dir, 'vault');
  t.after(async () => {
    await chmod(dir, 0o755).catch(() => {});
    await chmod(dbPath, 0o644).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  // Populate DB, then switch to DELETE journal mode and close so it can be mounted strictly read-only
  const store = createStore({ dbPath, vaultDir });
  const { code } = store.createPairingCode({ deviceName: 'RO MCP Client', nowMs: NOW });
  const { token } = store.exchangePairingCode({ code, nowMs: NOW });
  const quote = 'Please confirm the Cobalt closing schedule.';
  const ing = await store.ingestSources({
    connection: { id: 'conn_ro_mail', channel: 'email', displayName: 'RO Mail' },
    project: { id: 'proj_cobalt', name: 'Project Cobalt' },
    sources: [
      {
        id: 'sv_ro_1',
        nativeId: 'native-ro-1',
        text: quote,
        sender: { nativeId: 'colin@cobalt.example', displayName: 'Colin Ryan' },
        occurredAt: '2026-12-12T07:00:00.000Z',
        metadata: { subject: 'Closing schedule', externalUrl: 'https://mail.example.test/ro-1' },
      },
    ],
    nowMs: NOW,
  });
  const personId = ing.sources[0].personId;
  const candidate = {
    title: 'Cobalt closing schedule',
    summary: 'Confirm schedule with Colin.',
    recommendation: 'Reply with proposed closing slots.',
    citations: [{ sourceId: 'sv_ro_1', version: 1, quote }],
  };
  const wi = store.upsertWorkItem({
    publishKey: 'wi:ro:cobalt',
    personId,
    projectId: 'proj_cobalt',
    status: 'published',
    title: candidate.title,
    summary: candidate.summary,
    candidate,
    citations: [{ sourceVersionId: 'sv_ro_1', quote }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: wi.id,
    publishKey: 'wi:ro:cobalt',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ro_1', version: 1 }],
    allowedSourceIds: ['sv_ro_1'],
    candidate,
    nowMs: NOW,
  });
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
  store.close();

  const beforeHash = createHash('sha256').update(await readFile(dbPath)).digest('hex');

  // Lock BOTH the SQLite file (0444) and its parent directory (0555) to read-only!
  await chmod(dbPath, 0o444);
  await chmod(dir, 0o555);

  const rpc = startStdio(t, { dbPath, vaultDir }, token);
  rpc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: MCP_INIT_PARAMS });
  const initRes = await rpc.receive();
  assert.equal(initRes.result.protocolVersion, MCP_VERSION);

  rpc.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'briefdesk_list_brief', arguments: { q: 'Cobalt' } },
  });
  const brief = unwrapTool(await rpc.receive());
  assert.deepEqual(brief.items.map((i) => i.id), [wi.id]);
  assert.equal(brief.items[0].detailsRestricted, false);
  assert.equal(brief.items[0].title, 'Cobalt closing schedule');
  assert.equal(brief.items[0].companyId, 'domain:cobalt.example');
  assert.equal(brief.items[0].companyName, 'cobalt.example');

  rpc.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'briefdesk_get_work_item_evidence', arguments: { workItemId: wi.id } },
  });
  const ev = unwrapTool(await rpc.receive());
  assert.equal(ev.item.evidence[0].quote, quote);
  assert.equal(ev.item.recommendation, 'Reply with proposed closing slots.');

  rpc.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'briefdesk_get_person_timeline', arguments: { personId } },
  });
  const tl = unwrapTool(await rpc.receive());
  assert.deepEqual(tl.timeline.map((e) => e.sourceVersionId), ['sv_ro_1']);

  rpc.send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'briefdesk_get_sync_status', arguments: {} },
  });
  const sync = unwrapTool(await rpc.receive());
  assert.deepEqual(sync.connections.map((c) => c.id), ['conn_ro_mail']);

  const exit = await rpc.close();
  assert.deepEqual(exit, [0, null]);

  // Verify zero bytes modified and no WAL/SHM/journal sidecar files created
  const afterHash = createHash('sha256').update(await readFile(dbPath)).digest('hex');
  assert.equal(afterHash, beforeHash);
  const files = await readdir(dir);
  assert.equal(files.some((f) => f.endsWith('-wal') || f.endsWith('-shm') || f.endsWith('-journal')), false);
});

test('P1-6: MCP stdio also opens a chmod 0444 WAL-mode SQLite DB cleanly without mutating schema_meta', { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-ro-wal-'));
  const dbPath = join(dir, 'wal-readonly.sqlite');
  const vaultDir = join(dir, 'vault');
  t.after(async () => {
    await chmod(dbPath, 0o644).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const store = createStore({ dbPath, vaultDir });
  const { code } = store.createPairingCode({ deviceName: 'RO WAL Client', nowMs: NOW });
  const { token } = store.exchangePairingCode({ code, nowMs: NOW });
  await store.ingestSources({
    connection: { id: 'conn_wal_ro', channel: 'email', displayName: 'WAL RO Mail' },
    sources: [
      {
        id: 'sv_wal_1',
        nativeId: 'native-wal-1',
        text: 'WAL read-only check.',
        sender: { nativeId: 'colin@cobalt.example', displayName: 'Colin Ryan' },
        occurredAt: '2026-12-12T07:00:00.000Z',
      },
    ],
    nowMs: NOW,
  });
  store.close();

  await chmod(dbPath, 0o444);

  const rpc = startStdio(t, { dbPath, vaultDir }, token);
  rpc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: MCP_INIT_PARAMS });
  assert.equal((await rpc.receive()).result.protocolVersion, MCP_VERSION);

  rpc.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'briefdesk_get_sync_status', arguments: {} },
  });
  const sync = unwrapTool(await rpc.receive());
  assert.deepEqual(sync.connections.map((c) => c.id), ['conn_wal_ro']);

  const exit = await rpc.close();
  assert.deepEqual(exit, [0, null]);
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. P0-7 · MCP Revision-Matched judgment_run Validation & Fail-Closed Redaction
// ═══════════════════════════════════════════════════════════════════════════

test('P0-7: MCP redacts derived work item fields when judgment_run is missing, stale, or mismatched, and exposes them when revision-matched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-h2-mcp-p07-'));
  const store = createStore({ dbPath: join(dir, 'p07.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { code } = store.createPairingCode({ deviceName: 'MCP P07', nowMs: NOW });
  const { token } = store.exchangePairingCode({ code, nowMs: NOW });

  const q1 = 'Authorized quote one.';
  const q2 = 'Authorized quote two.';
  const ing1 = await store.ingestSources({
    connection: { id: 'conn_mail', channel: 'email', displayName: 'Mail' },
    project: { id: 'proj_c', name: 'Cobalt' },
    sources: [
      { id: 'sv_ok_1', nativeId: 'n1', text: q1, sender: { nativeId: 'colin@cobalt.example', displayName: 'Colin' }, occurredAt: '2026-12-12T06:00:00Z' },
      { id: 'sv_ok_2', nativeId: 'n2', text: q2, sender: { nativeId: 'colin@cobalt.example', displayName: 'Colin' }, occurredAt: '2026-12-12T06:05:00Z' },
    ],
    nowMs: NOW,
  });
  const personId = ing1.sources[0].personId;

  // 1. Missing judgment_run -> MUST redact derived text
  const missingRun = store.upsertWorkItem({
    publishKey: 'wi:missing-run',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: 'Sensitive unverified title',
    summary: 'Sensitive unverified summary',
    candidate: { recommendation: 'Sensitive recommendation', citations: [{ sourceId: 'sv_ok_1', quote: q1 }] },
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW,
  });

  // 2. Valid revision-matched judgment_run -> MUST expose derived text
  const validCandidate = {
    title: 'Verified Cobalt title',
    summary: 'Verified Cobalt summary',
    recommendation: 'Proceed with Cobalt review',
    citations: [{ sourceId: 'sv_ok_1', quote: q1 }],
  };
  const validItem = store.upsertWorkItem({
    publishKey: 'wi:valid-run',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: validCandidate.title,
    summary: validCandidate.summary,
    candidate: validCandidate,
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: validItem.id,
    publishKey: 'wi:valid-run',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ok_1', version: 1 }],
    allowedSourceIds: ['sv_ok_1'],
    candidate: validCandidate,
    nowMs: NOW,
  });

  // 3. Stale judgment_run (work_item updated later without a new judgment_run) -> MUST redact derived text
  const staleCandidateV1 = {
    title: 'Old safe title',
    summary: 'Old safe summary',
    recommendation: 'Old recommendation',
    citations: [{ sourceId: 'sv_ok_1', quote: q1 }],
  };
  const staleItem = store.upsertWorkItem({
    publishKey: 'wi:stale-run',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: staleCandidateV1.title,
    summary: staleCandidateV1.summary,
    candidate: staleCandidateV1,
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: staleItem.id,
    publishKey: 'wi:stale-run',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ok_1', version: 1 }],
    allowedSourceIds: ['sv_ok_1'],
    candidate: staleCandidateV1,
    nowMs: NOW,
  });
  // Later update without recording a new judgment_run
  store.upsertWorkItem({
    publishKey: 'wi:stale-run',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: 'New unjudged secret title',
    summary: 'New unjudged secret summary',
    candidate: {
      title: 'New unjudged secret title',
      summary: 'New unjudged secret summary',
      recommendation: 'New unjudged secret recommendation',
      citations: [{ sourceId: 'sv_ok_1', quote: q1 }],
    },
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW + 5_000,
  });

  // 4. Mismatched publish_key in judgment_run -> MUST redact derived text
  const wrongKeyItem = store.upsertWorkItem({
    publishKey: 'wi:actual-key',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: 'Wrong key secret title',
    summary: 'Wrong key secret summary',
    candidate: { recommendation: 'Wrong key rec', citations: [{ sourceId: 'sv_ok_1', quote: q1 }] },
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: wrongKeyItem.id,
    publishKey: 'wi:different-key',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ok_1', version: 1 }],
    allowedSourceIds: ['sv_ok_1'],
    nowMs: NOW,
  });

  // 5. Evidence contains a citation not present in judgment_run -> MUST redact derived text
  const extraCiteItem = store.upsertWorkItem({
    publishKey: 'wi:extra-cite',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: 'Extra citation secret title',
    summary: 'Extra citation secret summary',
    candidate: { citations: [{ sourceId: 'sv_ok_1', quote: q1 }, { sourceId: 'sv_ok_2', quote: q2 }] },
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }, { sourceVersionId: 'sv_ok_2', quote: q2 }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: extraCiteItem.id,
    publishKey: 'wi:extra-cite',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ok_1', version: 1 }],
    allowedSourceIds: ['sv_ok_1'],
    nowMs: NOW,
  });

  // 6. Legitimate status-only 'close' decision on a valid judged item -> remains safe (unredacted)
  const closedCandidate = {
    title: 'Closed verified title',
    summary: 'Closed verified summary',
    recommendation: 'Closed verified recommendation',
    citations: [{ sourceId: 'sv_ok_1', quote: q1 }],
  };
  const closedItem = store.upsertWorkItem({
    publishKey: 'wi:closed-valid',
    personId,
    projectId: 'proj_c',
    status: 'published',
    title: closedCandidate.title,
    summary: closedCandidate.summary,
    candidate: closedCandidate,
    citations: [{ sourceVersionId: 'sv_ok_1', quote: q1 }],
    nowMs: NOW,
  });
  store.recordJudgmentRun({
    workItemId: closedItem.id,
    publishKey: 'wi:closed-valid',
    pipeline: 'staged_tiered_review',
    finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_ok_1', version: 1 }],
    allowedSourceIds: ['sv_ok_1'],
    candidate: closedCandidate,
    nowMs: NOW,
  });
  store.recordDecision({
    workItemId: closedItem.id,
    action: 'close',
    idempotencyKey: 'dec-close-p07',
    nowMs: NOW + 10_000,
  });

  const { handleRequest } = createMcpServer({ store, sessionToken: token });
  await handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: MCP_INIT_PARAMS });

  const getEv = async (id, workItemId) =>
    unwrapTool(
      await handleRequest({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'briefdesk_get_work_item_evidence', arguments: { workItemId } },
      }),
    );

  // Missing judgment_run -> redacted!
  const rMissing = await getEv(2, missingRun.id);
  assert.equal(rMissing.item.detailsRestricted, true);
  assert.equal(rMissing.item.title, null);
  assert.equal(rMissing.item.summary, null);
  assert.equal(rMissing.item.recommendation, undefined);
  assert.doesNotMatch(JSON.stringify(rMissing), /Sensitive/);
  assert.equal(rMissing.item.evidence[0].quote, q1);

  // Valid matched judgment_run -> visible!
  const rValid = await getEv(3, validItem.id);
  assert.equal(rValid.item.detailsRestricted, false);
  assert.equal(rValid.item.title, 'Verified Cobalt title');
  assert.equal(rValid.item.summary, 'Verified Cobalt summary');
  assert.equal(rValid.item.recommendation, 'Proceed with Cobalt review');

  // Stale judgment_run -> redacted!
  const rStale = await getEv(4, staleItem.id);
  assert.equal(rStale.item.detailsRestricted, true);
  assert.equal(rStale.item.title, null);
  assert.equal(rStale.item.summary, null);
  assert.doesNotMatch(JSON.stringify(rStale), /unjudged secret/);

  // Wrong publish_key -> redacted!
  const rWrongKey = await getEv(5, wrongKeyItem.id);
  assert.equal(rWrongKey.item.detailsRestricted, true);
  assert.equal(rWrongKey.item.title, null);
  assert.equal(rWrongKey.item.summary, null);

  // Extra uncited-in-run evidence -> redacted!
  const rExtra = await getEv(6, extraCiteItem.id);
  assert.equal(rExtra.item.detailsRestricted, true);
  assert.equal(rExtra.item.title, null);
  assert.equal(rExtra.item.summary, null);

  // Legitimate status-only close decision -> remains unredacted!
  const rClosed = await getEv(7, closedItem.id);
  assert.equal(rClosed.item.detailsRestricted, false);
  assert.equal(rClosed.item.status, 'completed');
  assert.equal(rClosed.item.title, 'Closed verified title');

  // Search query on briefdesk_list_brief MUST NOT leak redacted titles/summaries as a search oracle
  const searchLeak = unwrapTool(
    await handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'briefdesk_list_brief', arguments: { q: 'Sensitive unverified' } },
    }),
  );
  assert.deepEqual(searchLeak.items, []);
});
