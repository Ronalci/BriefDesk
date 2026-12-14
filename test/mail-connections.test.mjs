import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollectorRunner } from '../src/collectors/runner.mjs';
import { createStore } from '../src/db/store.mjs';
import { buildApp } from '../src/server/app.mjs';

test('shared mail API registers each driver and reports worker activity and scope coverage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-mail-test-'));
  const paths = { dbPath: join(dir, 'store.sqlite'), vaultDir: dir };
  const entered = Promise.withResolvers();
  const continueWorker = Promise.withResolvers();
  const workerStore = createStore(paths);
  let workerSync;
  const worker = createCollectorRunner({
    store: workerStore,
    collectorFactories: {
      msgraph: ({ connectionConfig, credential }) => ({
        async syncAll() {
          entered.resolve();
          await continueWorker.promise;
          assert.equal(credential.accessToken, 'fixture-msgraph-token');
          workerStore.setSyncCursor({ connectionId: connectionConfig.id, scopeKey: 'Inbox', value: { deltaLink: 'opaque' } });
          return [{ ok: true, coverageStatus: 'complete' }, { type: 'calendar', ok: false, coverageStatus: 'gap' }];
        },
      }),
    },
  });
  const app = buildApp({
    ...paths,
    requireAuth: true,
    adminKey: 'fixture-admin-key',
    collectorRunnerOptions: {
      collectorFactories: {
        gmail: ({ store, connectionConfig, credential }) => ({
          async syncAll() {
            assert.equal(credential.refreshToken, 'fixture-gmail-token');
            store.setSyncCursor({
              connectionId: connectionConfig.id, scopeKey: 'INBOX', coverageStatus: 'partial',
              value: { historyGap: true, coverageGaps: ['gmail_message_unavailable'] },
            });
            return [{ ok: true, coverageStatus: 'partial' }];
          },
        }),
        email: ({ store, connectionConfig, credential }) => ({
          async syncAll() {
            assert.equal(credential.pass, 'fixture-imap-password');
            assert.equal(credential.secure, true);
            store.setSyncCursor({ connectionId: connectionConfig.id, scopeKey: 'Archive', value: {}, coverageStatus: 'gap' });
            store.setSyncCursor({ connectionId: connectionConfig.id, scopeKey: 'INBOX', value: {} });
            return [{ ok: false, coverageStatus: 'gap' }, { ok: true, coverageStatus: 'complete' }];
          },
        }),
      },
    },
  });
  const headers = { 'x-briefdesk-admin-key': 'fixture-admin-key' };
  const request = (method, url, payload) => app.inject({ method, url, headers, payload });
  async function register(driver, scopes, credential, kind) {
    const response = await request('POST', '/api/v1/mail-connections', { driver, displayName: driver, scopes, credential });
    assert.equal(response.statusCode, 201, response.body);
    const { connection } = response.json();
    assert.equal(connection.credentialKind, kind);
    assert.equal(connection.mail.driver, driver);
    assert.equal(connection.mail.syncStatus, 'pending');
    assert.deepEqual(connection.mail.scopes.map(({ key }) => key), scopes);
    assert.doesNotMatch(response.body, /fixture-.*(?:token|password|secret)/);
    const encrypted = workerStore.db.prepare('SELECT ciphertext_b64 FROM credential WHERE connection_id = ?').get(connection.id);
    assert.ok(encrypted.ciphertext_b64.length > 0);
    assert.doesNotMatch(Buffer.from(encrypted.ciphertext_b64, 'base64').toString(), /fixture-/);
    return connection.id;
  }
  const detail = async (id) => (await request('GET', '/api/v1/connections/' + id)).json().connection.mail;
  const sync = async (id) => (await request('POST', '/api/v1/connections/' + id + '/sync', {})).json();

  try {
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/mail-connections', payload: {} })).statusCode, 401);
    assert.equal((await request('POST', '/api/v1/mail-connections', { driver: 'gmail', displayName: 'bad', scopes: ['not an ID'] })).statusCode, 400);
    const msgraph = await register('msgraph', ['Inbox'], { accessToken: 'fixture-msgraph-token' }, 'msgraph_oauth');
    const gmail = await register('gmail', ['INBOX', 'SENT'], {
      refreshToken: 'fixture-gmail-token', clientId: 'fixture-client', clientSecret: 'fixture-gmail-secret',
    }, 'gmail_oauth');
    const imap = await register('imap', ['INBOX', 'Archive'], {
      host: 'mail.example.invalid', user: 'user', pass: 'fixture-imap-password',
    }, 'imap');

    workerSync = worker.syncConnection(msgraph);
    await Promise.race([entered.promise, workerSync.then(() => assert.fail('Worker did not reach the M365 driver'))]);
    assert.equal((await detail(msgraph)).syncStatus, 'syncing');
    assert.equal((await sync(msgraph)).reason, 'sync_in_progress');
    const gmailResult = await sync(gmail);
    assert.equal(gmailResult.ok, true);
    const gmailState = gmailResult.connection.mail;
    assert.equal(gmailState.scopeKind, 'label');
    assert.equal(gmailState.syncStatus, 'attention');
    assert.equal(gmailState.coverageStatus, 'partial');
    assert.deepEqual(gmailState.scopes.map(({ issues }) => issues), [
      ['scope_partial', 'history_gap', 'messages_unavailable'],
      ['not_synced'],
    ]);
    assert.ok(gmailState.lastAttemptAt);
    assert.equal(gmailState.lastSuccessAt, null);

    const imapResult = await sync(imap);
    assert.equal(imapResult.ok, false);
    assert.equal(imapResult.connection.mail.coverageStatus, 'partial');
    assert.deepEqual(imapResult.connection.mail.scopes.map(({ status }) => status), ['complete', 'gap']);

    continueWorker.resolve();
    await workerSync;
    const msState = await detail(msgraph);
    assert.equal(msState.syncStatus, 'synced');
    assert.ok(msState.lastSuccessAt);
    assert.doesNotMatch(JSON.stringify(msState), /opaque/);
    const { connections } = (await request('GET', '/api/v1/connections')).json();
    assert.deepEqual(new Set(connections.map((entry) => entry.mail.driver)), new Set(['msgraph', 'gmail', 'imap']));
  } finally {
    continueWorker.resolve();
    await workerSync?.catch(() => {});
    await app.close();
    workerStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});
