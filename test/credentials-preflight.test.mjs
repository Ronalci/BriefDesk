import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildCredentialAad,
  decryptCredential,
  encryptCredential,
  loadOrCreateMasterKey,
  normalizeMasterKey,
  redactSecrets,
} from '../src/db/credentials.mjs';
import { createStore } from '../src/db/store.mjs';
import { createProvider } from '../src/model/provider.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m2-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('AES-256-GCM credentials: roundtrip (Buffer/hex), tamper detection, status enforcement, and 0600 key file', async () => {
  await withTempDir(async (dir) => {
    const keyFile = join(dir, 'keys', 'master.key');
    const loadedKey = loadOrCreateMasterKey(keyFile);
    assert.equal(Buffer.isBuffer(loadedKey), true);
    assert.equal(loadedKey.length, 32);

    if (process.platform !== 'win32') {
      const info = await stat(keyFile);
      assert.equal(info.mode & 0o777, 0o600);
    }

    // Re-loading from disk returns the exact same key
    const reloadedKey = loadOrCreateMasterKey(keyFile);
    assert.deepEqual(reloadedKey, loadedKey);

    // Works with both Buffer and 64-char hex masterKey
    const hexKey = loadedKey.toString('hex');
    assert.deepEqual(normalizeMasterKey(hexKey), loadedKey);

    const payload = {
      appId: 'cli_briefdesk_demo',
      appSecret: 'sec_live_987654321',
      imap: { user: 'andy@briefdesk.local', pass: 'imap_pass_abc' },
    };
    const aad = buildCredentialAad({ connectionId: 'conn_1', kind: 'feishu', keyVersion: 1 });
    const enc1 = encryptCredential(payload, loadedKey, { keyVersion: 1, aad });
    const enc2 = encryptCredential(payload, hexKey, { keyVersion: 1, aad });

    // Distinct random 96-bit IVs produce distinct ciphertexts
    assert.notEqual(enc1.ivB64, enc2.ivB64);
    assert.notEqual(enc1.ciphertextB64, enc2.ciphertextB64);

    assert.deepEqual(decryptCredential(enc1, hexKey, { aad }), payload);
    assert.deepEqual(decryptCredential(enc2, loadedKey, { aad }), payload);

    // Tampered ciphertext fails GCM authentication
    const cipherBytes = Buffer.from(enc1.ciphertextB64, 'base64');
    cipherBytes[0] ^= 0xff;
    assert.throws(
      () => decryptCredential({ ...enc1, ciphertextB64: cipherBytes.toString('base64') }, loadedKey, { aad }),
      (err) => err.code === 'credential_decryption_failed',
    );

    // Tampered auth tag fails GCM authentication
    const tagBytes = Buffer.from(enc1.tagB64, 'base64');
    tagBytes[tagBytes.length - 1] ^= 0x01;
    assert.throws(
      () => decryptCredential({ ...enc1, tagB64: tagBytes.toString('base64') }, loadedKey, { aad }),
      (err) => err.code === 'credential_decryption_failed',
    );

    // Wrong AAD or wrong masterKey fails
    assert.throws(
      () => decryptCredential(enc1, loadedKey, { aad: 'conn_other:feishu:v1' }),
      (err) => err.code === 'credential_decryption_failed',
    );
    assert.throws(
      () => decryptCredential(enc1, randomBytes(32), { aad }),
      (err) => err.code === 'credential_decryption_failed',
    );

    // Revoked / expired credentials are rejected unless allowNonActive is true
    assert.throws(
      () => decryptCredential({ ...enc1, status: 'revoked' }, loadedKey, { aad }),
      (err) => err.code === 'credential_revoked',
    );
    assert.throws(
      () =>
        decryptCredential(
          { ...enc1, status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' },
          loadedKey,
          { aad, nowMs: Date.parse('2026-12-11T00:00:00.000Z') },
        ),
      (err) => err.code === 'credential_expired',
    );
    assert.deepEqual(
      decryptCredential({ ...enc1, status: 'revoked' }, loadedKey, { aad, allowNonActive: true }),
      payload,
    );

    // Redaction masks secrets while keeping safe operational fields
    const redacted = redactSecrets({
      id: 'conn_1',
      tenantKey: 'tenant_demo',
      appId: 'cli_1',
      appSecret: 'super-secret-1',
      secret: 'super-secret-2',
      accessToken: 'tok-xyz',
      imap: { host: 'imap.qq.com', auth: { user: 'andy@qq.com', pass: 'imap-pass-secret' } },
    });
    assert.equal(redacted.tenantKey, 'tenant_demo');
    assert.equal(redacted.appId, 'cli_1');
    assert.equal(redacted.appSecret, '[REDACTED]');
    assert.equal(redacted.secret, '[REDACTED]');
    assert.equal(redacted.accessToken, '[REDACTED]');
    assert.equal(redacted.imap.auth.user, 'andy@qq.com');
    assert.equal(redacted.imap.auth.pass, '[REDACTED]');
  });
});

test('POST /api/v1/connections encrypts at rest, persists across restarts, and never leaks plaintext secrets', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'briefdesk.sqlite');
    const vaultDir = join(dir, 'vault');
    const keyFilePath = join(dir, 'master.key');

    const feishuSecret = 'feishu_app_secret_do_not_leak';
    const imapPass = 'imap_app_password_do_not_leak';
    const genericSecret = 'generic_bearer_token_do_not_leak';

    const app = buildApp({ dbPath, vaultDir, keyFilePath });
    try {
      // 1. Register Feishu connection with encrypted credential
      const resFeishu = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_feishu_cobalt',
          channel: 'feishu',
          tenantKey: 'tenant_demo',
          displayName: 'Cobalt 内部群',
          scope: { chatIds: ['oc_cobalt'] },
          credential: {
            kind: 'feishu_app',
            appId: 'cli_demo_001',
            appSecret: feishuSecret,
            verificationToken: genericSecret,
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
      });
      assert.equal(resFeishu.statusCode, 200);
      const feishuBody = resFeishu.json();
      assert.equal(feishuBody.ok, true);
      assert.equal(feishuBody.created, true);
      assert.equal(feishuBody.connection.hasCredential, true);
      assert.equal(feishuBody.connection.credentialKind, 'feishu_app');
      assert.equal(feishuBody.connection.credentialStatus, 'active');
      assert.equal(feishuBody.connection.credentialExpiresAt, '2027-01-01T00:00:00.000Z');
      assert.equal(JSON.stringify(feishuBody).includes(feishuSecret), false);
      assert.equal(JSON.stringify(feishuBody).includes(genericSecret), false);

      // 2. Register IMAP connection with inline auth.pass -> scrubbed from scope_json & encrypted
      const resImap = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_imap_exmail',
          channel: 'email',
          displayName: '腾讯企业邮',
          scope: { folders: ['INBOX'] },
          imap: {
            host: 'imap.exmail.qq.com',
            port: 993,
            secure: true,
            auth: { user: 'andy@company.com', pass: imapPass },
          },
        },
      });
      assert.equal(resImap.statusCode, 200);
      assert.equal(JSON.stringify(resImap.json()).includes(imapPass), false);

      // 3. Updating connection displayName without credential preserves existing encrypted credential
      const resUpdate = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_feishu_cobalt',
          channel: 'feishu',
          tenantKey: 'tenant_demo',
          displayName: 'Cobalt 核心内部群 (已更新)',
          scope: { chatIds: ['oc_cobalt', 'oc_cobalt_2'] },
        },
      });
      assert.equal(resUpdate.statusCode, 200);
      assert.equal(resUpdate.json().created, false);
      assert.equal(resUpdate.json().connection.hasCredential, true);
      assert.equal(resUpdate.json().connection.displayName, 'Cobalt 核心内部群 (已更新)');

      // 4. GET /api/v1/connections and GET /api/v1/connections/:id never leak plaintext secrets
      const listResp = await app.inject({ method: 'GET', url: '/api/v1/connections' });
      assert.equal(listResp.statusCode, 200);
      const listRaw = listResp.body;
      assert.equal(listRaw.includes(feishuSecret), false);
      assert.equal(listRaw.includes(imapPass), false);
      assert.equal(listRaw.includes(genericSecret), false);
      assert.equal(listResp.json().connections.length, 2);

      const singleResp = await app.inject({ method: 'GET', url: '/api/v1/connections/conn_imap_exmail' });
      assert.equal(singleResp.statusCode, 200);
      assert.equal(singleResp.body.includes(imapPass), false);
      assert.equal(singleResp.json().connection.credentialStatus, 'active');

      // 5. Inspect raw SQLite rows: no plaintext in connection.scope_json or credential table
      const rawCredRows = app.store.db.prepare('SELECT * FROM credential').all();
      assert.equal(rawCredRows.length, 2);
      for (const row of rawCredRows) {
        assert.ok(row.ciphertext_b64);
        assert.ok(row.iv_b64);
        assert.ok(row.tag_b64);
      }
      const rawAll = JSON.stringify({
        connections: app.store.db.prepare('SELECT * FROM connection').all(),
        credentials: rawCredRows,
      });
      assert.equal(rawAll.includes(feishuSecret), false);
      assert.equal(rawAll.includes(imapPass), false);
      assert.equal(rawAll.includes(genericSecret), false);
    } finally {
      await app.close();
    }

    // 6. Reopen store with same dbPath & keyFilePath -> decrypts persisted secrets cleanly
    if (process.platform !== 'win32') {
      const info = await stat(keyFilePath);
      assert.equal(info.mode & 0o777, 0o600);
    }

    const reopened = createStore({ dbPath, vaultDir, keyFilePath });
    try {
      const loadedFeishu = reopened.loadConnectionCredential({ connectionId: 'conn_feishu_cobalt' });
      assert.equal(loadedFeishu.data.appId, 'cli_demo_001');
      assert.equal(loadedFeishu.data.appSecret, feishuSecret);
      assert.equal(loadedFeishu.data.verificationToken, genericSecret);

      const loadedImap = reopened.loadConnectionCredential({ connectionId: 'conn_imap_exmail' });
      assert.equal(loadedImap.data.imap.auth.user, 'andy@company.com');
      assert.equal(loadedImap.data.imap.auth.pass, imapPass);
    } finally {
      reopened.close();
    }
  });
});

test('POST /api/v1/preflight/model records cost & tokens on success, and fails gracefully without blocking ingest', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'preflight.sqlite');
    const vaultDir = join(dir, 'vault');

    // 1. Successful preflight with mock/deepseek-flash-like provider
    const appOk = buildApp({
      dbPath,
      vaultDir,
      provider: createProvider('mock', { model: 'mock-deepseek-flash' }),
    });

    try {
      const healthBefore = await appOk.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(healthBefore.statusCode, 200);
      assert.equal(healthBefore.json().modelPreflight, null);

      const preflightRes = await appOk.inject({ method: 'POST', url: '/api/v1/preflight/model', payload: {} });
      assert.equal(preflightRes.statusCode, 200);
      const pfBody = preflightRes.json();
      assert.equal(pfBody.ok, true);
      assert.equal(pfBody.schemaValid, true);
      assert.equal(pfBody.preflight.provider, 'mock');
      assert.equal(pfBody.preflight.model, 'mock-deepseek-flash');
      assert.equal(pfBody.preflight.endpoint, 'mock://local');
      assert.equal(pfBody.preflight.ok, true);
      assert.ok(pfBody.preflight.inputTokens > 0);
      assert.ok(pfBody.preflight.outputTokens > 0);
      assert.ok(pfBody.preflight.estimatedCostUsd > 0);
      assert.equal(pfBody.recent.length, 1);

      const healthAfter = await appOk.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(healthAfter.statusCode, 200);
      const healthJson = healthAfter.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, 'briefdesk-api');
      assert.equal(healthJson.journalMode, 'wal');
      assert.ok(healthJson.counts);
      assert.equal(healthJson.modelPreflight.ok, true);
      assert.equal(healthJson.modelPreflight.model, 'mock-deepseek-flash');
    } finally {
      await appOk.close();
    }

    // 2. Failing/unreachable model endpoint -> returns { ok: false } without crashing & never blocks /api/v1/ingest
    const failingProvider = {
      name: 'anthropic',
      model: 'deepseek-flash',
      endpoint: 'https://api.deepseek.com/anthropic/v1/messages',
      async generate() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:19999');
      },
    };

    const appDown = buildApp({ dbPath, vaultDir, provider: failingProvider });
    try {
      const failRes = await appDown.inject({ method: 'POST', url: '/api/v1/preflight/model', payload: {} });
      assert.equal(failRes.statusCode, 200);
      const failBody = failRes.json();
      assert.equal(failBody.ok, false);
      assert.equal(failBody.schemaValid, false);
      assert.match(failBody.error, /ECONNREFUSED/);
      assert.equal(failBody.preflight.ok, false);
      assert.equal(failBody.preflight.provider, 'anthropic');
      assert.equal(failBody.preflight.model, 'deepseek-flash');
      assert.equal(failBody.preflight.endpoint, 'https://api.deepseek.com/anthropic/v1/messages');
      assert.equal(failBody.recent.length, 2);
      assert.equal(failBody.recent[0].ok, false);
      assert.equal(failBody.recent[1].ok, true);

      // Health endpoint stays up (ok: true) while reporting modelPreflight.ok = false
      const healthDown = await appDown.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(healthDown.statusCode, 200);
      assert.equal(healthDown.json().ok, true);
      assert.equal(healthDown.json().modelPreflight.ok, false);
      assert.match(healthDown.json().modelPreflight.error, /ECONNREFUSED/);

      // Source ingest MUST still succeed while model endpoint is unreachable
      const ingestRes = await appDown.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_feishu_down_test', channel: 'feishu', displayName: 'Cobalt 内部群' },
          sources: [
            {
              nativeId: 'om_while_model_down',
              channel: 'feishu',
              occurredAt: '2026-12-11T10:00:00+08:00',
              sender: { channel: 'feishu', nativeId: 'ou_colin', displayName: 'Colin' },
              text: '模型断线期间采集仍须照常入库。',
            },
          ],
          cursor: { scopeKey: 'oc_cobalt', value: 'ts:1765418400', coverageStatus: 'complete' },
        },
      });
      assert.equal(ingestRes.statusCode, 200);
      assert.equal(ingestRes.json().ok, true);
      assert.equal(ingestRes.json().sources[0].created, true);
      assert.equal(ingestRes.json().job.created, true);
      assert.equal(appDown.store.getStats().counts.sourceVersions, 1);
      assert.equal(appDown.store.getStats().counts.jobsPending, 1);
    } finally {
      await appDown.close();
    }
  });
});

test('POST /api/v1/connections/:id/probe handles missing, active, transient-error, revoked, expired & tampered credentials', async () => {
  await withTempDir(async (dir) => {
    let probeMode = 'ok';
    const app = buildApp({
      dbPath: join(dir, 'probe.sqlite'),
      vaultDir: join(dir, 'vault'),
      async probeConnection({ connection, credential }) {
        assert.ok(credential?.data);
        if (probeMode === 'ok') {
          return { ok: true, details: { checkedChannel: connection.channel, appId: credential.data.appId } };
        }
        if (probeMode === 'transient') {
          throw new Error('ETIMEDOUT upstream probe timeout');
        }
        if (probeMode === 'revoked') {
          return {
            ok: false,
            revoked: true,
            error: 'feishu_permission_revoked',
            message: '应用权限已被管理员收回 (99991672)',
          };
        }
        return { ok: false, error: 'unknown_probe_mode' };
      },
    });

    try {
      // 1. Unknown connection -> 404
      const notFound = await app.inject({ method: 'POST', url: '/api/v1/connections/conn_missing/probe', payload: {} });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json().error, 'connection_not_found');

      // 2. Connection without credential -> marks connection 'error' & returns credential_missing
      await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: { id: 'conn_no_cred', channel: 'feishu', displayName: '无凭证连接' },
      });
      const noCredRes = await app.inject({ method: 'POST', url: '/api/v1/connections/conn_no_cred/probe', payload: {} });
      assert.equal(noCredRes.statusCode, 400);
      assert.equal(noCredRes.json().ok, false);
      assert.equal(noCredRes.json().error, 'credential_missing');
      assert.equal(noCredRes.json().connectionStatus, 'error');
      assert.equal(noCredRes.json().credentialStatus, null);

      // 3. Connection with valid credential -> probe succeeds cleanly without leaking secrets
      const secretVal = 'probe_secret_999';
      await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_feishu_probe',
          channel: 'feishu',
          displayName: '飞书探测连接',
          credential: { kind: 'feishu_app', appId: 'cli_probe', appSecret: secretVal },
        },
      });

      const okRes = await app.inject({ method: 'POST', url: '/api/v1/connections/conn_feishu_probe/probe', payload: {} });
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.json().ok, true);
      assert.equal(okRes.json().connectionStatus, 'active');
      assert.equal(okRes.json().credentialStatus, 'active');
      assert.equal(okRes.json().details.appId, 'cli_probe');
      assert.equal(okRes.body.includes(secretVal), false);

      // 4. Transient network error -> connection becomes 'error', credential stays 'active'
      probeMode = 'transient';
      const transientRes = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_probe/probe',
        payload: {},
      });
      assert.equal(transientRes.statusCode, 502);
      assert.equal(transientRes.json().ok, false);
      assert.equal(transientRes.json().connectionStatus, 'error');
      assert.equal(transientRes.json().credentialStatus, 'active');

      // 5. Revoked by upstream -> credential & connection become 'revoked', subsequent probes short-circuit
      probeMode = 'revoked';
      const revokedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_probe/probe',
        payload: {},
      });
      assert.equal(revokedRes.statusCode, 401);
      assert.equal(revokedRes.json().ok, false);
      assert.equal(revokedRes.json().connectionStatus, 'revoked');
      assert.equal(revokedRes.json().credentialStatus, 'revoked');

      const connAfterRevoke = await app.inject({ method: 'GET', url: '/api/v1/connections/conn_feishu_probe' });
      assert.equal(connAfterRevoke.json().connection.status, 'revoked');
      assert.equal(connAfterRevoke.json().connection.credentialStatus, 'revoked');
      assert.equal(connAfterRevoke.json().connection.coverageStatus, 'gap');

      probeMode = 'ok';
      const blockedAfterRevoke = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/conn_feishu_probe/probe',
        payload: {},
      });
      assert.equal(blockedAfterRevoke.statusCode, 401);
      assert.equal(blockedAfterRevoke.json().error, 'credential_revoked');

      // 6. Expired credential updates DB status to 'expired'
      await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_expired',
          channel: 'email',
          displayName: '过期凭证连接',
          credential: {
            kind: 'oauth',
            accessToken: 'expired_tok_123',
            expiresAt: '2020-01-01T00:00:00.000Z',
          },
        },
      });
      const expiredRes = await app.inject({ method: 'POST', url: '/api/v1/connections/conn_expired/probe', payload: {} });
      assert.equal(expiredRes.statusCode, 401);
      assert.equal(expiredRes.json().error, 'credential_expired');
      assert.equal(expiredRes.json().credentialStatus, 'expired');
      assert.equal(expiredRes.json().connectionStatus, 'error');

      // 7. Tampered encrypted tag in SQLite -> probe rejects & marks credential 'invalid'
      await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: {
          id: 'conn_tampered',
          channel: 'feishu',
          displayName: '篡改检测连接',
          credential: { kind: 'feishu_app', appId: 'cli_t', appSecret: 'tamper_secret' },
        },
      });
      app.store.db.prepare(`UPDATE credential SET tag_b64 = 'AAAAAAAAAAAAAAAAAAAAAA==' WHERE connection_id = ?`).run(
        'conn_tampered',
      );
      const tamperedRes = await app.inject({ method: 'POST', url: '/api/v1/connections/conn_tampered/probe', payload: {} });
      assert.equal(tamperedRes.statusCode, 400);
      assert.equal(tamperedRes.json().error, 'credential_decryption_failed');
      assert.equal(tamperedRes.json().credentialStatus, 'invalid');
      assert.equal(tamperedRes.json().connectionStatus, 'error');
    } finally {
      await app.close();
    }
  });
});
