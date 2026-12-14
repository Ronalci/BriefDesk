import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const host = '127.0.0.1';
const root = new URL('../', import.meta.url);

async function findLoopbackPort() {
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  return port;
}

function launch(script, cwd, env, children, args = []) {
  const child = spawn(process.execPath, [
    '--env-file-if-exists=.env', fileURLToPath(new URL(script, root)), ...args,
  ], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const operation = { child, script, output: '', closed: false };
  children.push(operation);
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout = (stdout + chunk).slice(-8_000); });
  operation.stdout = () => stdout;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { operation.output = (operation.output + data).slice(-8_000); });
  }
  operation.completion = new Promise((resolve) => {
    child.on('error', (error) => { operation.output += error.message; });
    child.once('close', (code) => {
      operation.closed = true;
      resolve(code);
    });
  });
  return operation;
}

async function stop({ child, completion, closed }) {
  if (closed) return completion;
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 3_000);
  try {
    return await completion;
  } finally {
    clearTimeout(timeout);
  }
}

async function waitFor(check, description, children) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const exited = children.find(({ closed }) => closed);
    if (exited) throw new Error(`${exited.script} exited before ${description}\n${exited.output}`);
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}\n${children.map(({ output }) => output).join('\n')}`);
}

test('self-host: sample configuration serves Web, pairs a device and persists Worker output', { timeout: 30_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'briefdesk-self-host-'));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(stop));
    await rm(workspace, { recursive: true, force: true });
  });
  await copyFile(new URL('.env.example', root), join(workspace, '.env'));
  const port = await findLoopbackPort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('BRIEFDESK_')));
  Object.assign(env, { BRIEFDESK_PORT: String(port), BRIEFDESK_WORKER_POLL_MS: '250' });
  const url = `http://${host}:${port}`;
  const fetchLocal = (path, options) => fetch(`${url}${path}`, { ...options, signal: AbortSignal.timeout(1500) });
  const health = () => fetchLocal('/api/v1/health').then((response) => response.json());

  const api = launch('src/server/start.mjs', workspace, env, children);
  const initial = await waitFor(() => health().catch(() => null), 'API startup', children);
  assert.equal(initial.requireAuth, true);
  assert.equal(initial.journalMode, 'wal');
  assert.equal(initial.model.provider, 'mock');
  for (const path of ['/', '/ui/app.mjs', '/ui/styles.css', '/favicon.svg']) {
    const response = await fetchLocal(path);
    assert.equal(response.status, 200, path);
    const content = await response.text();
    if (path === '/') assert.match(content, /<title>BriefDesk/);
  }
  assert.equal((await fetchLocal('/api/v1/brief')).status, 401);

  const cli = launch('src/cli.mjs', workspace, env, children, ['pair', '--device', 'Test browser', '--json']);
  assert.equal(await cli.completion, 0, cli.output);
  children.pop();
  const { code } = JSON.parse(cli.stdout());
  const post = (path, value, headers = {}) => fetchLocal(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(value),
  });
  const paired = await post('/api/v1/pairing/exchange', { code, deviceName: 'Test browser', platform: 'web' });
  assert.equal(paired.status, 200);
  const { token } = await paired.json();
  const headers = { Authorization: `Bearer ${token}` };
  const text = 'Could you send the comparison on Friday?';
  const ingested = await post('/api/v1/ingest', {
    connection: { id: 'test-mail', channel: 'email' },
    project: { id: 'test-project', name: 'Test Project' },
    sources: [{
      nativeId: 'test-message', channel: 'email', version: 1, occurredAt: new Date().toISOString(),
      sender: { channel: 'email', nativeId: 'sender@example.com', displayName: 'Test Sender' },
      text,
    }],
  }, headers);
  assert.equal(ingested.status, 200, await ingested.text());
  assert.equal((await health()).counts.jobsPending, 1);

  launch('src/server/worker-start.mjs', workspace, env, children);
  await waitFor(async () => (await health()).counts.judgmentRuns === 1, 'Worker judgment', children);
  const brief = await fetchLocal('/api/v1/brief', { headers });
  assert.equal(brief.status, 200);
  assert.equal((await brief.json()).items.length, 1);

  assert.equal(await stop(api), 0);
  children.splice(children.indexOf(api), 1);
  launch('src/server/start.mjs', workspace, env, children);
  const restarted = await waitFor(() => health().catch(() => null), 'API restart', children);
  assert.equal(restarted.counts.judgmentRuns, 1);
  const persisted = await fetchLocal('/api/v1/brief', { headers });
  assert.equal(persisted.status, 200);
  assert.equal((await persisted.json()).items.length, 1);
});
