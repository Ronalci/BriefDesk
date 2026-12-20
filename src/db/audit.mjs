import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactSecrets } from './credentials.mjs';
import { prepareCached } from './schema.mjs';

const ensuredDbs = new WeakSet();
const VALID_CATEGORIES = new Set(['guardrail', 'access', 'mcp', 'config']);
const VALID_SEVERITIES = new Set(['info', 'warn', 'block']);

export function ensureAuditTable(db) {
  if (!db || ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_event (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      actor TEXT NOT NULL DEFAULT 'system',
      target_type TEXT,
      target_id TEXT,
      summary TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_event_created
      ON audit_event(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_event_cat_created
      ON audit_event(category, created_at DESC);
  `);
  ensuredDbs.add(db);
}

export function recordAuditEvent(
  db,
  {
    category = 'config',
    action,
    severity = 'info',
    actor = 'system',
    targetType = null,
    targetId = null,
    summary = '',
    details = {},
    nowMs = Date.now(),
  } = {},
) {
  if (!db || !action) return null;
  const normCategory = VALID_CATEGORIES.has(category) ? category : 'config';
  const normSeverity = VALID_SEVERITIES.has(severity) ? severity : 'info';
  const id = `aud_${randomUUID().slice(0, 12)}`;
  const createdAt = new Date(nowMs).toISOString();
  const safeDetails = redactSecrets(details && typeof details === 'object' ? details : {});
  const safeSummary = String(summary || action).slice(0, 500);

  try {
    ensureAuditTable(db);
    prepareCached(
      db,
      `INSERT INTO audit_event
         (id, category, action, severity, actor, target_type, target_id, summary, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      normCategory,
      String(action),
      normSeverity,
      String(actor || 'system'),
      targetType ? String(targetType) : null,
      targetId ? String(targetId) : null,
      safeSummary,
      JSON.stringify(safeDetails),
      createdAt,
    );
    return {
      id,
      category: normCategory,
      action: String(action),
      severity: normSeverity,
      actor: String(actor || 'system'),
      targetType: targetType ? String(targetType) : null,
      targetId: targetId ? String(targetId) : null,
      summary: safeSummary,
      details: safeDetails,
      createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * Append a strictly sanitized MCP audit record to a JSONL file.
 * Used by OS-level read-only stdio MCP servers so SQLite remains strictly readOnly=true.
 */
export function appendMcpAuditJsonl(auditLogPath, event) {
  const pathStr = String(auditLogPath || '').trim();
  if (!pathStr || !event) return false;
  try {
    mkdirSync(dirname(pathStr), { recursive: true, mode: 0o700 });
    const record = {
      id: `mcp_${randomUUID().slice(0, 12)}`,
      category: 'mcp',
      action: String(event.action || 'mcp_tool_call'),
      severity: VALID_SEVERITIES.has(event.severity) ? event.severity : 'info',
      actor: 'mcp',
      targetType: event.targetType || 'mcp_tool',
      targetId: event.targetId || null,
      summary: String(event.summary || event.action || 'MCP 只读访问').slice(0, 500),
      details: redactSecrets(event.details && typeof event.details === 'object' ? event.details : {}),
      createdAt: event.createdAt || new Date().toISOString(),
    };
    appendFileSync(pathStr, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function readMcpAuditJsonl(auditLogPath, { limit = 100 } = {}) {
  const pathStr = String(auditLogPath || '').trim();
  if (!pathStr || !existsSync(pathStr)) return [];
  try {
    const raw = readFileSync(pathStr, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim());
    const parsed = [];
    for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === 'object' && obj.action) {
          parsed.push({
            id: String(obj.id || `mcp_line_${i}`),
            category: 'mcp',
            action: String(obj.action),
            severity: VALID_SEVERITIES.has(obj.severity) ? obj.severity : 'info',
            actor: String(obj.actor || 'mcp'),
            targetType: obj.targetType || 'mcp_tool',
            targetId: obj.targetId || null,
            summary: String(obj.summary || obj.action),
            details: redactSecrets(obj.details || {}),
            createdAt: String(obj.createdAt || new Date().toISOString()),
          });
        }
      } catch {
        // skip malformed line
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

function safeParseJson(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function queryAuditTrail(
  db,
  {
    category = 'all',
    limit = 60,
    mcpAuditLogPath = null,
  } = {},
) {
  const clampedLimit = Math.min(Math.max(Number(limit) || 60, 1), 200);
  const normCategory = category && category !== 'all' && VALID_CATEGORIES.has(category) ? category : 'all';

  let auditRows = [];
  try {
    ensureAuditTable(db);
    auditRows = normCategory === 'all'
      ? prepareCached(
          db,
          `SELECT id, category, action, severity, actor, target_type, target_id, summary, details_json, created_at
           FROM audit_event
           ORDER BY created_at DESC
           LIMIT ?`,
        ).all(clampedLimit)
      : prepareCached(
          db,
          `SELECT id, category, action, severity, actor, target_type, target_id, summary, details_json, created_at
           FROM audit_event
           WHERE category = ?
           ORDER BY created_at DESC
           LIMIT ?`,
        ).all(normCategory, clampedLimit);
  } catch {
    auditRows = [];
  }

  const mappedAuditEvents = auditRows.map((row) => ({
    id: row.id,
    category: row.category,
    action: row.action,
    severity: row.severity,
    actor: row.actor,
    targetType: row.target_type,
    targetId: row.target_id,
    summary: row.summary,
    details: safeParseJson(row.details_json, {}),
    createdAt: row.created_at,
  }));

  // Compute live Guardrail Scorecard from SQLite tables
  const judgmentStats = db.prepare(`
    SELECT
      COUNT(*) AS totalRuns,
      SUM(CASE WHEN final_status = 'pending_verification' THEN 1 ELSE 0 END) AS downgradedRuns
    FROM judgment_run
  `).get() || { totalRuns: 0, downgradedRuns: 0 };

  const recentRuns = db.prepare(`
    SELECT jr.id, jr.work_item_id, jr.final_status, jr.review_json,
           jr.traces_json, jr.created_at, wi.title AS work_item_title
    FROM judgment_run jr
    LEFT JOIN work_item wi ON wi.id = jr.work_item_id
    ORDER BY jr.created_at DESC
    LIMIT 100
  `).all();

  let programBlockCount = 0;
  let revisedRunCount = 0;
  const synthesizedGuardrailEvents = [];
  const loggedGuardrailRunIds = new Set(
    mappedAuditEvents
      .filter((ev) => ev.category === 'guardrail' && ev.details?.judgmentRunId)
      .map((ev) => ev.details.judgmentRunId),
  );

  for (const run of recentRuns) {
    const review = safeParseJson(run.review_json, null);
    const traces = safeParseJson(run.traces_json, []);
    const traceList = Array.isArray(traces) ? traces : [];
    const failedCodes = traceList
      .filter((t) => t?.stage === 'program_checks' && t?.passed === false)
      .flatMap((t) => (Array.isArray(t.failures) ? t.failures.map((f) => f.code || f) : ['program_check_failed']));
    const failedProgram = failedCodes.length > 0;
    const wasRevised =
      review?.verdict === 'revise' ||
      traceList.some((t) => t?.stage === 'revise' || t?.stage === 'summarize_revise');
    if (failedProgram) programBlockCount += 1;
    if (wasRevised) revisedRunCount += 1;

    if (
      (normCategory === 'all' || normCategory === 'guardrail') &&
      !loggedGuardrailRunIds.has(run.id) &&
      (failedProgram || wasRevised || run.final_status === 'pending_verification')
    ) {
      const title = run.work_item_title || run.work_item_id;
      const action = failedProgram
        ? 'guardrail_block'
        : wasRevised
          ? 'guardrail_revise'
          : 'guardrail_downgrade';
      const severity = failedProgram ? 'block' : 'warn';
      const reasonParts = [];
      if (failedCodes.length) reasonParts.push(`程序校验拦截：${failedCodes.join(', ')}`);
      if (wasRevised) reasonParts.push('独立复核触发定向修正');
      if (run.final_status === 'pending_verification') reasonParts.push('证据不足降级为待核实');
      if (Array.isArray(review?.missingEvidence) && review.missingEvidence.length) {
        reasonParts.push(`缺失依据：${review.missingEvidence.slice(0, 2).join('；')}`);
      }
      synthesizedGuardrailEvents.push({
        id: `jrun_${run.id}`,
        category: 'guardrail',
        action,
        severity,
        actor: 'pipeline',
        targetType: 'work_item',
        targetId: run.work_item_id,
        summary: `${title} — ${reasonParts.join(' · ')}`,
        details: {
          judgmentRunId: run.id,
          finalStatus: run.final_status,
          revised: wasRevised,
          failedCheckCodes: failedCodes,
        },
        createdAt: run.created_at,
      });
    }
  }

  const revokedConnections = db.prepare(`SELECT COUNT(*) AS c FROM connection WHERE status = 'revoked'`).get()?.c || 0;
  const retractedSources = db.prepare(`SELECT COUNT(*) AS c FROM source_version WHERE retracted = 1`).get()?.c || 0;
  const activeSessions = db.prepare(`SELECT COUNT(*) AS c FROM device_session WHERE status = 'active'`).get()?.c || 0;

  const mcpJsonlEvents = readMcpAuditJsonl(mcpAuditLogPath, { limit: clampedLimit });
  const mcpCallsDenied = mcpJsonlEvents.filter((ev) => ev.severity === 'block' || ev.action.includes('denied')).length;

  const combined = [
    ...mappedAuditEvents,
    ...synthesizedGuardrailEvents,
    ...(normCategory === 'all' || normCategory === 'mcp' ? mcpJsonlEvents : []),
  ]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, clampedLimit);

  return {
    summary: {
      judgmentRuns: judgmentStats.totalRuns || 0,
      guardrailBlocks: programBlockCount,
      reviewerRevisions: revisedRunCount,
      pendingVerifications: judgmentStats.downgradedRuns || 0,
      revokedConnections,
      retractedSources,
      activeSessions,
      mcpCallsTotal: mcpJsonlEvents.length,
      mcpCallsDenied,
    },
    events: combined,
  };
}
