import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGmailCollector } from '../src/collectors/gmail-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile, readRawBlob } from '../src/db/vault.mjs';

const NOW = Date.parse('2026-12-12T08:00:00.000Z');
const DAY_MS = 86_400_000;
const BASE_HISTORY = '9007199254740993';
const NEW_HISTORY = '9007199254740994';
const CONNECTION = 'conn_gmail_test';
const TOKEN = 'gmail_mock_access';
const REFRESH = 'gmail_mock_refresh';

const header = (name, value) => ({ name, value });
const body = (text, encoding = 'utf8') => {
  const bytes = Buffer.from(text, encoding);
  return { data: bytes.toString('base64url'), size: bytes.length };
};
const textPart = (text, mimeType = 'text/plain') => ({ mimeType, body: body(text) });

function message(id, overrides = {}) {
  return {
    id,
    threadId: 'thread_gmail',
    historyId: BASE_HISTORY,
    labelIds: ['INBOX', 'UNREAD'],
    internalDate: String(NOW - 60_000),
    payload: {
      ...textPart(`正文 ${id}`),
      headers: [header('From', 'Colin Ryan <colin@cobalt.example>'), header('Message-ID', `<${id}@cobalt.example>`)],
    },
    ...overrides,
  };
}

async function setup(t, fetchHandler, { config = {}, credential = {}, ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-gmail-'));
  const store = createStore({ dbPath: join(dir, 'test.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const connectionConfig = {
    id: CONNECTION, channel: 'gmail', tenantKey: 'tenant_cobalt',
    displayName: 'Google Workspace 邮箱', scope: { labelIds: ['INBOX'], lookbackDays: 7 },
    ...config,
  };
  if (credential !== null) {
    store.upsertConnectionConfig({
      ...connectionConfig,
      credential: {
        kind: 'gmail_oauth', clientId: 'google_client', clientSecret: 'google_secret',
        accessToken: TOKEN, refreshToken: REFRESH, expiresAt: new Date(NOW + DAY_MS).toISOString(),
        ...credential,
      },
      nowMs: NOW,
    });
  }

  const calls = [];
  const collector = createGmailCollector({
    store, connectionConfig, now: () => NOW,
    async fetchRequest(url, opts) {
      assert.equal(opts.redirect, 'error');
      assert.ok(opts.signal instanceof AbortSignal);
      const tokenRequest = url.href === 'https://oauth2.googleapis.com/token';
      const path = tokenRequest ? 'token' : url.pathname.replace(/^\/gmail\/v1\/users\/me\//, '');
      if (tokenRequest) {
        assert.equal(opts.method, 'POST');
        assert.match(opts.headers['Content-Type'], /^application\/x-www-form-urlencoded$/);
      } else {
        assert.equal(url.origin, 'https://gmail.googleapis.com');
        assert.ok(url.pathname.startsWith('/gmail/v1/users/me/'));
        assert.match(path, /^(history|messages(?:\/[a-zA-Z0-9_-]+)?)$/);
        assert.equal(opts.method, 'GET');
        assert.equal(opts.body, undefined);
        assert.match(opts.headers.Authorization, /^Bearer \S+$/);
      }
      calls.push({ path, url, opts });
      const response = await fetchHandler(path, url.searchParams, opts);
      if (response instanceof Response) return response;
      const fields = url.searchParams.get('fields');
      return Response.json(fields
        ? Object.fromEntries(fields.split(',').map((field) => [field, response[field]]))
        : response);
    },
    sleep: async () => assert.fail('unexpected retry'),
    ...options,
  });

  function seedCursor(historyId = BASE_HISTORY, labelId = 'INBOX') {
    store.setSyncCursor({
      connectionId: CONNECTION, scopeKey: labelId, value: { labelId, historyId },
      coverageStatus: 'complete', nowMs: NOW - 60_000,
    });
  }

  async function evidence(nativeId) {
    const row = store.db.prepare('SELECT * FROM source_version WHERE native_id = ? ORDER BY version DESC').get(nativeId);
    assert.ok(row, `no source row for ${nativeId}`);
    return { row, data: await readEvidenceFile(store.vaultDir, row.file_path, row.content_hash) };
  }

  return { store, collector, calls, seedCursor, evidence };
}

test('Gmail backfill refreshes credentials, retries throttling, and commits independent approved label cursors', async (t) => {
  const waited = [];
  const folderQueries = [];
  let inboxFirstPageAttempts = 0;
  const msg1 = message('msg_1', { labelIds: ['INBOX', 'Label_Private', 'UNREAD'] });
  const msg2 = message('msg_2', { historyId: '9007199254740999' });
  const project = message('project', { labelIds: ['Label_42'], historyId: '9007199254741000' });
  const messages = { msg_1: msg1, msg_2: msg2, project };
  const { store, collector, calls, evidence } = await setup(t, (path, params, opts) => {
    if (path === 'token') {
      const form = new URLSearchParams(opts.body);
      assert.deepEqual(Object.fromEntries(form), {
        grant_type: 'refresh_token', refresh_token: REFRESH, client_id: 'google_client', client_secret: 'google_secret',
      });
      return { access_token: 'gmail_fresh_access', refresh_token: 'gmail_rotated_refresh', expires_in: 3600 };
    }
    assert.equal(opts.headers.Authorization, 'Bearer gmail_fresh_access');
    if (path === 'messages') {
      assert.equal(params.get('q'), `after:${(NOW - 7 * DAY_MS) / 1_000 - 1}`);
      assert.equal(params.get('maxResults'), '2');
      const labelIds = params.getAll('labelIds');
      folderQueries.push(labelIds);
      if (labelIds[0] === 'Label_42') return { messages: [{ id: 'project' }] };
      assert.deepEqual(labelIds, ['INBOX']);
      if (params.has('pageToken')) {
        assert.equal(params.get('pageToken'), 'page+/=2');
        return { messages: [{ id: 'msg_2' }, { id: 'msg_1' }] };
      }
      inboxFirstPageAttempts += 1;
      if (inboxFirstPageAttempts === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '0.07' } });
      if (inboxFirstPageAttempts === 2) return new Response(null, { status: 503 });
      return {
        messages: [{ id: inboxFirstPageAttempts === 3 ? 'msg_1' : 'msg_2' }],
        nextPageToken: 'page+/=2',
      };
    }
    assert.equal(params.get('format'), 'full');
    return messages[path.slice('messages/'.length)];
  }, {
    config: { labelIds: ['INBOX', { id: 'Label_42', scopeKey: 'cobalt', projectId: 'prj_cobalt', projectName: 'Cobalt', allowedScope: 'mail_cobalt' }], pageSize: 2 },
    credential: { expiresAt: new Date(NOW - DAY_MS).toISOString() },
    baseRetryMs: 10,
    sleep: async (ms) => { waited.push(ms); },
  });

  const [inbox, labelled] = await collector.syncAll();
  assert.equal(inbox.ok, true);
  assert.equal(inbox.coverageStatus, 'complete');
  assert.equal(inbox.pagesFetched, 2);
  assert.equal(inbox.createdCount, 2);
  assert.equal(inbox.historyId, BASE_HISTORY);
  assert.equal(labelled.historyId, project.historyId);
  assert.equal(labelled.createdCount, 1);
  assert.equal(store.getSyncCursor(CONNECTION, 'INBOX').parsedValue.historyId, BASE_HISTORY);
  assert.equal(store.getSyncCursor(CONNECTION, 'cobalt').parsedValue.historyId, project.historyId);
  assert.equal(store.getStats().counts.sourceVersions, 3);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM job_queue').get().count, 2);
  assert.deepEqual(waited, [70, 20]);
  assert.equal(calls.filter(({ path }) => path === 'token').length, 1);
  assert.ok(folderQueries.every((labelIds) => labelIds.length === 1));
  const probe = calls.findIndex(({ path, url }) => path === 'messages/msg_1' && url.searchParams.has('fields'));
  assert.ok(probe >= 0);
  assert.equal(calls[probe + 1].path, 'messages');
  assert.equal(calls[probe + 1].url.searchParams.has('pageToken'), false);

  const saved = store.loadConnectionCredential({ connectionId: CONNECTION, nowMs: NOW });
  assert.equal(saved.data.accessToken, 'gmail_fresh_access');
  assert.equal(saved.data.refreshToken, 'gmail_rotated_refresh');
  assert.equal(saved.data.clientSecret, 'google_secret');
  assert.equal(saved.expiresAt, new Date(NOW + 3600 * 1000).toISOString());
  const encrypted = store.db.prepare('SELECT ciphertext_b64, iv_b64, tag_b64 FROM credential').get();
  const encryptedBytes = Buffer.from(encrypted.ciphertext_b64, 'base64');
  assert.ok(encrypted.iv_b64 && encrypted.tag_b64);
  assert.equal(encryptedBytes.includes(Buffer.from('gmail_fresh_access')), false);

  const labelledEvidence = await evidence('gmail:Label_42:project');
  assert.equal(labelledEvidence.row.project_id, 'prj_cobalt');
  assert.equal(labelledEvidence.row.allowed_scope, 'mail_cobalt');
  const inboxEvidence = await evidence('gmail:INBOX:msg_1');
  assert.equal(inboxEvidence.row.channel, 'email');
  assert.deepEqual(inboxEvidence.data.metadata.labelIds, ['INBOX', 'UNREAD']);
  assert.equal(inboxEvidence.data.metadata.isRead, false);

  const before = calls.length;
  await assert.rejects(collector.syncLabel({ id: 'Label_Private' }), /approved scope/);
  assert.equal(calls.length, before);
});

test('Gmail decodes nested base64url MIME and persists thread clues, attachment gaps, and R4–R6 identities', async (t) => {
  const delegate = message('delegate', {
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        header('From', '"Colin Ryan" <C.Olin+Cobalt@Gmail.com>'),
        header('SENDER', 'Assistant <assistant@cobalt.example>'),
        header('Reply-To', 'project@cobalt.example'),
        header('To', 'Andy <andy@cobalt.example>'),
        header('Cc', 'Ava <ava@cobalt.example>'),
        header('Subject', '=?UTF-8?B?5p2h5qy+?='),
        header('Message-ID', '<GMAIL-1@Example>'),
        header('In-Reply-To', '<ROOT@Example>'),
        header('References', '<ROOT@Example>\r\n <Middle@Example>'),
        header('REFERENCES', '<root@example>'),
      ],
      parts: [
        { mimeType: 'multipart/alternative', parts: [textPart('<p>HTML 副本</p>', 'text/html'), textPart('请审阅 💼\r\n完整正文。')] },
        { partId: '2', mimeType: 'application/pdf', filename: '条款.pdf', body: { attachmentId: 'pdf_1', size: 1024 } },
        { partId: '3', mimeType: 'image/png', headers: [header('Content-ID', '<image>')], body: body('inline image bytes') },
        { partId: '4', mimeType: 'text/plain', headers: [header('Content-Disposition', 'attachment; filename="note.txt"')], body: body('private attachment text') },
      ],
    },
  });
  assert.match(delegate.payload.parts[0].parts[1].body.data, /[-_]/);
  const shared = message('shared', {
    payload: {
      mimeType: 'multipart/alternative',
      headers: [header('From', 'IR Team <IR@cobalt.example>')],
      parts: [
        { mimeType: 'text/plain', body: { attachmentId: 'external_body_1', size: 2048 } },
        {
          mimeType: 'text/html', headers: [header('Content-Type', 'text/html; charset="ISO-8859-1"')],
          body: body('<style>.hidden {}</style><p>Réunion &amp; suite</p><br><p>Vendredi</p>', 'latin1'),
        },
      ],
    },
  });
  const bot = message('bot', { payload: { ...textPart('通知'), headers: [header('From', 'Alerts <noreply@cobalt.example>')] } });
  const messages = { delegate, shared, bot };
  const { store, collector, seedCursor, evidence } = await setup(t, (path) => {
    if (path === 'history') return {
      historyId: NEW_HISTORY,
      history: [{ messagesAdded: Object.keys(messages).map((id) => ({ message: { id } })) }],
    };
    return messages[path.slice('messages/'.length)];
  });
  seedCursor();
  const sync = await collector.syncLabel('INBOX');
  assert.equal(sync.createdCount, 3);
  assert.equal(sync.coverageStatus, 'complete');

  const { row, data } = await evidence('gmail:INBOX:delegate');
  assert.equal(row.occurred_at, new Date(Number(delegate.internalDate)).toISOString());
  assert.equal(data.metadata.subject, '条款');
  assert.equal(data.text, '请审阅 💼\n完整正文。');
  assert.equal(data.metadata.threadId, 'thread_gmail');
  assert.equal(data.metadata.messageId, '<GMAIL-1@Example>');
  assert.equal(data.metadata.isDelegated, true);
  assert.deepEqual(data.metadata.to, [{ name: 'Andy', address: 'andy@cobalt.example' }]);
  assert.deepEqual(data.metadata.cc, [{ name: 'Ava', address: 'ava@cobalt.example' }]);
  assert.deepEqual(data.metadata.attachments.map(({ filename, isInline, status }) => ({ filename, isInline, status })), [
    { filename: '条款.pdf', isInline: false, status: 'unparsed' },
    { filename: 'attachment-3', isInline: true, status: 'unparsed' },
    { filename: 'note.txt', isInline: false, status: 'unparsed' },
  ]);
  assert.equal(data.metadata.hasUnparsedAttachments, true);
  assert.ok(data.metadata.coverageGaps.some((gap) => gap.includes('条款.pdf')));
  const { relativePath, contentHash } = data.metadata.rawGmailJson;
  const raw = JSON.parse(await readRawBlob(store.vaultDir, relativePath, contentHash));
  assert.equal(raw.id, 'delegate');
  assert.deepEqual(raw.payload.parts[0], delegate.payload.parts[0]);
  assert.equal(raw.payload.parts[2].body.data, undefined);
  assert.equal(raw.payload.parts[3].body.data, undefined);

  const [clue] = store.findEmailCluesByMessageId(CONNECTION, 'gmail-1@example');
  assert.equal(clue.in_reply_to, 'root@example');
  assert.deepEqual(clue.references, ['<ROOT@Example>', '<Middle@Example>']);
  assert.equal(clue.from_address, 'colin@gmail.com');
  assert.equal(clue.sender_address, 'assistant@cobalt.example');
  assert.equal(clue.hasUnparsedAttachments, true);
  for (const [nativeId, kind] of [['ir@cobalt.example', 'shared'], ['noreply@cobalt.example', 'bot']]) {
    const identity = store.db.prepare('SELECT * FROM identity WHERE native_id = ?').get(nativeId);
    assert.equal(identity.kind, kind);
    assert.equal(identity.tenant_key, 'tenant_cobalt');
    assert.equal(store.db.prepare('SELECT person_id FROM identity_link WHERE identity_id = ?').get(identity.id), undefined);
  }
  const person = (nativeId) => store.db.prepare('SELECT l.person_id FROM identity_link l JOIN identity i ON l.identity_id = i.id WHERE i.native_id = ?').get(nativeId).person_id;
  assert.notEqual(person('colin@gmail.com'), person('assistant@cobalt.example'));
  assert.equal(store.mergePeople({ targetPersonId: person('colin@gmail.com'), sourcePersonId: person('assistant@cobalt.example') }).error, 'identity_conflict');
  const attrs = store.db.prepare('SELECT type, raw_value, authority FROM identity_attr WHERE identity_id = ? ORDER BY type').all(row.sender_identity_id);
  assert.deepEqual(attrs.map((a) => [a.type, a.raw_value, a.authority]), [
    ['email', 'C.Olin+Cobalt@Gmail.com', 'observed'], ['name', 'Colin Ryan', 'observed'], ['reply_to', 'project@cobalt.example', 'observed'],
  ]);
  const html = (await evidence('gmail:INBOX:shared')).data;
  assert.equal(html.text, 'Réunion & suite\n\nVendredi');
  assert.equal(html.metadata.bodyContentType, 'text/html');
  assert.ok(html.metadata.coverageGaps.some((gap) => gap.includes('正文 MIME 部件不可用')));
});

test('Gmail history paginates, deduplicates, honors label changes and retains decimal history IDs', async (t) => {
  let round = 0;
  const { store, collector, calls } = await setup(t, (path, params) => {
    if (path === 'messages') return { messages: ['old', 'remove', 'delete'].map((id) => ({ id })) };
    if (path === 'history') {
      assert.equal(params.get('labelId'), 'INBOX');
      assert.equal(params.get('startHistoryId'), round === 1 ? BASE_HISTORY : NEW_HISTORY);
      if (round === 2) return { historyId: '9007199254740995' };
      if (!params.has('pageToken')) return {
        historyId: '9007199254741000', nextPageToken: 'h2',
        history: [{
          messages: [{ id: 'generic_duplicate' }],
          messagesAdded: [{ message: { id: 'old' } }, { message: { id: 'outside', labelIds: ['Label_99'] } }],
          labelsAdded: [{ message: { id: 'new_label' }, labelIds: ['INBOX'] }, { message: { id: 'read_only_change' }, labelIds: ['UNREAD'] }],
          messagesDeleted: [{ message: { id: 'delete' } }],
        }],
      };
      assert.equal(params.get('pageToken'), 'h2');
      return { historyId: NEW_HISTORY, history: [{
        messagesAdded: [{ message: { id: 'new_label' } }, { message: { id: 'raced' } }],
        labelsRemoved: [{ message: { id: 'remove' }, labelIds: ['INBOX'] }],
      }] };
    }
    const id = path.slice('messages/'.length);
    if (id === 'raced') return message(id, { labelIds: undefined });
    assert.ok(['old', 'remove', 'delete', 'new_label'].includes(id), `Unexpected detail request for ${id}`);
    return message(id);
  });

  assert.equal((await collector.syncLabel('INBOX')).createdCount, 3);
  const initialCalls = calls.length;
  round = 1;
  const incremental = await collector.syncLabel('INBOX');
  assert.equal(incremental.historyId, NEW_HISTORY);
  assert.equal(incremental.pagesFetched, 2);
  assert.equal(incremental.createdCount, 1);
  assert.equal(incremental.deduplicatedCount, 1);
  assert.equal(incremental.retractedCount, 2);
  assert.deepEqual(calls.slice(initialCalls).map(({ path }) => path), ['history', 'history', 'messages/old', 'messages/new_label', 'messages/raced']);
  assert.equal(store.getStats().counts.sourceVersions, 4);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM source_version WHERE retracted = 1').get().count, 2);

  round = 2;
  const empty = await collector.syncLabel('INBOX');
  assert.equal(empty.ok, true);
  assert.equal(empty.historyId, '9007199254740995');
  assert.equal(empty.fetchedCount, 0);
});

test('Gmail expired history rescans the approved window, preserves its gap, and recovers after a failed rescan', async (t) => {
  const sinceMs = NOW - 3 * DAY_MS;
  let phase = 'interrupted';
  const { store, collector, calls, seedCursor } = await setup(t, (path, params) => {
    if (path === 'history') {
      assert.equal(params.get('labelId'), 'INBOX');
      if (phase === 'incremental') {
        assert.equal(params.get('startHistoryId'), NEW_HISTORY);
        return { historyId: '9007199254740995' };
      }
      assert.equal(params.get('startHistoryId'), BASE_HISTORY);
      if (!params.has('pageToken')) return { historyId: BASE_HISTORY, nextPageToken: 'expired', history: [{ messagesAdded: [{ message: { id: 'discard' } }] }] };
      return new Response(null, { status: 404 });
    }
    if (path === 'messages') {
      assert.deepEqual(params.getAll('labelIds'), ['INBOX']);
      assert.equal(params.get('q'), `after:${sinceMs / 1_000 - 1}`);
      if (!params.has('pageToken')) return { messages: [{ id: 'boundary' }], nextPageToken: 'rescan2' };
      return phase === 'interrupted'
        ? new Response(null, { status: 503 })
        : { messages: [{ id: 'old' }, { id: 'out_of_scope' }] };
    }
    if (path === 'messages/boundary') return message('boundary', { historyId: NEW_HISTORY, internalDate: String(sinceMs) });
    if (path === 'messages/old') {
      assert.ok(params.has('fields'), 'old mail must be excluded before fetching the MIME payload');
      return message('old', { internalDate: String(sinceMs - 1) });
    }
    assert.equal(path, 'messages/out_of_scope');
    assert.ok(params.has('fields'), 'mail outside the label must be excluded before fetching the MIME payload');
    return message('out_of_scope', { labelIds: ['Label_99'] });
  }, { config: { lookbackDays: 3 }, maxRetries: 0 });
  seedCursor();

  const failed = await collector.syncLabel('INBOX');
  assert.equal(failed.ok, false);
  assert.equal(failed.mode, 'rescan');
  assert.equal(failed.coverageStatus, 'partial');
  assert.equal(store.getSyncCursor(CONNECTION, 'INBOX').parsedValue.historyId, BASE_HISTORY);
  assert.equal(store.getStats().counts.sourceVersions, 0);

  phase = 'recovered';
  const recovered = await collector.syncLabel('INBOX');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.createdCount, 1);
  assert.equal(recovered.historyId, NEW_HISTORY);
  assert.equal(recovered.backfillSince, new Date(sinceMs).toISOString());
  assert.equal(recovered.coverageStatus, 'partial');
  assert.equal(recovered.historyGap.expiredHistoryId, BASE_HISTORY);
  assert.ok(recovered.coverageGaps.includes('gmail_history_expired'));
  assert.ok(calls.every(({ path }) => path !== 'messages/discard'));
  assert.equal(store.db.prepare('SELECT native_id FROM source_version').get().native_id, 'gmail:INBOX:boundary');

  phase = 'incremental';
  assert.equal((await collector.syncLabel('INBOX')).coverageStatus, 'partial');
  const cursor = store.getSyncCursor(CONNECTION, 'INBOX');
  assert.equal(cursor.coverageStatus, 'partial');
  assert.equal(cursor.parsedValue.historyId, '9007199254740995');
  assert.equal(cursor.parsedValue.historyGap.expiredHistoryId, BASE_HISTORY);
});

test('Gmail empty approved label backfills without acquiring a cursor from outside the label', async (t) => {
  let empty = true;
  const { collector, calls, store } = await setup(t, (path, params) => {
    if (path === 'messages') {
      assert.deepEqual(params.getAll('labelIds'), ['INBOX']);
      return empty ? { resultSizeEstimate: 0 } : { messages: [{ id: 'first' }] };
    }
    assert.equal(path, 'messages/first');
    return message('first');
  }, { credential: null, config: { auth: { kind: 'gmail_oauth', accessToken: TOKEN } } });

  const emptySync = await collector.syncLabel('INBOX');
  assert.equal(emptySync.ok, true);
  assert.equal(emptySync.historyId, null);
  assert.deepEqual(calls.map(({ path }) => path), ['messages']);
  assert.equal(store.getSyncCursor(CONNECTION, 'INBOX').parsedValue.historyId, null);
  assert.equal(store.loadConnectionCredential({ connectionId: CONNECTION, nowMs: NOW }).data.accessToken, TOKEN);

  empty = false;
  const initial = await collector.syncLabel('INBOX');
  assert.equal(initial.historyId, BASE_HISTORY);
  assert.equal(initial.createdCount, 1);
  assert.throws(() => createGmailCollector({ store, connectionConfig: { id: 'unapproved' } }), /approved Gmail labels/);
  assert.throws(() => createGmailCollector({ store, connectionConfig: { id: 'duplicate', labelIds: ['INBOX', 'INBOX'] } }), /Duplicate/);
});

test('Gmail interrupted or looping pagination preserves the checkpoint and commits no partial evidence', async (t) => {
  let phase = 'first_page_failed';
  let attempts = 0;
  const waits = [];
  const { store, collector, seedCursor, calls } = await setup(t, (path, params) => {
    assert.equal(path, 'history');
    assert.equal(params.get('startHistoryId'), BASE_HISTORY);
    if (phase === 'first_page_failed') return new Response(null, { status: 502 });
    if (params.has('pageToken') && phase === 'second_page_failed') {
      attempts += 1;
      return new Response(null, { status: 503 });
    }
    if (params.has('pageToken') && phase === 'missing_checkpoint') return {};
    return { history: [{ messagesAdded: [{ message: { id: 'not_committed' } }] }], nextPageToken: 'p2', historyId: NEW_HISTORY };
  }, { maxRetries: 2, baseRetryMs: 4, maxRetryMs: 7, sleep: async (ms) => { waits.push(ms); } });
  seedCursor();

  const failed = await collector.syncLabel('INBOX');
  assert.equal(failed.coverageStatus, 'gap');
  assert.equal(failed.pagesFetched, 0);

  phase = 'second_page_failed';
  const partial = await collector.syncLabel('INBOX');
  assert.equal(partial.ok, false);
  assert.equal(partial.pagesFetched, 1);
  assert.equal(partial.coverageStatus, 'partial');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [4, 7, 4, 7]);

  phase = 'loop';
  assert.match((await collector.syncLabel('INBOX')).error, /invalid_or_repeated_page_token/);
  phase = 'missing_checkpoint';
  assert.match((await collector.syncLabel('INBOX')).error, /invalid_history_id/);
  const cursor = store.getSyncCursor(CONNECTION, 'INBOX');
  assert.equal(cursor.parsedValue.historyId, BASE_HISTORY);
  assert.equal(cursor.coverageStatus, 'partial');
  assert.equal(store.listConnections(NOW)[0].lastSyncedAt, new Date(NOW - 60_000).toISOString());
  assert.equal(store.getStats().counts.sourceVersions, 0);
  assert.ok(calls.every(({ path }) => path === 'history'));
});

test('Gmail handles HTTP-date Retry-After and renews once on a stale access token', async (t) => {
  let callsWithNewToken = 0;
  const waits = [];
  const { store, collector, calls, seedCursor } = await setup(t, (path, params, opts) => {
    if (path === 'token') return { access_token: 'reactive_renewal', expires_in: 3600 };
    assert.equal(path, 'history');
    if (opts.headers.Authorization === `Bearer ${TOKEN}`) return new Response(null, { status: 401 });
    assert.equal(opts.headers.Authorization, 'Bearer reactive_renewal');
    callsWithNewToken += 1;
    if (callsWithNewToken === 1) return new Response(null, { status: 429, headers: { 'Retry-After': new Date(NOW + 2000).toUTCString() } });
    return { historyId: NEW_HISTORY };
  }, { sleep: async (ms) => { waits.push(ms); } });
  seedCursor();
  assert.equal((await collector.syncLabel('INBOX')).historyId, NEW_HISTORY);
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(calls.map(({ path }) => path), ['history', 'token', 'history', 'history']);
  const saved = store.loadConnectionCredential({ connectionId: CONNECTION, nowMs: NOW });
  assert.equal(saved.data.refreshToken, REFRESH);
  assert.equal(saved.data.accessToken, 'reactive_renewal');
});

for (const { name, status, expectedTokenCalls, errorCode } of [
  { name: 'invalid_grant', status: 401, expectedTokenCalls: 1, errorCode: 'invalid_grant' },
  { name: 'persistent 401', status: 401, expectedTokenCalls: 1, errorCode: 'http_401' },
  { name: '403', status: 403, expectedTokenCalls: 0, errorCode: 'http_403' },
]) {
  test(`Gmail ${name} revokes connection and credential, retains historyId, and records a gap`, async (t) => {
    const { store, collector, calls, seedCursor } = await setup(t, (path) => {
      if (path === 'token') {
        if (name === 'invalid_grant') return Response.json({ error: 'invalid_grant', error_description: REFRESH }, { status: 400 });
        return { access_token: 'rejected_again', expires_in: 3600 };
      }
      assert.equal(path, 'history');
      return Response.json({ error: { message: `secret token: ${TOKEN}` } }, { status });
    });
    seedCursor();

    const result = await collector.syncLabel('INBOX');
    assert.equal(result.revoked, true);
    assert.equal(result.coverageStatus, 'gap');
    assert.equal(result.historyId, BASE_HISTORY);
    assert.ok(result.coverageGaps.includes(errorCode));
    assert.ok(!JSON.stringify(result).includes(TOKEN) && !JSON.stringify(result).includes(REFRESH));
    const connection = store.listConnections(NOW)[0];
    assert.equal(connection.status, 'revoked');
    assert.equal(connection.credentialStatus, 'revoked');
    assert.equal(connection.coverageStatus, 'gap');
    assert.equal(connection.cursors[0].parsedCursor.historyId, BASE_HISTORY);
    assert.equal(calls.filter(({ path }) => path === 'token').length, expectedTokenCalls);
    const attempts = calls.length;
    assert.equal((await collector.syncLabel('INBOX')).revoked, true);
    assert.equal(calls.length, attempts);
  });
}

test('Gmail detail 404 records a coverage gap without treating history as expired', async (t) => {
  const { collector, seedCursor, calls } = await setup(t, (path) => {
    if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messages: [{ id: 'vanished' }] }] };
    assert.equal(path, 'messages/vanished');
    return new Response(null, { status: 404 });
  });
  seedCursor();

  const result = await collector.syncLabel('INBOX');
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'incremental');
  assert.equal(result.historyId, NEW_HISTORY);
  assert.equal(result.coverageStatus, 'partial');
  assert.deepEqual(result.coverageGaps, ['gmail_message_unavailable']);
  assert.deepEqual(calls.map(({ path }) => path), ['history', 'messages/vanished']);
});

test('Gmail rolls back SQLite evidence, job, and checkpoint together, then serializes concurrent retries', async (t) => {
  const { store, collector, seedCursor, calls } = await setup(t, (path, params) => {
    if (path === 'history') {
      if (params.get('startHistoryId') === NEW_HISTORY) return { historyId: NEW_HISTORY };
      assert.equal(params.get('startHistoryId'), BASE_HISTORY);
      return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'saved_on_retry' } }] }] };
    }
    assert.equal(path, 'messages/saved_on_retry');
    return message('saved_on_retry');
  });
  seedCursor();
  store.db.exec("CREATE TRIGGER fail_enqueue BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'injected enqueue failure'); END");
  const failed = await collector.syncLabel('INBOX');
  assert.equal(failed.ok, false);
  assert.equal(failed.coverageStatus, 'partial');
  assert.equal(store.getSyncCursor(CONNECTION, 'INBOX').parsedValue.historyId, BASE_HISTORY);
  assert.equal(store.getStats().counts.sourceVersions, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM identity').get().count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM job_queue').get().count, 0);

  store.db.exec('DROP TRIGGER fail_enqueue');
  const [retry, [after]] = await Promise.all([collector.syncLabel('INBOX'), collector.syncAll()]);
  assert.equal(retry.createdCount, 1);
  assert.equal(retry.historyId, NEW_HISTORY);
  assert.equal(after.fetchedCount, 0);
  const starts = calls.filter(({ path }) => path === 'history').map(({ url }) => url.searchParams.get('startHistoryId'));
  assert.deepEqual(starts, [BASE_HISTORY, BASE_HISTORY, NEW_HISTORY]);
  assert.equal(store.getStats().counts.sourceVersions, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM job_queue').get().count, 1);
});

test('Gmail aborts the SQLite commit if authorization is revoked after fetching', async (t) => {
  const { store, collector, seedCursor } = await setup(t, (path) => {
    if (path === 'history') return { historyId: NEW_HISTORY, history: [{ messagesAdded: [{ message: { id: 'revoked' } }] }] };
    assert.equal(path, 'messages/revoked');
    return message('revoked');
  });
  seedCursor();

  const ingest = store.ingestSources;
  store.ingestSources = (params) => {
    store.markCredentialStatus({
      connectionId: CONNECTION, kind: 'gmail_oauth', status: 'revoked', connectionStatus: 'revoked', nowMs: NOW,
    });
    return ingest(params);
  };

  const result = await collector.syncLabel('INBOX');
  assert.equal(result.ok, false);
  assert.equal(result.revoked, true);
  assert.equal(result.coverageStatus, 'gap');
  assert.equal(store.getSyncCursor(CONNECTION, 'INBOX').parsedValue.historyId, BASE_HISTORY);
  assert.equal(store.listConnections(NOW)[0].status, 'revoked');
  assert.equal(store.getStats().counts.sourceVersions, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM job_queue').get().count, 0);
});
