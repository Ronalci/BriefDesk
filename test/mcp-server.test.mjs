import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/db/store.mjs';
import { createMcpServer, createReadOnlyStore } from '../src/mcp/server.mjs';

const VERSION = '2025-11-25';
const INIT_PARAMS = { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const SENDER = { nativeId: 'colin@example.test', displayName: 'Colin Ryan' };
const VISIBLE_QUOTE = 'Please send the Cobalt proposal.';
const TOOL_NAMES = [
  'briefdesk_list_brief',
  'briefdesk_get_work_item_evidence',
  'briefdesk_get_person_timeline',
  'briefdesk_get_sync_status',
];

function request(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

function call(id, name, args = {}) {
  return request(id, 'tools/call', { name, arguments: args });
}

function data(response) {
  assert.equal(response.error, undefined, JSON.stringify(response));
  assert.equal(response.result.isError, undefined, JSON.stringify(response));
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
  return response.result.structuredContent;
}

async function createFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-mcp-'));
  const dbPath = join(dir, 'instance.sqlite');
  const vaultDir = join(dir, 'vault');
  const store = createStore({ dbPath, vaultDir });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const nowMs = Date.parse('2026-12-01T00:00:00Z');
  const { code } = store.createPairingCode({ deviceName: 'MCP client', nowMs });
  const { token, session } = store.exchangePairingCode({ code, nowMs });
  const paths = { dbPath, vaultDir };

  async function ingest({
    id, text, connectionId = 'mail', occurredAt = '2026-12-02T12:00:00Z', sender = SENDER, ...properties
  }) {
    const result = await store.ingestSources({
      connection: { id: connectionId, channel: 'email', displayName: `Connection ${connectionId}` },
      project: { id: 'cobalt', name: 'Project Cobalt' },
      sources: [{ id, text, nativeId: `native-${id}`, sender, occurredAt, ...properties }],
    });
    return result.sources[0].personId;
  }

  function addWorkItem({
    id, personId, projectId = 'cobalt', title, summary, status = 'published', citations, candidate, recordRun = true,
  }) {
    const resolvedCandidate = {
      title,
      summary,
      ...(candidate ?? { recommendation: 'Prepare the revised Cobalt proposal.' }),
      citations: citations.map(([sourceId, quote]) => ({ sourceId, quote })),
    };
    const item = store.upsertWorkItem({
      publishKey: id,
      personId,
      projectId,
      title,
      summary,
      status,
      candidate: resolvedCandidate,
      citations: citations.map(([sourceVersionId, quote]) => ({ sourceVersionId, quote })),
    });
    if (recordRun) {
      const uniqueIds = [...new Set(citations.map(([sourceVersionId]) => sourceVersionId))];
      store.recordJudgmentRun({
        workItemId: item.id,
        publishKey: id,
        pipeline: 'staged_tiered_review',
        finalStatus: status,
        evidenceVersions: uniqueIds.map((svId) => ({ id: svId })),
        allowedSourceIds: uniqueIds,
        candidate: resolvedCandidate,
      });
    }
    return item.id;
  }

  return { store, paths, token, session, ingest, addWorkItem };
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
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  child.stderr.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return {
    send(message) {
      child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    },
    async receive() {
      const line = await lines.next();
      assert.equal(line.done, false, 'stdio closed before returning a JSON-RPC response');
      return JSON.parse(line.value);
    },
    async close() {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

test('stdio performs the MCP lifecycle and exposes four read-only queries', { timeout: 10_000 }, async (t) => {
  const { store, paths, token, session, ingest, addWorkItem } = await createFixture(t);
  const personId = await ingest({
    id: 'sv_new', text: `${VISIBLE_QUOTE}\nThank you.`, occurredAt: '2026-12-03T05:00:00-08:00',
    metadata: { subject: 'Cobalt proposal', externalUrl: 'https://mail.example.test/cobalt', apiKey: 'vault-secret' },
  });
  await ingest({ id: 'sv_old', text: 'Thanks for the review.', occurredAt: '2026-12-03T12:00:00+08:00' });
  const workItemId = addWorkItem({
    id: 'pending', personId, title: 'Cobalt follow-up', summary: 'Send the revised proposal.',
    citations: [['sv_new', VISIBLE_QUOTE]],
  });
  addWorkItem({
    id: 'completed', personId, title: 'Cobalt review', summary: 'Review completed.', status: 'completed',
    citations: [['sv_old', 'Thanks for the review.']],
  });
  store.setSyncCursor({ connectionId: 'mail', scopeKey: 'Inbox', value: 'private-cursor', coverageStatus: 'gap' });
  const rpc = startStdio(t, paths, token);

  rpc.send('{invalid');
  assert.equal((await rpc.receive()).error.code, -32700);
  rpc.send(request('ping-before-init', 'ping'));
  assert.deepEqual(await rpc.receive(), { jsonrpc: '2.0', id: 'ping-before-init', result: {} });

  rpc.send(request(1, 'initialize', INIT_PARAMS));
  const initialized = await rpc.receive();
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.protocolVersion, VERSION);
  assert.deepEqual(initialized.result.capabilities, { tools: { listChanged: false } });
  rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  rpc.send(request(2, 'tools/list'));
  const listed = await rpc.receive();
  assert.equal(listed.id, 2);
  assert.deepEqual(listed.result.tools.map(({ name }) => name), TOOL_NAMES);
  assert.ok(listed.result.tools.every(({ annotations }) => annotations.readOnlyHint));

  rpc.send(call(3, 'briefdesk_list_brief', { status: 'pending', groupBy: 'project', q: 'CoBaLt' }));
  const brief = data(await rpc.receive());
  assert.deepEqual(brief.items.map(({ id }) => id), [workItemId]);
  assert.equal(brief.items[0].personId, personId);
  assert.equal(brief.counts.completed, 1);
  assert.deepEqual(brief.groups, [{ key: 'cobalt', label: 'Project Cobalt', itemIds: [workItemId] }]);

  rpc.send(call(4, 'briefdesk_get_work_item_evidence', { workItemId }));
  const { item } = data(await rpc.receive());
  assert.equal(item.title, 'Cobalt follow-up');
  assert.equal(item.evidence[0].quote, VISIBLE_QUOTE);
  assert.equal(item.evidence[0].externalUrl, 'https://mail.example.test/cobalt');
  assert.equal(item.evidence[0].subject, 'Cobalt proposal');
  assert.doesNotMatch(JSON.stringify(item), /vault-secret/);

  rpc.send(call(5, 'briefdesk_get_person_timeline', { personId }));
  const { person, timeline } = data(await rpc.receive());
  assert.deepEqual(timeline.map(({ sourceVersionId }) => sourceVersionId), ['sv_new', 'sv_old']);
  assert.equal(person.displayName, 'Colin Ryan');
  assert.equal(person.identities[0].nativeId, SENDER.nativeId);

  rpc.send(call(6, 'briefdesk_get_sync_status'));
  const sync = data(await rpc.receive());
  assert.deepEqual(sync.connections.map(({ id, coverageStatus }) => [id, coverageStatus]), [['mail', 'gap']]);
  assert.deepEqual(sync.gaps, [{ connectionId: 'mail', coverageStatus: 'gap' }]);
  assert.doesNotMatch(JSON.stringify(sync), /private-cursor/);

  rpc.send(call(7, 'recordDecision', { workItemId }));
  assert.equal((await rpc.receive()).error.code, -32602);
  rpc.send(call(8, 'briefdesk_list_brief', { allowedSourceIds: 'sv_new' }));
  assert.equal((await rpc.receive()).error.code, -32602);
  assert.equal(store.listDeviceSessions()[0].lastSeenAt, session.lastSeenAt);

  store.revokeDeviceSession({ sessionId: session.id });
  rpc.send(call(9, 'briefdesk_get_work_item_evidence', { workItemId }));
  assert.deepEqual(await rpc.receive(), {
    jsonrpc: '2.0', id: 9, error: { code: -32001, message: 'session_revoked_or_invalid' },
  });
  rpc.send(request(10, 'tools/list'));
  assert.equal((await rpc.receive()).error.code, -32001);
  await rpc.close();
});

test('initialization and calls reject missing, invalid and already revoked device tokens', async (t) => {
  const { store, token, session } = await createFixture(t);
  const { handleRequest } = createMcpServer({ store });
  assert.equal((await handleRequest(request(1, 'initialize', INIT_PARAMS))).error.code, -32001);
  assert.equal((await handleRequest(request(2, 'tools/list'))).error.code, -32001);
  assert.equal((await handleRequest(call(3, 'briefdesk_get_sync_status'))).error.code, -32001);
  const params = (sessionToken) => ({ ...INIT_PARAMS, _meta: { 'briefdesk/sessionToken': sessionToken } });
  assert.equal((await handleRequest(request(4, 'initialize', params('invalid-device-token')))).error.code, -32001);

  const valid = await handleRequest(request(5, 'initialize', params(token)));
  assert.equal(valid.result.protocolVersion, VERSION);
  assert.doesNotMatch(JSON.stringify(valid), new RegExp(token));
  store.revokeDeviceSession({ sessionId: session.id });
  const freshServer = createMcpServer({ store, sessionToken: token });
  assert.equal((await freshServer.handleRequest(request(1, 'initialize', INIT_PARAMS))).error.code, -32001);
  assert.equal((await handleRequest(call(6, 'briefdesk_get_sync_status'))).error.code, -32001);
});

test('source revocation and scope filters remove evidence and its derived brief text', async (t) => {
  const { store, token, ingest, addWorkItem } = await createFixture(t);
  const blocked = [
    { id: 'sv_revoked_connection', connectionId: 'revoked-mail' },
    { id: 'sv_revoked_scope', allowedScope: 'revoked' },
    { id: 'sv_restricted', allowedScope: 'restricted' },
    { id: 'sv_confidential', allowedScope: 'confidential' },
    { id: 'sv_retracted', retracted: true },
  ];
  for (const scope of blocked) {
    await ingest({
      ...scope, text: `private-content:${scope.id}`,
      sender: { ...SENDER, displayName: 'Private Identity Alias' },
      metadata: { subject: `private-subject:${scope.id}` },
    });
  }
  const personId = await ingest({ id: 'sv_visible', text: VISIBLE_QUOTE });
  const blockedIds = blocked.map(({ id }) => id);
  const mixedId = addWorkItem({
    id: 'mixed', personId, title: 'Private-derived-title', summary: 'Private-derived-summary',
    candidate: { nextStep: 'Private-derived-next-step', citations: [{ sourceId: 'sv_restricted', quote: 'private-duplicate' }] },
    citations: [['sv_visible', VISIBLE_QUOTE], ...blockedIds.map((id) => [id, `private-content:${id}`])],
  });
  const hiddenId = addWorkItem({
    id: 'hidden', personId, title: 'Private-derived-title', summary: 'Private-derived-summary',
    citations: [['sv_confidential', 'private-content:sv_confidential']],
  });
  const uncitedId = addWorkItem({
    id: 'uncited', personId, title: 'Private-derived-uncited-title', summary: 'Private-derived-uncited-summary',
    citations: [['sv_visible', VISIBLE_QUOTE], ['sv_visible', 'private-content:sv_revoked_scope']],
    recordRun: false,
  });
  const visibleId = addWorkItem({
    id: 'visible', personId, title: 'Approved follow-up', summary: 'Send the proposal.',
    citations: [['sv_visible', VISIBLE_QUOTE]],
  });
  store.recordJudgmentRun({
    workItemId: uncitedId, publishKey: 'uncited', pipeline: 'single_pass', finalStatus: 'published',
    evidenceVersions: [{ id: 'sv_visible' }, { id: 'sv_restricted' }], allowedSourceIds: ['sv_visible', 'sv_restricted'],
  });

  const { handleRequest } = createMcpServer({ store, sessionToken: token });
  await handleRequest(request(1, 'initialize', INIT_PARAMS));
  const getEvidence = (id, workItemId, args = {}) => handleRequest(call(id, 'briefdesk_get_work_item_evidence', { workItemId, ...args }));
  const beforeRevocation = data(await getEvidence(2, mixedId));
  assert.ok(beforeRevocation.item.evidence.some(({ sourceVersionId }) => sourceVersionId === 'sv_revoked_connection'));
  store.updateConnectionStatus({ connectionId: 'revoked-mail', status: 'revoked', touchLastSyncedAt: false });

  const evidenceResponse = await getEvidence(3, mixedId, { allowedSourceIds: ['sv_visible', ...blockedIds] });
  const { item } = data(evidenceResponse);
  assert.deepEqual(item.evidence.map(({ sourceVersionId }) => sourceVersionId), ['sv_visible']);
  assert.equal(item.evidence[0].quote, VISIBLE_QUOTE);
  assert.equal(item.detailsRestricted, true);
  assert.equal(item.title, null);
  assert.doesNotMatch(JSON.stringify(evidenceResponse), /private-|sv_revoked|sv_restricted|sv_confidential|sv_retracted/i);
  const uncited = data(await getEvidence(4, uncitedId));
  assert.equal(uncited.item.summary, null);
  assert.ok(uncited.item.evidence.some(({ quote }) => quote === null));
  assert.doesNotMatch(JSON.stringify(uncited), /private-/i);

  const hidden = await getEvidence(5, hiddenId);
  const missing = await getEvidence(6, 'missing');
  assert.deepEqual(hidden.result, missing.result);
  assert.equal(hidden.result.isError, true);

  const brief = data(await handleRequest(call(7, 'briefdesk_list_brief', { q: 'Private-derived', groupBy: 'person' })));
  assert.equal(brief.counts.total, 0);
  assert.deepEqual(brief.items, []);
  assert.deepEqual(brief.groups, []);

  const timeline = await handleRequest(call(8, 'briefdesk_get_person_timeline', { personId }));
  assert.deepEqual(data(timeline).timeline.map(({ sourceVersionId }) => sourceVersionId), ['sv_visible']);
  assert.doesNotMatch(JSON.stringify(timeline), /Private Identity Alias|private-subject|private-content/);
  const sync = data(await handleRequest(call(9, 'briefdesk_get_sync_status')));
  assert.deepEqual(sync.connections.map(({ id }) => id), ['mail']);

  const visible = data(await getEvidence(10, visibleId));
  assert.equal(visible.item.title, 'Approved follow-up');
  assert.doesNotMatch(JSON.stringify(visible), /Private Identity Alias/);

  await ingest({ id: 'sv_latest', text: '', nativeId: 'native-sv_visible', version: 2, retracted: true });
  const afterRetraction = await getEvidence(11, visibleId);
  assert.equal(afterRetraction.result.isError, true);
});

test('MCP person timeline reuses visible archived sender names without a redundant vault read', async (t) => {
  const { store, token, ingest } = await createFixture(t);
  const personId = await ingest({
    id: 'sv_visible_name',
    text: VISIBLE_QUOTE,
    sender: { ...SENDER, displayName: 'Visible Sender' },
    occurredAt: '2026-12-02T12:00:00Z',
  });
  await ingest({
    id: 'sv_hidden_newer',
    text: 'private-hidden-body',
    sender: { ...SENDER, displayName: 'Hidden Sender Alias' },
    allowedScope: 'confidential',
    occurredAt: '2026-12-03T12:00:00Z',
  });
  const storedIdentity = store.db.prepare(
    'SELECT display_name FROM identity WHERE channel = ? AND native_id = ?',
  ).get('email', 'colin@example.test');
  assert.equal(storedIdentity.display_name, 'Hidden Sender Alias');

  let vaultDirReads = 0;
  const observableStore = {
    ...store,
    get vaultDir() {
      vaultDirReads += 1;
      return store.vaultDir;
    },
  };
  const { handleRequest } = createMcpServer({ store: observableStore, sessionToken: token });
  await handleRequest(request(1, 'initialize', INIT_PARAMS));
  const response = await handleRequest(call(2, 'briefdesk_get_person_timeline', { personId }));
  const result = data(response);

  assert.deepEqual(result.timeline.map(({ sourceVersionId }) => sourceVersionId), ['sv_visible_name']);
  assert.equal(result.person.displayName, 'Visible Sender');
  assert.equal(result.person.identities[0].displayName, 'Visible Sender');
  assert.equal(vaultDirReads, 0);
  assert.doesNotMatch(JSON.stringify(response), /Hidden Sender Alias|private-hidden-body/);
});

test('instance, session and per-call source ID lists intersect, and an empty list exposes no sources', async (t) => {
  const { store, token, ingest, addWorkItem } = await createFixture(t);
  const ids = ['sv_keep', 'sv_instance_only', 'sv_session_only', 'sv_call_only'];
  let personId;
  for (const id of ids) personId = await ingest({ id, connectionId: id, text: `quote ${id}` });
  const workItemId = addWorkItem({
    id: 'scoped', personId, title: 'Scope test', summary: 'Includes multiple sources',
    citations: ids.map((id) => [id, `quote ${id}`]),
  });

  const { handleRequest } = createMcpServer({ store, sessionToken: token, allowedSourceIds: ['sv_keep', 'sv_instance_only'] });
  const init = await handleRequest(request(1, 'initialize', {
    ...INIT_PARAMS, _meta: { 'briefdesk/allowedSourceIds': ['sv_keep', 'sv_session_only'] },
  }));
  assert.equal(init.result.protocolVersion, VERSION);
  const allowedSourceIds = ['sv_keep', 'sv_call_only', 'sv_instance_only'];
  const { item } = data(await handleRequest(call(2, 'briefdesk_get_work_item_evidence', { workItemId, allowedSourceIds })));
  assert.deepEqual(item.evidence.map(({ sourceVersionId }) => sourceVersionId), ['sv_keep']);
  const timeline = data(await handleRequest(call(3, 'briefdesk_get_person_timeline', { personId, allowedSourceIds })));
  assert.deepEqual(timeline.timeline.map(({ sourceVersionId }) => sourceVersionId), ['sv_keep']);
  const sync = data(await handleRequest(call(4, 'briefdesk_get_sync_status', { allowedSourceIds })));
  assert.deepEqual(sync.connections.map(({ id }) => id), ['sv_keep']);
  assert.deepEqual(data(await handleRequest(call(5, 'briefdesk_get_sync_status', { allowedSourceIds: [] }))), {
    connections: [], gaps: [],
  });
  assert.deepEqual(data(await handleRequest(call(6, 'briefdesk_list_brief', { allowedSourceIds: [] }))).items, []);
});

test('read-only brief queries share company, event and row hydration with the primary store without writes', async (t) => {
  const { store, paths, token, ingest, addWorkItem } = await createFixture(t);
  const personId = await ingest({
    id: 'sv_shared',
    text: 'Please confirm the Cobalt closing schedule.',
    sender: { nativeId: 'colin@cobalt.example', displayName: 'Colin Ryan' },
  });
  const secondaryPersonId = await ingest({
    id: 'sv_merged',
    connectionId: 'mail-secondary',
    text: 'Personal mailbox follow-up.',
    sender: { nativeId: 'c.ryan@gmail.com', displayName: 'C. Ryan' },
  });
  assert.notEqual(personId, secondaryPersonId);
  const merge = store.mergePeople({ targetPersonId: personId, sourcePersonId: secondaryPersonId });
  assert.equal(merge.merged, true);

  const timestamp = '2026-12-04T00:00:00.000Z';
  store.db.prepare(
    `INSERT INTO organization (id, name, domains_json, aliases_json) VALUES (?, ?, '[]', '[]')`,
  ).run('org_cobalt', 'Cobalt Capital');
  store.db.prepare('UPDATE project SET organization_id = ? WHERE id = ?').run('org_cobalt', 'cobalt');
  store.db.prepare(
    `INSERT INTO affiliation (id, person_id, organization_id, title, valid_from, valid_to)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  ).run('aff_cobalt', personId, 'org_cobalt', 'Partner', timestamp);
  store.db.prepare(
    `INSERT INTO event (id, person_id, project_id, title, occurred_at, source_version_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('ev_closing', personId, 'cobalt', 'Closing schedule follow-up', '2026-12-04T01:00:00.000Z', 'sv_shared');

  const projectOrgItemId = addWorkItem({
    id: 'project-org',
    personId,
    title: 'Project organization attribution',
    summary: 'Use the project organization.',
    citations: [['sv_shared', 'Please confirm the Cobalt closing schedule.']],
  });
  const affiliationItemId = addWorkItem({
    id: 'affiliation-company',
    personId,
    projectId: null,
    title: 'Affiliation attribution',
    summary: 'Use the resolved contact affiliation.',
    citations: [['sv_shared', 'Please confirm the Cobalt closing schedule.']],
  });
  store.db.prepare(
    `INSERT INTO work_item_draft
       (id, work_item_id, source_versions_key, content, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('draft_affiliation', affiliationItemId, 'sv_shared@v1', 'Draft content', 'user', '2026-12-04T02:00:00.000Z');

  const primaryItems = store.queryBrief({ status: 'all' }).items;
  const readOnlyDb = new DatabaseSync(paths.dbPath, { readOnly: true });
  readOnlyDb.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
  const readOnlyStore = createReadOnlyStore({ db: readOnlyDb, vaultDir: paths.vaultDir });
  const schemaBefore = readOnlyDb.prepare(
    'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
  ).all();
  const metadataBefore = readOnlyDb.prepare('SELECT key, value FROM schema_meta ORDER BY key').all();
  const readOnlyItems = readOnlyStore.queryBrief().items;
  try {
    const pick = (item) => ({
      id: item.id,
      person_id: item.person_id,
      person_name: item.person_name,
      project_id: item.project_id,
      project_name: item.project_name,
      company_id: item.company_id,
      company_name: item.company_name,
      companyName: item.companyName,
      event_id: item.event_id,
      event_title: item.event_title,
      channels: item.channels,
      hasDraft: item.hasDraft,
      draftUpdatedAt: item.draftUpdatedAt,
    });
    assert.deepEqual(readOnlyItems.map(pick), primaryItems.map(pick));

    const byId = new Map(readOnlyItems.map((item) => [item.id, item]));
    assert.equal(byId.get(projectOrgItemId).companyName, 'Cobalt Capital');
    assert.equal(byId.get(affiliationItemId).companyName, 'Cobalt Capital');
    assert.equal(byId.get(affiliationItemId).event_id, 'ev_closing');
    assert.equal(byId.get(affiliationItemId).event_title, 'Closing schedule follow-up');
    assert.equal(byId.get(affiliationItemId).hasDraft, true);
    assert.equal(byId.get(affiliationItemId).draftUpdatedAt, '2026-12-04T02:00:00.000Z');

    const { handleRequest } = createMcpServer({ store: readOnlyStore, sessionToken: token });
    const init = await handleRequest(request(1, 'initialize', INIT_PARAMS));
    assert.equal(init.result.protocolVersion, VERSION);
    const projected = data(await handleRequest(call(2, 'briefdesk_list_brief', { groupBy: 'company' })));
    const visible = projected.items.find(({ id }) => id === affiliationItemId);
    assert.equal(visible.companyId, 'org_cobalt');
    assert.equal(visible.companyName, 'Cobalt Capital');
    assert.equal(visible.eventId, 'ev_closing');
    assert.equal(visible.eventTitle, 'Closing schedule follow-up');

    assert.deepEqual(
      readOnlyDb.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      schemaBefore,
    );
    assert.deepEqual(
      readOnlyDb.prepare('SELECT key, value FROM schema_meta ORDER BY key').all(),
      metadataBefore,
    );
  } finally {
    readOnlyStore.close();
  }
});

test('revocation during a vault read rejects the pending result', async (t) => {
  const { store, token, session, ingest, addWorkItem } = await createFixture(t);
  const personId = await ingest({ id: 'sv_open', text: VISIBLE_QUOTE });
  const workItemId = addWorkItem({
    id: 'in-flight', personId, title: 'Open follow-up', summary: 'Send the proposal.',
    citations: [['sv_open', VISIBLE_QUOTE]],
  });
  const revokingStore = {
    ...store,
    async getWorkItemWithEvidence(id) {
      const item = await store.getWorkItemWithEvidence(id);
      store.revokeDeviceSession({ sessionId: session.id });
      return item;
    },
  };
  const { handleRequest } = createMcpServer({ store: revokingStore, sessionToken: token });
  await handleRequest(request(1, 'initialize', INIT_PARAMS));
  const response = await handleRequest(call(2, 'briefdesk_get_work_item_evidence', { workItemId }));
  assert.deepEqual(response, {
    jsonrpc: '2.0', id: 2, error: { code: -32001, message: 'session_revoked_or_invalid' },
  });
});
