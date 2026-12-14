import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  WecomSdkAdapterError,
  createFixtureAdapter,
  createNativeCommandAdapter,
} from '../sidecars/wecom-msgaudit/src/adapters/sdk-adapter.mjs';
import {
  WecomDecryptError,
  decryptEncryptedChatItem,
  decryptRandomKey,
  encryptFixtureChatItem,
  loadPrivateKeyMap,
} from '../sidecars/wecom-msgaudit/src/decrypt.mjs';
import { createWecomSidecarServer } from '../sidecars/wecom-msgaudit/src/server.mjs';
import { createWecomCollector } from '../src/collectors/wecom-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { readEvidenceFile } from '../src/db/vault.mjs';

function generateEphemeralRsaPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-wecom-sidecar-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── 1. RSA-PKCS1 versioned key mapping, key directory loading & decrypt error classification ──

test('WeCom Sidecar decrypt: RSA-PKCS1 versioned key map roundtrip, 0600 keyDir loading & error classification', async () => {
  const pairV1 = generateEphemeralRsaPair();
  const pairV2 = generateEphemeralRsaPair();
  const unrelatedPair = generateEphemeralRsaPair();

  await withTempDir(async (dir) => {
    const keyDir = join(dir, 'keys');
    await mkdir(keyDir, { recursive: true, mode: 0o700 });

    const v1Path = join(keyDir, 'v1.pem');
    const v2Path = join(keyDir, 'private_v2.pem');
    await writeFile(v1Path, pairV1.privateKey, { mode: 0o600 });
    await writeFile(v2Path, pairV2.privateKey, { mode: 0o600 });
    await chmod(v1Path, 0o600);
    await chmod(v2Path, 0o600);

    const warnings = [];
    const keyMap = loadPrivateKeyMap({
      keyDir,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.deepEqual([...keyMap.keys()].sort(), ['1', '2']);
    assert.equal(warnings.length, 0);

    // Roundtrip with v1 key
    const plainV1 = {
      seq: 1,
      msgid: 'wc_rsa_v1',
      action: 'send',
      from: 'wm_colin',
      tolist: ['emp_alice'],
      roomid: 'wr_cobalt',
      msgtime: 1781236800000,
      msgtype: 'text',
      text: { content: 'Version 1 encrypted payload' },
    };
    const encV1 = encryptFixtureChatItem(plainV1, {
      publicKeyPem: pairV1.publicKey,
      publickeyVer: 1,
    });
    assert.equal(encV1.publickey_ver, 1);
    assert.equal(typeof encV1.encrypt_random_key, 'string');
    assert.equal(typeof encV1.encrypt_chat_msg, 'string');

    const decV1 = await decryptEncryptedChatItem(encV1, keyMap);
    assert.equal(decV1.seq, 1);
    assert.equal(decV1.msgid, 'wc_rsa_v1');
    assert.equal(decV1.text.content, 'Version 1 encrypted payload');
    assert.equal(decV1.publickey_ver, 1);

    // Roundtrip with v2 key (key rotation)
    const plainV2 = {
      seq: 2,
      msgid: 'wc_rsa_v2',
      action: 'send',
      from: 'emp_alice',
      tolist: ['wm_colin'],
      roomid: 'wr_cobalt',
      msgtime: 1781236810000,
      msgtype: 'text',
      text: { content: 'Version 2 rotated key payload' },
    };
    const encV2 = encryptFixtureChatItem(plainV2, {
      publicKeyPem: pairV2.publicKey,
      publickeyVer: 2,
    });
    const decV2 = await decryptEncryptedChatItem(encV2, keyMap);
    assert.equal(decV2.msgid, 'wc_rsa_v2');
    assert.equal(decV2.text.content, 'Version 2 rotated key payload');
    assert.equal(decV2.publickey_ver, 2);

    // Error classification: missing_key_version
    assert.throws(
      () => decryptRandomKey(encV1.encrypt_random_key, 99, keyMap),
      (err) => err instanceof WecomDecryptError && err.code === 'missing_key_version' && err.errcode === 10004,
    );

    // Error classification: rsa_decrypt_failed (encrypted with different RSA key but tagged ver 1)
    const wrongKeyEnc = encryptFixtureChatItem(plainV1, {
      publicKeyPem: unrelatedPair.publicKey,
      publickeyVer: 1,
    });
    assert.throws(
      () => decryptRandomKey(wrongKeyEnc.encrypt_random_key, 1, keyMap),
      (err) => err instanceof WecomDecryptError && err.code === 'rsa_decrypt_failed' && err.errcode === 10006,
    );

    // Error classification: invalid_ciphertext (corrupted base64)
    assert.throws(
      () => decryptRandomKey('!!!not-base64!!!', 1, keyMap),
      (err) => err instanceof WecomDecryptError && err.code === 'invalid_ciphertext' && err.errcode === 10006,
    );

    // Loose permission warning on POSIX (0644 -> warns recommended 0600)
    if (process.platform !== 'win32') {
      await chmod(v2Path, 0o644);
      const looseWarnings = [];
      loadPrivateKeyMap({
        keyDir,
        logger: { warn: (msg) => looseWarnings.push(msg) },
      });
      assert.ok(looseWarnings.some((w) => w.includes('0600')));
      await chmod(v2Path, 0o600);
    }

    // Error classification: payload_decrypt_failed (tampered AES-GCM ciphertext)
    const tamperedBytes = Buffer.from(encV1.encrypt_chat_msg, 'base64');
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
    await assert.rejects(
      () =>
        decryptEncryptedChatItem(
          { ...encV1, encrypt_chat_msg: tamperedBytes.toString('base64') },
          keyMap,
        ),
      (err) => err instanceof WecomDecryptError && err.code === 'payload_decrypt_failed' && err.errcode === 10006,
    );
  });
});

// ── 2. Native command adapter protocol (simulated C bridge + real Node RSA-PKCS1 unwrap) ──

test('WeCom Sidecar native adapter: passes credentials via env, unwraps RSA key in Node, pipes to C bridge decrypt', async () => {
  const pairV1 = generateEphemeralRsaPair();
  const keyMap = loadPrivateKeyMap({ keys: { 1: pairV1.privateKey } });
  const randomKey = 'sdk-random-session-key-001';
  const encryptedRandomKey = crypto
    .publicEncrypt(
      { key: pairV1.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(randomKey, 'utf8'),
    )
    .toString('base64');

  const expectedMsg = {
    msgid: 'wc_native_1',
    action: 'send',
    from: 'wm_client',
    tolist: ['emp_owner'],
    roomid: 'wr_native',
    msgtime: 1781236900000,
    msgtype: 'text',
    text: { content: 'Decrypted via native bridge' },
  };
  const simulatedSdkCiphertext = Buffer.from(JSON.stringify(expectedMsg), 'utf8').toString('base64');

  const invocations = [];
  const adapter = createNativeCommandAdapter({
    corpId: 'ww_native_corp',
    secret: 'archive_secret_not_in_argv',
    binaryPath: '/opt/wecom/wecom_bridge',
    keyMap,
    async runProcess(binaryPath, args, opts) {
      invocations.push({ binaryPath, args, env: opts.env, stdin: opts.stdin });
      if (args[0] === 'getchatdata') {
        // Verify secret is passed via env, never CLI args
        assert.equal(args.includes('archive_secret_not_in_argv'), false);
        assert.equal(opts.env.WECOM_CORP_ID, 'ww_native_corp');
        assert.equal(opts.env.WECOM_ARCHIVE_SECRET, 'archive_secret_not_in_argv');
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            errcode: 0,
            errmsg: 'ok',
            chatdata: [
              {
                seq: 42,
                msgid: 'wc_native_1',
                publickey_ver: 1,
                encrypt_random_key: encryptedRandomKey,
                encrypt_chat_msg: simulatedSdkCiphertext,
              },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'decrypt') {
        const [receivedKey, receivedCipher] = opts.stdin.trim().split('\n');
        assert.equal(receivedKey, randomKey);
        assert.equal(receivedCipher, simulatedSdkCiphertext);
        return {
          exitCode: 0,
          stdout: Buffer.from(receivedCipher, 'base64').toString('utf8'),
          stderr: '',
        };
      }
      assert.fail(`Unexpected native command: ${args.join(' ')}`);
    },
  });

  const res = await adapter.getChatData({ seq: 0, limit: 10 });
  assert.equal(res.errcode, 0);
  assert.equal(res.nextSeq, 42);
  assert.equal(res.hasMore, false);
  assert.equal(res.chatdata.length, 1);
  assert.equal(res.chatdata[0].seq, 42);
  assert.equal(res.chatdata[0].msgid, 'wc_native_1');
  assert.equal(res.chatdata[0].text.content, 'Decrypted via native bridge');
  assert.equal(invocations.length, 2);

  // Verify upstream WeCom rate-limit error (45009) maps to retryable HTTP 429
  const rateLimitAdapter = createNativeCommandAdapter({
    corpId: 'ww_native_corp',
    secret: 'archive_secret',
    keyMap,
    async runProcess() {
      return {
        exitCode: 1,
        stdout: JSON.stringify({ errcode: 45009, errmsg: 'api freq out of limit' }),
        stderr: '',
      };
    },
  });
  await assert.rejects(
    () => rateLimitAdapter.getChatData({ seq: 0, limit: 10 }),
    (err) => err instanceof WecomSdkAdapterError && err.statusCode === 429 && err.errcode === 45009 && err.retryable === true,
  );
});

// ── 3. Sidecar HTTP contract: auth (401), corpId (403), validation (400), limit bounding, /health, /messages ──

test('WeCom Sidecar HTTP server: enforces Bearer auth, corpId, limit bounding, pagination & error responses', async () => {
  const pairV1 = generateEphemeralRsaPair();
  const keyMap = loadPrivateKeyMap({ keys: { 1: pairV1.privateKey } });

  const fixtureItems = [1, 2, 3, 4].map((n) =>
    encryptFixtureChatItem(
      {
        seq: n,
        msgid: `wc_http_${n}`,
        action: 'send',
        from: 'wm_user',
        tolist: ['emp_owner'],
        roomid: 'wr_room',
        msgtime: 1781236800000 + n * 1000,
        msgtype: 'text',
        text: { content: `Message ${n}` },
      },
      { publicKeyPem: pairV1.publicKey, publickeyVer: 1 },
    ),
  );

  const adapter = createFixtureAdapter({ items: fixtureItems, keyMap });
  const sidecar = createWecomSidecarServer({
    adapter,
    authToken: 'secret-sidecar-token-xyz',
    corpId: 'ww_allowed_corp',
    maxLimit: 2,
    defaultLimit: 2,
    host: '127.0.0.1',
    port: 0,
  });

  const addr = await sidecar.start();
  try {
    // 1. GET /health
    const healthRes = await fetch(`${addr.url}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.mode, 'fixture');
    assert.equal(healthBody.maxLimit, 2);
    assert.deepEqual(healthBody.keyVersions, ['1']);
    assert.equal(JSON.stringify(healthBody).includes('secret-sidecar-token-xyz'), false);

    // 2. Missing Bearer token -> 401
    const noAuthRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: 0, limit: 10 }),
    });
    assert.equal(noAuthRes.status, 401);
    assert.equal((await noAuthRes.json()).errcode, 40001);

    // 3. Wrong Bearer token -> 401
    const badAuthRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: 0, limit: 10 }),
    });
    assert.equal(badAuthRes.status, 401);
    assert.equal((await badAuthRes.json()).errcode, 40001);

    // 4. Wrong corpId -> 403
    const badCorpRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_other_corp', seq: 0, limit: 10 }),
    });
    assert.equal(badCorpRes.status, 403);
    assert.equal((await badCorpRes.json()).errcode, 60011);

    // 5. Invalid seq / limit / JSON -> 400
    const badSeqRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: -5, limit: 2 }),
    });
    assert.equal(badSeqRes.status, 400);
    assert.equal((await badSeqRes.json()).errcode, 40035);

    const badLimitRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: 0, limit: 0 }),
    });
    assert.equal(badLimitRes.status, 400);
    assert.equal((await badLimitRes.json()).errcode, 40035);

    const badJsonRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).errcode, 40035);

    // 6. Oversized limit (5000) is bounded to maxLimit=2 + pagination across /getchatdata & /messages alias
    const page1Res = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: 0, limit: 5000 }),
    });
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.errcode, 0);
    assert.equal(page1.errmsg, 'ok');
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextSeq, 2);
    assert.deepEqual(page1.chatdata.map((m) => m.msgid), ['wc_http_1', 'wc_http_2']);

    // Fetch page 2 via /messages alias
    const page2Res = await fetch(`${addr.url}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: page1.nextSeq, limit: 2 }),
    });
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.equal(page2.errcode, 0);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextSeq, 4);
    assert.deepEqual(page2.chatdata.map((m) => m.msgid), ['wc_http_3', 'wc_http_4']);

    // 7. Decrypt error (unknown publickey_ver=99) -> 500 with WeCom errcode 10004
    const pairV99 = generateEphemeralRsaPair();
    adapter.pushItems(
      encryptFixtureChatItem(
        {
          seq: 5,
          msgid: 'wc_missing_key',
          action: 'send',
          from: 'wm_user',
          tolist: ['emp_owner'],
          roomid: 'wr_room',
          msgtime: 1781236900000,
          msgtype: 'text',
          text: { content: 'Unreadable key version' },
        },
        { publicKeyPem: pairV99.publicKey, publickeyVer: 99 },
      ),
    );
    const errRes = await fetch(`${addr.url}/getchatdata`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-sidecar-token-xyz',
      },
      body: JSON.stringify({ corpId: 'ww_allowed_corp', seq: 4, limit: 2 }),
    });
    assert.equal(errRes.status, 500);
    const errBody = await errRes.json();
    assert.equal(errBody.errcode, 10004);
    assert.equal(errBody.error, 'missing_key_version');

    // 8. Verify file-backed fixture JSON loading (fixtures/sample-chatdata.json)
    const sampleFixtureAdapter = createFixtureAdapter({
      fixtureFile: new URL('../sidecars/wecom-msgaudit/fixtures/sample-chatdata.json', import.meta.url).pathname,
    });
    const sampleHealth = await sampleFixtureAdapter.health();
    assert.equal(sampleHealth.ok, true);
    assert.equal(sampleHealth.itemCount, 2);
    const samplePage = await sampleFixtureAdapter.getChatData({ seq: 0, limit: 10 });
    assert.equal(samplePage.errcode, 0);
    assert.equal(samplePage.chatdata.length, 2);
    assert.equal(samplePage.chatdata[1].msgtype, 'file');
  } finally {
    await sidecar.stop();
  }
});

// ── 4. End-to-End: Live HTTP Sidecar (fixture mode + real RSA) <-> Real wecom-collector.mjs <-> SQLite Store ──

test('WeCom Sidecar E2E: real wecom-collector syncs via sidecarUrl with seq pagination, dedupe, recall, file gaps & identity attrs', async () => {
  const pairV1 = generateEphemeralRsaPair();
  const pairV2 = generateEphemeralRsaPair();
  const keyMap = loadPrivateKeyMap({
    keys: {
      1: pairV1.privateKey,
      2: pairV2.privateKey,
    },
  });

  const encV1 = (msg) => encryptFixtureChatItem(msg, { publicKeyPem: pairV1.publicKey, publickeyVer: 1 });
  const encV2 = (msg) => encryptFixtureChatItem(msg, { publicKeyPem: pairV2.publicKey, publickeyVer: 2 });

  const fixtureQueue = [
    // Page 1 (seq 1, 2): approved file message + unapproved room message (should be filtered out)
    encV1({
      seq: 1,
      msgid: 'wc_e2e_file_1',
      action: 'send',
      from: 'wm_colin_e2e',
      tolist: ['emp_alice'],
      roomid: 'wr_cobalt_deal',
      msgtime: 1781236800, // 10-digit unix seconds
      msgtype: 'file',
      file: {
        filename: 'Cobalt_TermSheet_2026.pdf',
        fileext: 'pdf',
        filesize: 314572,
        md5sum: 'e2emd5pdf001',
        sdkfileid: 'sdk_file_pdf_001',
      },
    }),
    encV1({
      seq: 2,
      msgid: 'wc_e2e_filtered_2',
      action: 'send',
      from: 'emp_other',
      tolist: ['emp_anyone'],
      roomid: 'wr_unapproved_random',
      msgtime: 1781236810000,
      msgtype: 'text',
      text: { content: '未授权群聊消息不应入库' },
    }),
    // Page 2 (seq 3, 4): encrypted with rotated v2 key!
    encV2({
      seq: 3,
      msgid: 'wc_e2e_alice_3',
      action: 'send',
      from: 'emp_alice',
      tolist: ['wm_colin_e2e'],
      roomid: 'wr_cobalt_deal',
      msgtime: 1781236820000,
      msgtype: 'text',
      text: { content: '已收到条款清单，正在法务复核。' },
    }),
    encV2({
      seq: 4,
      msgid: 'wc_e2e_colin_4',
      action: 'send',
      from: 'wm_colin_e2e',
      tolist: ['emp_alice'],
      roomid: 'wr_cobalt_deal',
      msgtime: 1781236830000,
      msgtype: 'text',
      text: { content: '周四下午五点前需要签署最终版本。' },
    }),
  ];

  const adapter = createFixtureAdapter({ items: fixtureQueue, keyMap });
  const sidecar = createWecomSidecarServer({
    adapter,
    authToken: 'e2e-sidecar-bearer-token',
    corpId: 'ww_cobalt_e2e',
    maxLimit: 100,
    host: '127.0.0.1',
    port: 0,
  });

  const addr = await sidecar.start();

  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'wecom-e2e.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      // Pre-seed Alice's email identity so we also verify R2 authoritative email auto-merge
      const seedAlice = await store.ingestSources({
        connection: { id: 'conn_email_seed', channel: 'email' },
        sources: [
          {
            nativeId: 'email-seed-alice',
            channel: 'email',
            occurredAt: '2026-06-12T08:00:00.000Z',
            sender: { channel: 'email', nativeId: 'alice@briefdesk.local', displayName: 'Alice Wang' },
            text: 'Alice internal email seed',
          },
        ],
      });
      const aliceEmailPersonId = seedAlice.sources[0].personId;

      const collector = createWecomCollector({
        store,
        batchSize: 2, // Forces 2-page seq pagination across real HTTP sidecar
        baseRetryMs: 5,
        maxRetryMs: 20,
        now: () => Date.parse('2026-06-12T12:00:00.000Z'),
        connectionConfig: {
          id: 'conn_wecom_sidecar_e2e',
          corpId: 'ww_cobalt_e2e',
          tenantKey: 'ww_cobalt_e2e',
          displayName: '企微 Sidecar E2E',
          sidecarUrl: addr.url,
          sidecarToken: 'e2e-sidecar-bearer-token',
          approvedRooms: [
            { roomId: 'wr_cobalt_deal', projectId: 'proj_cobalt', projectName: 'Project Cobalt' },
          ],
          approvedMembers: ['emp_alice', 'wm_colin_e2e'],
        },
        async getExternalContact(id) {
          if (id === 'wm_colin_e2e') {
            return {
              external_contact: {
                external_userid: 'wm_colin_e2e',
                name: 'Colin Ryan',
                type: 1,
                corp_name: 'Cobalt Capital',
              },
              follow_user: [
                {
                  userid: 'emp_alice',
                  remark: 'Colin 交易负责人',
                  remark_corp_name: 'Cobalt 资本',
                  remark_mobiles: ['138-0013-8000'],
                },
              ],
            };
          }
          return null;
        },
        async getInternalUser(id) {
          if (id === 'emp_alice') {
            return {
              userid: 'emp_alice',
              name: 'Alice Wang',
              biz_mail: 'alice@briefdesk.local',
              position: 'Managing Director',
            };
          }
          return null;
        },
      });

      // Round 1: multi-page sync (seq 0 -> 2 -> 4), RSA v1 + v2 decryption, scope filtering
      const r1 = await collector.syncAll();
      assert.equal(r1.ok, true);
      assert.equal(r1.previousSeq, 0);
      assert.equal(r1.seq, 4);
      assert.equal(r1.pagesFetched, 2);
      assert.equal(r1.fetchedCount, 4);
      assert.equal(r1.filteredOutCount, 1);
      assert.equal(r1.createdCount, 3);
      assert.equal(r1.deduplicatedCount, 0);
      assert.equal(r1.coverageStatus, 'complete');

      const cursor1 = store.getSyncCursor('conn_wecom_sidecar_e2e', 'wecom_seq');
      assert.equal(cursor1.coverageStatus, 'complete');
      assert.equal(cursor1.parsedValue.seq, 4);

      // Verify file attachment coverage gap on wc_e2e_file_1
      const svFile = store.db
        .prepare("SELECT * FROM source_version WHERE native_id = 'wecom:wc_e2e_file_1'")
        .get();
      assert.ok(svFile);
      const evFile = await readEvidenceFile(store.vaultDir, svFile.file_path, svFile.content_hash);
      assert.equal(evFile.metadata.hasUnparsedAttachments, true);
      assert.equal(evFile.metadata.attachments[0].filename, 'Cobalt_TermSheet_2026.pdf');
      assert.equal(evFile.metadata.attachments[0].parsed, false);
      assert.equal(evFile.metadata.attachments[0].status, 'unparsed');
      assert.ok(evFile.metadata.coverageGaps.some((g) => g.includes('Cobalt_TermSheet_2026.pdf')));

      // Verify identity attributes written for external contact Colin
      const colinSrc = r1.sources.find((s) => s.nativeId === 'wecom:wc_e2e_file_1');
      const colinPerson = store.getPerson(colinSrc.personId);
      assert.equal(colinPerson.identities[0].channel, 'wecom');
      assert.equal(colinPerson.identities[0].native_id, 'wm_colin_e2e');
      assert.ok(colinPerson.attrs.some((a) => a.type === 'external_userid' && a.raw_value === 'wm_colin_e2e'));
      assert.ok(colinPerson.attrs.some((a) => a.type === 'wecom_type' && a.raw_value === '1'));
      assert.ok(colinPerson.attrs.some((a) => a.type === 'corp_name' && a.raw_value === 'Cobalt Capital'));
      assert.ok(colinPerson.attrs.some((a) => a.type === 'remark_corp_name' && a.raw_value === 'Cobalt 资本'));
      assert.ok(
        colinPerson.attrs.some(
          (a) =>
            a.type === 'phone' &&
            a.source === 'wecom_remark' &&
            a.authority === 'observed' &&
            a.norm_value === '13800138000',
        ),
      );

      // Verify Alice R2 auto-merge + internal directory attributes
      const aliceSrc = r1.sources.find((s) => s.nativeId === 'wecom:wc_e2e_alice_3');
      assert.equal(aliceSrc.personId, aliceEmailPersonId);
      const alicePerson = store.getPerson(aliceEmailPersonId);
      assert.equal(alicePerson.identities.length, 2);
      assert.ok(
        alicePerson.attrs.some(
          (a) => a.type === 'email' && a.norm_value === 'alice@briefdesk.local' && a.authority === 'authoritative',
        ),
      );
      assert.ok(alicePerson.attrs.some((a) => a.type === 'title' && a.raw_value === 'Managing Director'));

      // Round 2: overlapping message (same msgid wc_e2e_alice_3 at seq 5) + new message at seq 6 -> verifies dedupe
      adapter.pushItems([
        encV2({
          seq: 5,
          msgid: 'wc_e2e_alice_3', // duplicate msgid
          action: 'send',
          from: 'emp_alice',
          tolist: ['wm_colin_e2e'],
          roomid: 'wr_cobalt_deal',
          msgtime: 1781236820000,
          msgtype: 'text',
          text: { content: '已收到条款清单，正在法务复核。' },
        }),
        encV1({
          seq: 6,
          msgid: 'wc_e2e_new_6',
          action: 'send',
          from: 'wm_colin_e2e',
          tolist: ['emp_alice'],
          roomid: 'wr_cobalt_deal',
          msgtime: 1781236850000,
          msgtype: 'text',
          text: { content: '补充说明：报价有效期至本月底。' },
        }),
      ]);

      const r2 = await collector.syncAll();
      assert.equal(r2.ok, true);
      assert.equal(r2.previousSeq, 4);
      assert.equal(r2.seq, 6);
      assert.equal(r2.createdCount, 1);
      assert.equal(r2.deduplicatedCount, 1);

      const aliceWecomIdent = store.db
        .prepare("SELECT * FROM identity WHERE channel = 'wecom' AND native_id = 'emp_alice'")
        .get();
      assert.equal(aliceWecomIdent.message_count, 1); // deduped, not double-counted

      // Round 3: create a published work item citing wc_e2e_colin_4, then push an RSA-encrypted recall event
      const sv4 = store.db
        .prepare("SELECT id, sender_identity_id FROM source_version WHERE native_id = 'wecom:wc_e2e_colin_4'")
        .get();
      const wi = store.upsertWorkItem({
        publishKey: 'wi:wecom-sidecar-e2e-recall',
        personId: colinSrc.personId,
        status: 'published',
        title: 'Cobalt 最终版本签署截止时间',
        summary: '周四下午五点前需要签署最终版本',
        candidate: {
          title: 'Cobalt 最终版本签署截止时间',
          citations: [{ sourceId: sv4.id, version: 1, quote: '周四下午五点前需要签署最终版本' }],
        },
        citations: [{ sourceVersionId: sv4.id, quote: '周四下午五点前需要签署最终版本' }],
      });

      adapter.pushItems([
        encV2({
          seq: 7,
          msgid: 'wc_e2e_recall_7',
          action: 'recall',
          from: 'wm_colin_e2e',
          tolist: ['emp_alice'],
          roomid: 'wr_cobalt_deal',
          msgtime: 1781236900000,
          msgtype: 'revoke',
          revoke: { pre_msgid: 'wc_e2e_colin_4' },
        }),
      ]);

      const r3 = await collector.syncAll();
      assert.equal(r3.ok, true);
      assert.equal(r3.previousSeq, 6);
      assert.equal(r3.seq, 7);
      assert.equal(r3.retractedCount, 1);
      assert.equal(r3.invalidatedWorkItems, 1);

      const wiAfterRecall = await store.getWorkItemWithEvidence(wi.id);
      assert.equal(wiAfterRecall.status, 'stale');
      assert.equal(wiAfterRecall.evidence[0].retracted, true);

      // Round 4: verify wrong sidecarToken returns 401 -> collector marks revoked & coverageStatus='gap'
      const unauthorizedCollector = createWecomCollector({
        store,
        maxRetries: 0,
        connectionConfig: {
          id: 'conn_wecom_sidecar_unauth',
          corpId: 'ww_cobalt_e2e',
          sidecarUrl: addr.url,
          sidecarToken: 'invalid-token',
          approvedRooms: ['wr_cobalt_deal'],
        },
      });
      const rUnauth = await unauthorizedCollector.syncAll();
      assert.equal(rUnauth.ok, false);
      assert.equal(rUnauth.revoked, true);
      assert.equal(rUnauth.coverageStatus, 'gap');
    } finally {
      store.close();
      await sidecar.stop();
    }
  });
});
