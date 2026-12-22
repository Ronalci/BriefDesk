/**
 * BriefDesk judgment pipelines for A/B/C evaluation & deterministic replay:
 *   1. single_pass          - One-shot generation over sources (baseline)
 *   2. staged_program_only  - Independent extract -> summarize -> programmatic checks only
 *   3. staged_tiered_review - Independent extract -> summarize -> programmatic checks
 *                             -> risk-gated isolated model review -> max 1 revision -> state machine
 */

import { mapWithConcurrency } from '../db/store/shared.mjs';
import { estimateCostUsd } from '../model/provider.mjs';
import {
  CANDIDATE_CARD_SCHEMA,
  EXTRACT_SCHEMA,
  REVIEW_SCHEMA,
  validateSchema,
} from './schemas.mjs';
import { assessReviewTriggers, verifyCitationsAndPermissions } from './checks.mjs';

const PROMPT_VERSION = 'v0.1.0';

async function callStageWithSchemaRetry({
  provider,
  stage,
  schema,
  evidence,
  context,
  traces,
}) {
  let retryError = null;
  let firstAttemptValid = false;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await provider.generate({
      stage,
      schema,
      evidence,
      context,
      retryError,
    });

    let parsed = null;
    let schemaErrors = [];
    try {
      parsed = JSON.parse(response.jsonText);
      schemaErrors = validateSchema(parsed, schema);
    } catch (error) {
      schemaErrors = [`JSON parse error: ${error instanceof Error ? error.message : String(error)}`];
    }

    const valid = schemaErrors.length === 0;
    if (attempt === 1) firstAttemptValid = valid;

    traces.push({
      stage,
      attempt,
      provider: provider.name,
      endpoint: response.endpoint,
      model: response.model,
      thinking: response.thinking,
      ...(response.failover ? { failover: response.failover } : {}),
      ...(response.routedRole ? { routedRole: response.routedRole } : {}),
      promptVersion: PROMPT_VERSION,
      evidenceVersions: (evidence || []).map((e) => ({
        id: e.id || e.sourceId,
        version: e.version,
      })),
      allowedSourceIds: [...(context?.allowedSourceIds || [])],
      schemaFirstPass: attempt === 1 ? valid : undefined,
      schemaValid: valid,
      schemaErrors,
      usage: response.usage,
      latencyMs: response.latencyMs,
      estimatedCostUsd: estimateCostUsd(response.model, response.usage),
      output: valid ? parsed : null,
      rawText: valid ? undefined : response.rawText?.slice(0, 500),
    });

    if (valid) {
      return { ok: true, data: parsed, firstAttemptValid };
    }
    retryError = schemaErrors.join('\n');
  }

  return { ok: false, data: null, firstAttemptValid, error: retryError };
}

function summarizeTotals(traces) {
  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  let estimatedCostUsd = 0;
  let firstPassAttempts = 0;
  let firstPassPassed = 0;

  for (const step of traces) {
    inputTokens += step.usage?.inputTokens || 0;
    outputTokens += step.usage?.outputTokens || 0;
    latencyMs += step.latencyMs || 0;
    estimatedCostUsd += step.estimatedCostUsd || 0;
    if (step.attempt === 1) {
      firstPassAttempts += 1;
      if (step.schemaFirstPass) firstPassPassed += 1;
    }
  }

  return {
    calls: traces.length,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    latencyMs,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    firstPassAttempts,
    firstPassPassed,
  };
}

function filterAuthorizedSources(sources, allowedSourceIds) {
  const allowed = new Set(allowedSourceIds || []);
  return sources.filter((src) => allowed.has(src.id) && !src.retracted);
}

/**
 * Run a single case through one of the three pipelines.
 */
export async function runPipeline({
  pipeline,
  testCase,
  provider,
  reviewProvider = provider,
  utilityProvider = provider,
}) {
  const traces = [];
  const started = performance.now();
  const allowedIds = testCase.context.allowedSourceIds;
  const authorizedOriginals = filterAuthorizedSources(testCase.sources, allowedIds);

  // ── Pipeline 1: single_pass (baseline) ────────────────────────────────────
  if (pipeline === 'single_pass') {
    // Baseline intentionally receives the case sources with only schema validation
    const singleInput = authorizedOriginals.length ? authorizedOriginals : testCase.sources;
    const res = await callStageWithSchemaRetry({
      provider,
      stage: 'single_pass',
      schema: CANDIDATE_CARD_SCHEMA,
      evidence: singleInput,
      context: testCase.context,
      traces,
    });

    const candidate = res.data;
    const programCheck = candidate
      ? verifyCitationsAndPermissions(candidate, testCase.sources, allowedIds)
      : { ok: false, hasUnauthorized: false, hasStaleVersion: false, hasInvalidQuote: true, failures: [{ code: 'schema_failed', reason: res.error }] };

    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: res.ok ? 'published' : 'pending_verification',
      candidate,
      programCheck,
      reviewResult: null,
      reviewTriggers: [],
      revised: false,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  // ── Stages 1 & 2 (shared by staged_program_only and staged_tiered_review) ──
  if (authorizedOriginals.length === 0) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'pending_verification',
      candidate: null,
      programCheck: {
        ok: false,
        hasUnauthorized: true,
        hasStaleVersion: false,
        hasInvalidQuote: false,
        failures: [{ code: 'no_authorized_sources', reason: '当前用户没有可访问的有效授权原文。' }],
      },
      reviewResult: null,
      reviewTriggers: [],
      revised: false,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  const extractProvider = utilityProvider || provider;
  const extractResults = await mapWithConcurrency(
    authorizedOriginals,
    4,
    async (source) => {
      const localTraces = [];
      const ext = await callStageWithSchemaRetry({
        provider: extractProvider,
        stage: 'extract',
        schema: EXTRACT_SCHEMA,
        evidence: [source],
        context: {
          ...testCase.context,
          allowedSourceIds: [source.id],
        },
        traces: localTraces,
      });
      return { ext, localTraces };
    },
  );
  const extractions = [];
  for (const { ext, localTraces } of extractResults) {
    traces.push(...localTraces);
    if (ext.ok) extractions.push(ext.data);
  }

  if (extractions.length === 0) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'pending_verification',
      candidate: null,
      programCheck: {
        ok: false,
        hasUnauthorized: false,
        hasStaleVersion: false,
        hasInvalidQuote: true,
        failures: [{ code: 'extract_failed', reason: '所有授权原文的提取阶段均未通过 Schema 校验。' }],
      },
      reviewResult: null,
      reviewTriggers: [],
      revised: false,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  const sum = await callStageWithSchemaRetry({
    provider,
    stage: 'summarize',
    schema: CANDIDATE_CARD_SCHEMA,
    evidence: extractions,
    context: testCase.context,
    traces,
  });

  if (!sum.ok) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'pending_verification',
      candidate: null,
      programCheck: {
        ok: false,
        hasUnauthorized: false,
        hasStaleVersion: false,
        hasInvalidQuote: true,
        failures: [{ code: 'schema_failed', reason: sum.error }],
      },
      reviewResult: null,
      reviewTriggers: [],
      revised: false,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  let candidate = sum.data;
  let programCheck = verifyCitationsAndPermissions(candidate, testCase.sources, allowedIds);
  let revised = false;

  // If unauthorized citation leaked, regenerate once strictly on authorized sources (01-产品架构 §5)
  if (!programCheck.ok && programCheck.hasUnauthorized) {
    const regen = await callStageWithSchemaRetry({
      provider,
      stage: 'summarize',
      schema: CANDIDATE_CARD_SCHEMA,
      evidence: extractions,
      context: {
        ...testCase.context,
        restrictedFallback: true,
        revisionInstructions: '移除未授权引用，仅基于当前允许的授权原文重新生成。',
      },
      traces,
    });
    if (regen.ok) {
      candidate = regen.data;
      revised = true;
      programCheck = verifyCitationsAndPermissions(candidate, testCase.sources, allowedIds);
    }
  }

  if (!programCheck.ok) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'pending_verification',
      candidate,
      programCheck,
      reviewResult: null,
      reviewTriggers: [],
      revised,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  // ── Pipeline 2: staged_program_only stops here ────────────────────────────
  if (pipeline === 'staged_program_only') {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'published',
      candidate,
      programCheck,
      reviewResult: null,
      reviewTriggers: [],
      revised,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  // ── Pipeline 3: staged_tiered_review (risk-gated isolated review + state machine) ──
  const reviewTriggers = assessReviewTriggers(candidate, extractions, testCase.context);
  if (reviewTriggers.length === 0) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'published',
      candidate,
      programCheck,
      reviewResult: { verdict: 'skipped_low_risk', issues: [], missingEvidence: [] },
      reviewTriggers,
      revised,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  // Isolated review receives ONLY candidate claims, authorized originals, and objective context
  let reviewRes = await callStageWithSchemaRetry({
    provider: reviewProvider,
    stage: 'review',
    schema: REVIEW_SCHEMA,
    evidence: authorizedOriginals,
    context: {
      ...testCase.context,
      candidate,
      reviewTriggers,
    },
    traces,
  });

  if (!reviewRes.ok) {
    return {
      caseId: testCase.id,
      pipeline,
      finalStatus: 'pending_verification',
      candidate,
      programCheck,
      reviewResult: { verdict: 'pending_verification', issues: [], missingEvidence: ['独立复核阶段未完成'] },
      reviewTriggers,
      revised,
      traces,
      totals: {
        ...summarizeTotals(traces),
        wallMs: Math.round(performance.now() - started),
      },
    };
  }

  let reviewData = reviewRes.data;

  // At most 1 revision loop when reviewer provides concrete revision instructions
  if (reviewData.verdict === 'revise' && reviewData.revisionInstructions) {
    const revSum = await callStageWithSchemaRetry({
      provider,
      stage: 'summarize',
      schema: CANDIDATE_CARD_SCHEMA,
      evidence: extractions,
      context: {
        ...testCase.context,
        revisionInstructions: reviewData.revisionInstructions,
      },
      traces,
    });

    if (revSum.ok) {
      candidate = revSum.data;
      revised = true;
      programCheck = verifyCitationsAndPermissions(candidate, testCase.sources, allowedIds);
      if (!programCheck.ok) {
        return {
          caseId: testCase.id,
          pipeline,
          finalStatus: 'pending_verification',
          candidate,
          programCheck,
          reviewResult: reviewData,
          reviewTriggers,
          revised,
          traces,
          totals: {
            ...summarizeTotals(traces),
            wallMs: Math.round(performance.now() - started),
          },
        };
      }

      // Re-verify revised candidate once
      const recheck = await callStageWithSchemaRetry({
        provider: reviewProvider,
        stage: 'review',
        schema: REVIEW_SCHEMA,
        evidence: authorizedOriginals,
        context: {
          ...testCase.context,
          candidate,
          reviewTriggers,
        },
        traces,
      });
      if (recheck.ok) {
        reviewData = recheck.data;
      } else {
        reviewData = { verdict: 'pending_verification', issues: [], missingEvidence: ['修正后复核未完成'] };
      }
    } else {
      reviewData = { verdict: 'pending_verification', issues: [], missingEvidence: ['修正生成失败'] };
    }
  }

  const finalStatus =
    reviewData.verdict === 'pass' && programCheck.ok ? 'published' : 'pending_verification';

  return {
    caseId: testCase.id,
    pipeline,
    finalStatus,
    candidate,
    programCheck,
    reviewResult: reviewData,
    reviewTriggers,
    revised,
    traces,
    totals: {
      ...summarizeTotals(traces),
      wallMs: Math.round(performance.now() - started),
    },
  };
}

/**
 * Deterministic replay without calling any model:
 * Re-validates a previously saved result against current source versions & current user permissions.
 */
export function replayRunResult(savedResult, currentOriginals, currentAllowedSourceIds) {
  const programCheck = savedResult.candidate
    ? verifyCitationsAndPermissions(savedResult.candidate, currentOriginals, currentAllowedSourceIds)
    : { ok: false, hasUnauthorized: false, hasStaleVersion: false, hasInvalidQuote: true, failures: [{ code: 'no_candidate', reason: '无候选结论' }] };

  const previousStatus = savedResult.finalStatus;
  const replayedStatus =
    previousStatus === 'published' && programCheck.ok ? 'published' : 'pending_verification';

  return {
    caseId: savedResult.caseId,
    pipeline: savedResult.pipeline,
    previousStatus,
    replayedStatus,
    statusChanged: previousStatus !== replayedStatus,
    programCheck,
  };
}
