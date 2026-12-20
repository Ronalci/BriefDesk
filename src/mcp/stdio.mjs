#!/usr/bin/env node
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { appendMcpAuditJsonl } from '../db/audit.mjs';
import { createMcpServer, createReadOnlyStore } from './server.mjs';

async function* responses(lines, server) {
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      yield `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`;
      continue;
    }
    const response = await server.handleRequest(request);
    if (response) yield `${JSON.stringify(response)}\n`;
  }
}

async function run() {
  const env = process.env;
  const dataDir = resolve(env.BRIEFDESK_DATA_DIR || './data');
  const dbPath = resolve(env.BRIEFDESK_DB_PATH || resolve(dataDir, 'briefdesk.sqlite'));
  const vaultDir = resolve(env.BRIEFDESK_VAULT_DIR || resolve(dataDir, 'vault'));
  const scope = env.BRIEFDESK_MCP_ALLOWED_SOURCE_IDS;
  const allowedSourceIds = scope === undefined ? undefined : JSON.parse(scope);

  if (!statSync(dbPath).isFile()) throw new Error('Instance database file is required');
  // Open SQLite strictly read-only at the OS/VFS level so startup never runs
  // PRAGMA journal_mode = WAL, CREATE TABLE, or schema_meta writes.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const store = createReadOnlyStore({ db, vaultDir });
  const auditLogPath = env.BRIEFDESK_MCP_AUDIT_LOG ? resolve(env.BRIEFDESK_MCP_AUDIT_LOG) : null;
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
    const server = createMcpServer({
      store,
      sessionToken: env.BRIEFDESK_SESSION_TOKEN || undefined,
      allowedSourceIds,
      onAuditEvent: auditLogPath ? (event) => appendMcpAuditJsonl(auditLogPath, event) : null,
    });
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    try {
      await pipeline(responses(lines, server), process.stdout);
    } finally {
      lines.close();
    }
  } finally {
    store.close();
  }
}

try {
  await run();
} catch {
  process.stderr.write('BriefDesk MCP terminated. Check the instance database, MCP configuration and stdio connection.\n');
  process.exitCode = 1;
}
