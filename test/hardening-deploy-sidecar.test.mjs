import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNativeCommandAdapter, WecomSdkAdapterError } from '../sidecars/wecom-msgaudit/src/adapters/sdk-adapter.mjs';
import { decryptRandomKey, encryptFixtureChatItem, WecomDecryptError } from '../sidecars/wecom-msgaudit/src/decrypt.mjs';
import { createWecomSidecarServer } from '../sidecars/wecom-msgaudit/src/server.mjs';
import { createEncryptedBackup, restoreEncryptedBackup } from '../src/db/backup.mjs';
import { formatRollbackCommand, getMigrationStatus, runMigrations } from '../src/db/migrations.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'src/cli.mjs');
const authHeaders = { authorization: 'Bearer fixture-token', 'content-type': 'application/json' };
const notifierKeys = [
  'BRIEFDESK_SCHEDULER_ENABLED',
  'BRIEFDESK_SCHEDULER_INTERVAL_MS',
  'BRIEFDESK_INSTANCE_URL',
  'BRIEFDESK_FEISHU_NOTIFY_APP_ID',
  'BRIEFDESK_FEISHU_NOTIFY_APP_SECRET',
  'BRIEFDESK_FEISHU_NOTIFY_APPROVED_OPEN_IDS',
  'BRIEFDESK_NOTIFY_FEISHU_APP_ID',
  'BRIEFDESK_NOTIFY_FEISHU_APP_SECRET',
  'BRIEFDESK_NOTIFY_APPROVED_OPEN_IDS',
  'BRIEFDESK_NOTIFY_DEFAULT_OPEN_ID',
  'BRIEFDESK_NOTIFY_ALLOWED_SCOPES',
  'BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS',
  'BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN',
];

async function tempDir(t) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'briefdesk-h4-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function executable(path, source) {
  await fs.writeFile(path, source, { mode: 0o755 });
  return path;
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function waitFor(predicate) {
  for (let n = 0; n < 150; n += 1) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for the fixture process');
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function dispatch(server, { seq, url = '/getchatdata', method = 'POST' } = {}) {
  const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify({ seq }))] : []);
  Object.assign(req, { url, method, headers: authHeaders, httpVersionMajor: 1, httpVersionMinor: 1 });
  const res = new ServerResponse(req);
  const socket = new PassThrough();
  res.assignSocket(socket);
  const chunks = [];
  socket.on('data', chunk => chunks.push(chunk));
  const result = new Promise(resolve => {
    res.once('finish', () => {
      const wire = Buffer.concat(chunks).toString('utf8');
      const headerEnd = wire.indexOf('\r\n\r\n');
      const headers = Object.fromEntries(wire.slice(0, headerEnd).split('\r\n').slice(1).map(line => {
        const separator = line.indexOf(':');
        return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()];
      }));
      resolve({ status: res.statusCode, headers, body: JSON.parse(wire.slice(headerEnd + 4)) });
    });
  });
  server.emit('request', req, res);
  return { result, disconnect: () => socket.destroy() };
}

test('P0-2, P1-11, P1-12, P2-4 | deployment protects access/error logs and TLS ports, wires Worker env and shares an external network', async () => {
  const [caddy, base, tls, sidecar, dockerfile, readme, sidecarReadme] = await Promise.all([
    'deploy/docker/Caddyfile',
    'deploy/docker/docker-compose.yml',
    'deploy/docker/docker-compose.tls.yml',
    'sidecars/wecom-msgaudit/docker-compose.wecom.yml',
    'sidecars/wecom-msgaudit/Dockerfile',
    'docs/guides/deployment.md',
    'sidecars/wecom-msgaudit/README.md',
  ].map(file => fs.readFile(join(root, file), 'utf8')));
  assert.match(caddy, /^\s*admin off$/m);
  const encoders = [...caddy.matchAll(/format filter \{([^}]+)\}/g)].map(match => match[1]);
  assert.equal(encoders.length, 2);
  for (const encoder of encoders) {
    assert.match(encoder, /wrap json/);
    assert.match(encoder, /request>headers>X-Briefdesk-Admin-Key delete/);
    assert.match(encoder, /request>headers>X-Admin-Key delete/);
  }
  assert.match(base, /^  api:\n[\s\S]+?^    ports:/m);
  assert.match(tls, /^  api:\n    ports: !reset \[\]$/m);
  assert.match(readme, /caddy validate[^\n]+&&[\s\S]+restart caddy/);
  assert.doesNotMatch(readme, /caddy reload/);
  const workerService = base.slice(base.indexOf('\n  worker:\n'));
  for (const key of notifierKeys) {
    assert.ok(workerService.includes(`${key}: "\${${key}:-`), key);
  }
  assert.match(workerService, /BRIEFDESK_NOTIFY_FEISHU_APP_SECRET:-\$\{BRIEFDESK_FEISHU_NOTIFY_APP_SECRET:-\}/);
  for (const file of [tls, sidecar]) {
    assert.match(file, /^networks:\n  briefdesk_internal:\n    name: briefdesk_internal\n    external: true$/m);
  }
  assert.match(dockerfile, /useradd --uid 10001 --gid 10001/);
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.match(sidecar, /\/run\/secrets\/wecom-keys:ro/);
  assert.match(sidecarReadme, /10001:10001/);
  assert.match(sidecarReadme, /docker network create briefdesk_internal/);
});

function rsaPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

async function createBridge(t) {
  const dir = await tempDir(t);
  const pair = rsaPair();
  const envelope = encryptFixtureChatItem({ seq: 1 }, { publicKeyPem: pair.publicKey, publickeyVer: 1 });
  const marker = join(dir, 'pid');
  const binary = await executable(join(dir, 'bridge'), `#!/bin/sh
case "$2" in
  0) exec /bin/cat "$0.batch" ;;
  1) exec head -c 8388609 /dev/zero ;;
  2) exec head -c 65537 /dev/zero >&2 ;;
  6) exit 19 ;;
esac
exec ${quote(process.execPath)} "$0.mjs" "$@"
`);
  await fs.writeFile(`${binary}.batch`, JSON.stringify({ errcode: 0, chatdata: [envelope] }));
  await fs.writeFile(`${binary}.mjs`, `
    import fs from 'node:fs';
    const seq = process.argv[3];
    if (seq === '3') {
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ errcode: 0, chatdata: [{ seq: 5 }] }));
    }
  `);
  return {
    marker,
    options: { binaryPath: binary, corpId: 'wwtest', secret: 'fixture-secret', keyMap: new Map([['1', pair.privateKey]]) },
  };
}

test('P0-11 | an asynchronous EPIPE on child.stdin rejects once and allows another request', async t => {
  const { options } = await createBridge(t);
  const spawn = childProcess.spawn;
  const pipeError = Object.assign(new Error('pipe closed'), { code: 'EPIPE' });
  let kills = 0;
  const child = new EventEmitter();
  child.stdin = new Writable({ write(_buffer, _encoding, callback) { callback(pipeError); } });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = signal => {
    kills += 1;
    queueMicrotask(() => child.emit('close', null, signal));
    return true;
  };
  const mockedSpawn = t.mock.method(childProcess, 'spawn', (...args) => args[1][0] === 'decrypt' ? child : spawn(...args));
  syncBuiltinESMExports();
  const adapter = createNativeCommandAdapter({ ...options, maxConcurrentBatches: 1 });
  try {
    await assert.rejects(adapter.getChatData(), error => error.code === 'native_bridge_stdin_failed' && error.cause === pipeError);
    child.stdin.emit('error', pipeError);
    assert.equal(kills, 1);
  } finally {
    mockedSpawn.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await adapter.getChatData({ seq: 4 })).nextSeq, 5);
});

test('P0-11 and P2-2 | real child early exit, timeout and oversized streams release the batch slot', async t => {
  const { options } = await createBridge(t);
  const adapter = createNativeCommandAdapter({ ...options, maxConcurrentBatches: 1 });
  await assert.rejects(adapter.getChatData({ seq: 6 }), { code: 'native_bridge_failed' });
  for (const seq of [1, 2]) {
    await assert.rejects(adapter.getChatData({ seq }), { code: 'native_bridge_output_limit' });
  }
  const timeout = createNativeCommandAdapter({ ...options, commandTimeoutMs: 150 });
  await assert.rejects(timeout.getChatData({ seq: 3 }), { code: 'native_bridge_timeout', statusCode: 504 });
  assert.equal((await adapter.getChatData({ seq: 4 })).nextSeq, 5);
  const missing = createNativeCommandAdapter({ ...options, binaryPath: `${options.binaryPath}.missing` });
  await assert.rejects(missing.getChatData(), { code: 'native_bridge_missing' });
});

test('P2-2 | an HTTP disconnect kills the child and frees a globally bounded batch slot', async t => {
  const { options, marker } = await createBridge(t);
  const adapter = createNativeCommandAdapter({ ...options, maxConcurrentBatches: 1 });
  const sidecar = createWecomSidecarServer({ authToken: 'fixture-token', port: 0, adapter, logger: null });
  const client = dispatch(sidecar.server, { seq: 3 });
  t.after(client.disconnect);
  await waitFor(() => existsSync(marker));
  const pid = Number(await fs.readFile(marker, 'utf8'));
  const busy = await dispatch(sidecar.server, { seq: 4 }).result;
  assert.equal(busy.status, 503);
  assert.equal(busy.headers['retry-after'], '1');
  assert.equal(busy.body.error, 'native_bridge_busy');
  client.disconnect();
  await waitFor(() => !processExists(pid));
  const next = await dispatch(sidecar.server, { seq: 4 }).result;
  assert.equal(next.status, 200);
  assert.equal(next.body.nextSeq, 5);
});

test('P2-2 | a common deadline covers all decrypts in a batch', async () => {
  const pair = rsaPair();
  const item = encryptFixtureChatItem({ seq: 1 }, { publicKeyPem: pair.publicKey, publickeyVer: 1 });
  const commands = [];
  const adapter = createNativeCommandAdapter({
    corpId: 'wwtest', secret: 'test', keyMap: new Map([['1', pair.privateKey]]),
    commandTimeoutMs: 2000, batchTimeoutMs: 500,
    async runProcess(_binary, [command], { signal }) {
      commands.push(command);
      if (command === 'getchatdata') {
        return { exitCode: 0, stdout: JSON.stringify({ chatdata: [item, { ...item, seq: 2 }] }) };
      }
      await delay(310, undefined, { signal });
      return { exitCode: 0, stdout: '{"msgtype":"text"}' };
    },
  });
  await assert.rejects(adapter.getChatData(), { code: 'native_bridge_timeout' });
  assert.deepEqual(commands, ['getchatdata', 'decrypt', 'decrypt']);
});

test('P2-2 | native C bridge rejects oversized lines and slices before emitting SDK data', async t => {
  const dir = await tempDir(t);
  const archiveJson = '{"errcode":0,"chatdata":[]}';
  const output = join(dir, 'wecom_bridge');
  await fs.writeFile(join(dir, 'WeWorkFinanceSdk_C.h'), `
    typedef struct { const char *content; int len; } Slice_t;
    typedef void WeWorkFinanceSdk_t;
    static Slice_t *NewSlice(void) { return calloc(1, sizeof(Slice_t)); }
    static void FreeSlice(Slice_t *s) { free(s); }
    static const char *GetContentFromSlice(Slice_t *s) { return s->content; }
    static int GetSliceLen(Slice_t *s) { return s->len; }
    static WeWorkFinanceSdk_t *NewSdk(void) { return malloc(1); }
    static void DestroySdk(WeWorkFinanceSdk_t *sdk) { free(sdk); }
    static int Init(WeWorkFinanceSdk_t *sdk, const char *corp, const char *secret) {
      (void)sdk; (void)corp; (void)secret; return 0;
    }
    static int DecryptData(const char *key, const char *msg, Slice_t *slice) {
      (void)key; (void)msg;
      slice->content = ${JSON.stringify(archiveJson)};
      slice->len = getenv("H4_OVERSIZE") ? (8 * 1024 * 1024) : (int)strlen(slice->content);
      return 0;
    }
    static int GetChatData(WeWorkFinanceSdk_t *sdk, unsigned long long seq, unsigned int limit,
                           const char *proxy, const char *password, int timeout, Slice_t *slice) {
      (void)sdk; (void)seq; (void)limit; (void)proxy; (void)password; (void)timeout;
      return DecryptData("", "", slice);
    }
  `);
  await run('cc', ['-Wall', '-Wextra', '-Werror', '-std=c11', '-I', dir,
    join(root, 'sidecars/wecom-msgaudit/native/wecom_bridge.c'), '-o', output]);
  const env = { ...process.env, WECOM_CORP_ID: 'wwtest', WECOM_ARCHIVE_SECRET: 'fixture' };
  const good = spawnSync(output, ['decrypt'], { input: 'key\npayload\n', encoding: 'utf8', env });
  assert.equal(good.status, 0);
  assert.equal(good.stdout.trim(), archiveJson);
  for (const input of [`${'x'.repeat(4097)}\nmsg\n`, `key\n${'x'.repeat(2 * 1024 * 1024 + 1)}\n`, 'key\0data\nmsg\n']) {
    const result = spawnSync(output, ['decrypt'], { input, encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).errcode, 10000);
  }
  for (const args of [['decrypt'], ['getchatdata', '0', '1']]) {
    const result = spawnSync(output, args, { input: 'key\npayload\n', encoding: 'utf8', env: { ...env, H4_OVERSIZE: '1' } });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).errcode, 10002);
    assert.ok(result.stdout.length < 200);
  }
});

test('P2-2 | native C bridge persistent worker handles multi-item batch in one process with single SDK Init', async t => {
  const dir = await tempDir(t);
  const pair = rsaPair();
  const env1 = encryptFixtureChatItem({ seq: 1, msgid: 'w1', action: 'send', msgtype: 'text', text: { content: 'hello-1' } }, { publicKeyPem: pair.publicKey, publickeyVer: 1 });
  const env2 = encryptFixtureChatItem({ seq: 2, msgid: 'w2', action: 'send', msgtype: 'text', text: { content: 'hello-2' } }, { publicKeyPem: pair.publicKey, publickeyVer: 1 });
  const batchJson = JSON.stringify({ errcode: 0, errmsg: 'ok', chatdata: [env1, env2] });
  const batchFile = join(dir, 'batch.json');
  const initCountFile = join(dir, 'init-count.txt');
  await fs.writeFile(batchFile, batchJson, 'utf8');

  const output = join(dir, 'wecom_bridge_worker');
  await fs.writeFile(join(dir, 'WeWorkFinanceSdk_C.h'), `
    typedef struct { char *content; int len; int owned; } Slice_t;
    typedef void WeWorkFinanceSdk_t;
    static Slice_t *NewSlice(void) { return calloc(1, sizeof(Slice_t)); }
    static void FreeSlice(Slice_t *s) { if (s && s->owned) free(s->content); free(s); }
    static const char *GetContentFromSlice(Slice_t *s) { return s->content; }
    static int GetSliceLen(Slice_t *s) { return s->len; }
    static WeWorkFinanceSdk_t *NewSdk(void) { return malloc(1); }
    static void DestroySdk(WeWorkFinanceSdk_t *sdk) { free(sdk); }
    static int Init(WeWorkFinanceSdk_t *sdk, const char *corp, const char *secret) {
      (void)sdk; (void)corp; (void)secret;
      FILE *f = fopen(${JSON.stringify(initCountFile)}, "a");
      if (f) { fputs("1\\n", f); fclose(f); }
      return 0;
    }
    static int DecryptData(const char *key, const char *msg, Slice_t *slice) {
      (void)key;
      /* Echo fixture JSON carrying the ciphertext length to prove roundtrip */
      char *buf = malloc(128);
      int n = snprintf(buf, 128, "{\\"msgtype\\":\\"text\\",\\"text\\":{\\"content\\":\\"dec-%zu\\"}}", strlen(msg));
      slice->content = buf;
      slice->len = n;
      slice->owned = 1;
      return 0;
    }
    static int GetChatData(WeWorkFinanceSdk_t *sdk, unsigned long long seq, unsigned int limit,
                           const char *proxy, const char *password, int timeout, Slice_t *slice) {
      (void)sdk; (void)seq; (void)limit; (void)proxy; (void)password; (void)timeout;
      FILE *f = fopen(${JSON.stringify(batchFile)}, "rb");
      if (!f) return 10002;
      fseek(f, 0, SEEK_END);
      long sz = ftell(f);
      fseek(f, 0, SEEK_SET);
      char *buf = malloc((size_t)sz + 1);
      size_t rd = fread(buf, 1, (size_t)sz, f);
      fclose(f);
      buf[rd] = '\\0';
      slice->content = buf;
      slice->len = (int)rd;
      slice->owned = 1;
      return 0;
    }
  `);

  await run('cc', ['-Wall', '-Wextra', '-Werror', '-std=c11', '-I', dir,
    join(root, 'sidecars/wecom-msgaudit/native/wecom_bridge.c'), '-o', output]);

  const adapter = createNativeCommandAdapter({
    binaryPath: output,
    corpId: 'wwtest',
    secret: 'fixture-secret',
    keyMap: new Map([['1', pair.privateKey]]),
    persistentWorker: true,
  });

  const res = await adapter.getChatData({ seq: 0, limit: 10 });
  assert.equal(res.errcode, 0);
  assert.equal(res.nextSeq, 2);
  assert.equal(res.chatdata.length, 2);
  assert.match(res.chatdata[0].text.content, /^dec-\d+$/);
  assert.match(res.chatdata[1].text.content, /^dec-\d+$/);

  const inits = (await fs.readFile(initCountFile, 'utf8')).trim().split('\n');
  assert.equal(inits.length, 1);
});

test('P2-1 | exact RSA modulus byte length is checked before OpenSSL, and HTTP errors redact underlying text', async () => {
  const pair = rsaPair();
  const keys = new Map([['1', pair.privateKey]]);
  for (const length of [0, 255, 257]) {
    assert.throws(() => decryptRandomKey(Buffer.alloc(length).toString('base64'), 1, keys),
      error => error.code === 'invalid_ciphertext' && !error.cause);
  }
  assert.throws(() => decryptRandomKey(Buffer.alloc(256).toString('base64'), 1, keys), { code: 'rsa_decrypt_failed' });

  const internal = 'OpenSSL system error /private/path key-super-secret';
  let throwHealth = false;
  const sidecar = createWecomSidecarServer({
    authToken: 'fixture-token', port: 0, logger: null,
    adapter: {
      mode: 'native',
      async health() {
        if (throwHealth) throw new Error(internal);
        return { ok: false, issues: [internal], binaryPath: internal, errmsg: internal };
      },
      async getChatData({ seq }) {
        if (seq === 0) throw new WecomDecryptError(internal, { code: 'rsa_decrypt_failed' });
        if (seq === 1) throw new WecomSdkAdapterError(internal, { code: 'upstream_rate_limited', errcode: 45009, statusCode: 429, retryAfterSec: 5 });
        throw new Error(internal);
      },
    },
  });
  const decrypt = await dispatch(sidecar.server, { seq: 0 }).result;
  const rate = await dispatch(sidecar.server, { seq: 1 }).result;
  const unknown = await dispatch(sidecar.server, { seq: 2 }).result;
  const health = await dispatch(sidecar.server, { url: '/health', method: 'GET' }).result;
  throwHealth = true;
  const healthThrown = await dispatch(sidecar.server, { url: '/health', method: 'GET' }).result;
  assert.equal(decrypt.status, 500);
  assert.equal(rate.status, 429);
  assert.equal(rate.headers['retry-after'], '5');
  assert.equal(health.status, 503);
  for (const { body } of [decrypt, rate, unknown, health, healthThrown]) {
    assert.equal(body.errmsg, 'WeCom sidecar operation failed');
    assert.doesNotMatch(JSON.stringify(body), /OpenSSL|private\/path|key-super-secret/);
  }
});

async function createPaths(dir) {
  const paths = {
    app: join(dir, 'app & bundles'),
    logs: join(dir, 'custom logs'),
    data: join(dir, 'data'),
    keys: join(dir, 'keys'),
    backups: join(dir, 'backups'),
    plists: join(dir, 'LaunchDaemons'),
  };
  await Promise.all(Object.values(paths).map(path => fs.mkdir(path)));
  return paths;
}

function pathArgs(paths) {
  return [
    '--app-dir', paths.app, '--data-dir', paths.data, '--keys-dir', paths.keys,
    '--backup-dir', paths.backups, '--log-dir', paths.logs, '--plist-dir', paths.plists,
  ];
}

test('P0-12 | CLI checks all parents and canonical backup overlaps before deleting the first file', async t => {
  const dir = await tempDir(t);
  const paths = await createPaths(dir);
  const db = join(paths.data, 'db');
  const vault = join(paths.data, 'vault');
  await fs.mkdir(vault);
  await fs.writeFile(db, 'old database');
  const backup = join(paths.backups, 'master.key');
  await fs.writeFile(backup, 'retained');
  const alias = join(dir, 'key-parent');
  await fs.symlink(paths.backups, alias);
  const flags = ['uninstall', '--confirm', '--purge-data', '--data-dir', paths.data, '--db', db, '--vault', vault];
  await assert.rejects(run(process.execPath, [cli, ...flags, '--key-file', join(alias, 'master.key'), '--backup-dir', paths.backups]),
    { stderr: /清理路径经过符号链接/ });
  const insideVault = join(vault, 'kept');
  await fs.mkdir(insideVault);
  const aliasedBackup = join(dir, 'kept-backup');
  await fs.symlink(insideVault, aliasedBackup);
  await assert.rejects(run(process.execPath, [cli, ...flags, '--key-file', join(paths.keys, 'master.key'), '--backup-dir', aliasedBackup]),
    { stderr: /清理路径与备份目录重叠/ });
  const aliasInsideVault = join(vault, 'external-backups');
  await fs.symlink(paths.backups, aliasInsideVault);
  await assert.rejects(run(process.execPath, [cli, ...flags, '--key-file', join(paths.keys, 'master.key'), '--backup-dir', aliasInsideVault]),
    { stderr: /清理路径与备份目录重叠/ });
  assert.equal(await fs.readFile(db, 'utf8'), 'old database');
  assert.equal(await fs.readFile(backup, 'utf8'), 'retained');
  assert.ok(existsSync(insideVault));
});

function seedDb(dbPath, value) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE fixture (value TEXT)');
    db.prepare('INSERT INTO fixture VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

async function createBackupFixture(dir) {
  const source = join(dir, 'source');
  const target = await createPaths(dir);
  const input = { dbPath: join(source, 'sqlite'), vaultDir: join(source, 'vault'), keyFilePath: join(source, 'key') };
  await fs.mkdir(input.vaultDir, { recursive: true });
  seedDb(input.dbPath, 'new database');
  await fs.writeFile(join(input.vaultDir, 'evidence'), 'new vault');
  const newKey = randomBytes(32).toString('hex');
  await fs.writeFile(input.keyFilePath, newKey);
  const recoveryKey = randomBytes(32);
  const backupPath = join(target.backups, 'pristine.bdbak');
  await createEncryptedBackup({ ...input, recoveryKey, outputPath: backupPath });

  const targetDbPath = join(target.data, 'sqlite');
  const targetVaultDir = join(target.data, 'vault');
  const targetKeyFilePath = join(target.keys, 'master.key');
  await fs.mkdir(targetVaultDir);
  seedDb(targetDbPath, 'old database');
  await fs.writeFile(join(targetVaultDir, 'evidence'), 'old vault');
  await fs.writeFile(targetKeyFilePath, randomBytes(32).toString('hex'));
  const sidecars = ['-wal', '-shm', '-journal'].map(suffix => `${targetDbPath}${suffix}`);
  for (const file of sidecars) await fs.writeFile(file, `old ${file}`);
  const oldSet = [targetDbPath, join(targetVaultDir, 'evidence'), targetKeyFilePath, ...sidecars];
  const content = await Promise.all(oldSet.map(file => fs.readFile(file)));
  return {
    args: { backupPath, recoveryKey, targetDbPath, targetVaultDir, targetKeyFilePath },
    async assertOldSet() {
      assert.deepEqual(await Promise.all(oldSet.map(file => fs.readFile(file))), content);
      for (const path of [target.data, target.keys]) {
        assert.ok((await fs.readdir(path)).every(name => !name.startsWith('.briefdesk-restore')));
      }
    },
    newKey,
    sidecars,
  };
}

test('P0-14 | staging failures and overlapping destinations leave the old file set intact', async t => {
  const fixture = await createBackupFixture(await tempDir(t));
  await assert.rejects(restoreEncryptedBackup({ ...fixture.args, targetKeyFilePath: fixture.args.targetDbPath }),
    { code: 'overlapping_restore_targets' });
  const originalOpen = fs.open;
  const permissions = t.mock.method(fs, 'open', (path, ...options) => {
    if (path.startsWith(dirname(fixture.args.targetKeyFilePath)) && path.includes('/new-')) {
      throw Object.assign(new Error('injected destination permission failure'), { code: 'EACCES' });
    }
    return originalOpen(path, ...options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(restoreEncryptedBackup(fixture.args), { code: 'EACCES' });
    assert.equal(permissions.mock.calls.filter(call => call.result === undefined && call.error?.code === 'EACCES').length, 1);
  } finally {
    permissions.mock.restore();
    syncBuiltinESMExports();
  }
  await fixture.assertOldSet();
});

test('P0-14 | last rename failure reverts SQLite, journaling files, Vault and master.key before a retry', async t => {
  const fixture = await createBackupFixture(await tempDir(t));
  const originalRename = fs.rename;
  const rename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === fixture.args.targetKeyFilePath && from.includes('/new-')) {
      assert.equal(await fs.readFile(join(fixture.args.targetVaultDir, 'evidence'), 'utf8'), 'new vault');
      const db = new DatabaseSync(fixture.args.targetDbPath, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT value FROM fixture').get().value, 'new database');
      } finally {
        db.close();
      }
      throw Object.assign(new Error('injected master.key rename failure'), { code: 'EIO' });
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(restoreEncryptedBackup(fixture.args), { code: 'EIO' });
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  await fixture.assertOldSet();
  const result = await restoreEncryptedBackup(fixture.args);
  assert.equal(result.integrityCheck, 'ok');
  assert.equal(await fs.readFile(fixture.args.targetKeyFilePath, 'utf8'), fixture.newKey);
  assert.equal((await fs.stat(fixture.args.targetKeyFilePath)).mode & 0o777, 0o600);
  assert.ok(fixture.sidecars.every(file => !existsSync(file)));
});

test('P2-3 | preview reads a consistent snapshot of committed WAL records and leaves the transaction intact', async t => {
  const dir = await tempDir(t);
  const dbPath = join(dir, 'db in WAL.sqlite');
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE migration_history (version, name, irreversible, applied_at, backup_path);
      INSERT INTO migration_history VALUES (1, 'baseline-schema-v3', 1, '2026-12-12', '/backup');
      BEGIN IMMEDIATE;
      DELETE FROM migration_history;
    `);
    assert.ok((await fs.stat(`${dbPath}-wal`)).size > 0);
    const before = await fs.readFile(dbPath);
    const res = await runMigrations({ dbPath, dryRun: true });
    assert.equal(res.status.currentVersion, 1);
    assert.equal(res.status.applied[0].backupPath, '/backup');
    assert.deepEqual(await fs.readFile(dbPath), before);
    assert.equal(writer.prepare('SELECT count(*) AS count FROM migration_history').get().count, 0);
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }
});

test('P2-3 | printable rollback command round-trips each structured argument through a POSIX shell', async t => {
  const dir = await tempDir(t);
  const keyFile = join(dir, 'key $(touch sentinel) with spaces');
  const backupPath = join(dir, "my backup's copy.bdbak");
  const dbPath = join(dir, 'DB; echo invalid.sqlite');
  const vaultDir = join(dir, 'a vault & ~/file');
  const recoveryKeyFile = join(dir, 'recovery "quoted".key');
  const rollback = formatRollbackCommand({ backupPath, dbPath, vaultDir, keyFilePath: keyFile, recoveryKeyFile });
  await executable(join(dir, 'node'), `#!/bin/sh\nexec ${quote(process.execPath)} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"\n`);
  const { stdout } = await run('/bin/sh', ['-c', rollback.command], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  assert.deepEqual(JSON.parse(stdout), rollback.args.slice(1));
  assert.deepEqual(rollback.args, ['node', 'src/cli.mjs', 'restore',
    '--in', backupPath, '--target-db', dbPath, '--target-vault', vaultDir,
    '--target-key-file', keyFile, '--recovery-key-file', recoveryKeyFile]);
  assert.equal(existsSync(join(dir, 'sentinel')), false);
});
