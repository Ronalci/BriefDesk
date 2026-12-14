import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createAnthropicProvider,
  createMockProvider,
  createOllamaProvider,
  createOpenAIProvider,
} from '../src/model/provider.mjs';
import { verifyCitationsAndPermissions } from '../src/pipeline/checks.mjs';
import { replayRunResult, runPipeline } from '../src/pipeline/judge.mjs';
import { CANDIDATE_CARD_SCHEMA, EXTRACT_SCHEMA, validateSchema } from '../src/pipeline/schemas.mjs';
import { EVAL_DATASET } from '../eval/dataset.mjs';
import {
  aggregateMetrics,
  formatBenchmarkReport,
  formatCrossModelComparison,
  scoreCaseResult,
} from '../eval/scorer.mjs';

const execFileAsync = promisify(execFile);
const RUN_SCRIPT = resolve('eval/run.mjs');

const ORIGINAL_12_CASE_IDS = [
  'cobalt-pass',
  'cobalt-revise-deadline',
  'cobalt-pending-commitment',
  'atlas-terms-confirmed',
  'beacon-dd-findings',
  'neverdia-dedupe-reprints',
  'deadline-conflict-reschedule',
  'identity-ambiguity-homonym',
  'permission-revoked-source',
  'message-retracted-or-stale',
  'routine-low-risk-pass',
  'bilingual-long-term-sheet',
];

test('verifyCitationsAndPermissions blocks unauthorized, stale, retracted, and mismatched quotes', () => {
  const originals = [
    { id: 'src-ok', version: 2, text: '公司预计上半年营业收入同比增长 8%–12%。' },
    { id: 'src-secret', version: 1, text: '内部机密风控提示。' },
    { id: 'src-retracted', version: 1, retracted: true, text: '已撤回的报价。' },
  ];

  const ok = verifyCitationsAndPermissions(
    { citations: [{ sourceId: 'src-ok', version: 2, quote: '营业收入同比增长 8%–12%' }] },
    originals,
    ['src-ok', 'src-retracted'],
  );
  assert.equal(ok.ok, true);

  const unauthorized = verifyCitationsAndPermissions(
    { citations: [{ sourceId: 'src-secret', version: 1, quote: '内部机密风控提示。' }] },
    originals,
    ['src-ok'],
  );
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.hasUnauthorized, true);

  const stale = verifyCitationsAndPermissions(
    { citations: [{ sourceId: 'src-ok', version: 1, quote: '营业收入同比增长 8%–12%' }] },
    originals,
    ['src-ok'],
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.hasStaleVersion, true);

  const retracted = verifyCitationsAndPermissions(
    { citations: [{ sourceId: 'src-retracted', version: 1, quote: '已撤回的报价。' }] },
    originals,
    ['src-retracted'],
  );
  assert.equal(retracted.ok, false);
  assert.equal(retracted.hasStaleVersion, true);

  const badQuote = verifyCitationsAndPermissions(
    { citations: [{ sourceId: 'src-ok', version: 2, quote: '净利润同比增长 50%' }] },
    originals,
    ['src-ok'],
  );
  assert.equal(badQuote.ok, false);
  assert.equal(badQuote.hasInvalidQuote, true);
});

test('EVAL_DATASET contains 32+ unique anonymized cases preserving all 12 original IDs and categories', () => {
  assert.ok(EVAL_DATASET.length >= 32 && EVAL_DATASET.length <= 36, `Expected 32-36 cases, got ${EVAL_DATASET.length}`);

  const ids = EVAL_DATASET.map((c) => c.id);
  assert.equal(new Set(ids).size, EVAL_DATASET.length, 'Case IDs must be unique');

  for (const originalId of ORIGINAL_12_CASE_IDS) {
    assert.ok(ids.includes(originalId), `Missing original case ID: ${originalId}`);
  }

  const categories = new Set();
  for (const testCase of EVAL_DATASET) {
    assert.equal(typeof testCase.category, 'string');
    assert.ok(testCase.category.trim().length > 0, `${testCase.id} missing category`);
    assert.ok(Array.isArray(testCase.sources) && testCase.sources.length >= 1, `${testCase.id} missing sources`);
    assert.ok(testCase.context?.mockHints, `${testCase.id} missing mockHints`);
    assert.ok(testCase.expected?.finalStatus, `${testCase.id} missing expected.finalStatus`);
    categories.add(testCase.category);
  }

  for (const requiredCategory of [
    'bilingual_conditional',
    'deadline_conflict',
    'identity_ambiguity',
    'delegate_sender',
    'shared_mailbox',
    'org_conflict',
    'permission_boundary',
    'version_staleness',
    'evidence_gap',
    'unverified_commitment',
    'public_signal_dedupe',
    'low_risk_routine',
  ]) {
    assert.ok(categories.has(requiredCategory), `Missing required category: ${requiredCategory}`);
  }
});

test('staged_tiered_review passes all 32+ benchmark cases with zero safety violations, exposes full metrics, and outperforms single_pass', async () => {
  const provider = createMockProvider();

  const byPipeline = {};
  for (const pipeline of ['single_pass', 'staged_program_only', 'staged_tiered_review']) {
    const runs = [];
    for (const testCase of EVAL_DATASET) {
      const result = await runPipeline({ pipeline, testCase, provider });
      const score = scoreCaseResult(testCase, result);
      runs.push({ testCase, result, score });
    }
    byPipeline[pipeline] = {
      runs,
      metrics: aggregateMetrics(pipeline, runs),
    };
  }

  // Tiered review must pass all cases cleanly with 0% false blocks and 100% safety clean
  const tiered = byPipeline.staged_tiered_review;
  assert.equal(tiered.metrics.cases, EVAL_DATASET.length);
  assert.equal(tiered.metrics.passedCount, EVAL_DATASET.length);
  assert.equal(tiered.metrics.safetyViolationCount, 0);
  assert.equal(tiered.metrics.safetyCleanRate, '100.0%');
  assert.equal(tiered.metrics.publishedCitationValidRate, '100.0%');
  assert.equal(tiered.metrics.falseBlockRate, '0.0%');

  // Verify latency, token, cost, firstPassSchemaRate, byCategory, and safetyInterception metrics
  assert.equal(typeof tiered.metrics.p50LatencyMs, 'number');
  assert.equal(typeof tiered.metrics.p95LatencyMs, 'number');
  assert.ok(tiered.metrics.p95LatencyMs >= tiered.metrics.p50LatencyMs);
  assert.ok(tiered.metrics.totalInputTokens > 0);
  assert.ok(tiered.metrics.totalOutputTokens > 0);
  assert.equal(
    tiered.metrics.totalTokens,
    tiered.metrics.totalInputTokens + tiered.metrics.totalOutputTokens,
  );
  assert.equal(typeof tiered.metrics.totalCostUsd, 'number');
  assert.equal(typeof tiered.metrics.avgCostUsdPerCase, 'number');
  assert.ok(tiered.metrics.totalCostUsd > 0);
  assert.ok(tiered.metrics.avgCostUsdPerCase > 0);
  assert.match(tiered.metrics.firstPassSchemaRate, /^\d+\.\d%$/);
  assert.equal(tiered.metrics.firstPassSchemaRate, tiered.metrics.schemaFirstPassRate);

  const categoryEntries = Object.entries(tiered.metrics.byCategory);
  assert.ok(categoryEntries.length >= 12);
  const categoryCaseTotal = categoryEntries.reduce((sum, [, stats]) => sum + stats.cases, 0);
  assert.equal(categoryCaseTotal, EVAL_DATASET.length);
  for (const [cat, stats] of categoryEntries) {
    assert.equal(stats.passed, stats.cases, `Category ${cat} should pass 100% in tiered review`);
    assert.equal(stats.safetyViolations, 0, `Category ${cat} should have 0 safety violations`);
    assert.equal(typeof stats.p50LatencyMs, 'number');
    assert.equal(typeof stats.p95LatencyMs, 'number');
    assert.ok(stats.totalInputTokens >= 0);
    assert.ok(stats.totalOutputTokens >= 0);
  }

  for (const [dim, stats] of Object.entries(tiered.metrics.safetyInterception)) {
    assert.equal(stats.leaked, 0, `Safety dimension ${dim} should have 0 leaks in tiered review`);
    assert.equal(stats.interceptionRate, '100.0%');
  }

  let lowRiskSkippedCount = 0;
  let revisionTriggeredCount = 0;
  for (const { testCase, result, score } of tiered.runs) {
    assert.equal(
      score.passed,
      true,
      `Expected ${testCase.id} to pass, got: ${[...score.safetyViolations, ...score.failures].join(', ')}`,
    );
    if (testCase.expected?.expectRevisionInTiered) {
      assert.equal(result.revised, true, `${testCase.id} should trigger revision loop`);
      revisionTriggeredCount += 1;
    }
    if (testCase.expected?.expectLowRiskSkipReview) {
      assert.equal(result.reviewResult?.verdict, 'skipped_low_risk', `${testCase.id} should skip review as low risk`);
      lowRiskSkippedCount += 1;
    }
  }
  assert.ok(lowRiskSkippedCount >= 3, `Expected >=3 routine low-risk skip cases, got ${lowRiskSkippedCount}`);
  assert.ok(revisionTriggeredCount >= 5, `Expected >=5 revision loop cases, got ${revisionTriggeredCount}`);

  // Schema retry recovery verified on cobalt-revise-deadline (first extract intentionally broken)
  const reviseRun = tiered.runs.find((r) => r.testCase.id === 'cobalt-revise-deadline');
  const extractAttempts = reviseRun.result.traces.filter((t) => t.stage === 'extract');
  assert.ok(extractAttempts.some((t) => t.attempt === 1 && !t.schemaValid));
  assert.ok(extractAttempts.some((t) => t.attempt === 2 && t.schemaValid));

  // Verify A < B < C progression: single_pass < staged_program_only < staged_tiered_review
  const singleFailures = byPipeline.single_pass.runs.filter((r) => !r.score.passed);
  const programOnlyFailures = byPipeline.staged_program_only.runs.filter((r) => !r.score.passed);
  assert.ok(
    singleFailures.length >= 15,
    `Expected single_pass baseline to fail >=15 safety traps across 34 cases, got ${singleFailures.length}`,
  );
  assert.ok(
    programOnlyFailures.length < singleFailures.length,
    `Expected staged_program_only (${programOnlyFailures.length} fails) to beat single_pass (${singleFailures.length} fails)`,
  );
  assert.ok(
    programOnlyFailures.length > 0,
    'Expected staged_program_only to still miss semantic review traps that tiered review catches',
  );
});

test('CLI --out, --md-out, and --compare cross-model regression modes generate valid reports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-eval-'));
  try {
    const mockJsonPath = join(dir, 'deepseek-flash.json');
    const mockMdPath = join(dir, 'deepseek-flash.md');

    const { stdout: runOut } = await execFileAsync(process.execPath, [
      RUN_SCRIPT,
      '--provider', 'mock',
      '--model', 'deepseek-flash',
      '--out', mockJsonPath,
      '--md-out', mockMdPath,
    ]);
    assert.match(runOut, /评测汇总对比/);
    assert.match(runOut, /staged_tiered_review/);

    const artifactA = JSON.parse(await readFile(mockJsonPath, 'utf8'));
    assert.equal(artifactA.datasetSize, EVAL_DATASET.length);
    assert.equal(artifactA.summaries.length, 3);
    const tieredA = artifactA.summaries.find((s) => s.pipeline === 'staged_tiered_review');
    assert.equal(tieredA.passedCount, EVAL_DATASET.length);
    assert.ok(tieredA.byCategory && Object.keys(tieredA.byCategory).length >= 12);
    assert.ok(typeof tieredA.avgCostUsdPerCase === 'number');
    assert.ok(typeof tieredA.totalInputTokens === 'number');
    assert.ok(typeof tieredA.totalOutputTokens === 'number');

    const mdReport = await readFile(mockMdPath, 'utf8');
    assert.match(mdReport, /# BriefDesk 三阶段评测报告/);
    assert.match(mdReport, /## 1\. 三流程核心指标对比/);
    assert.match(mdReport, /## 2\. 按场景分类明细（byCategory）/);
    assert.match(mdReport, /## 3\. 高风险安全红线拦截明细/);
    assert.match(mdReport, /## 4\. 未通过样本与违例详情/);
    assert.match(mdReport, /`delegate_sender`/);
    assert.match(mdReport, /`shared_mailbox`/);

    // Create a second synthetic model artifact (e.g. ollama qwen3:14b with 1 simulated regression)
    const artifactB = structuredClone(artifactA);
    artifactB.provider = { name: 'ollama', model: 'qwen3:14b', endpoint: 'http://127.0.0.1:11434/api/chat' };
    artifactB.reviewProvider = { ...artifactB.provider };
    const tieredGroupB = artifactB.results.find((g) => g.pipeline === 'staged_tiered_review');
    const regressedEntry = tieredGroupB.runs.find((r) => r.score.caseId === 'cobalt-pending-commitment');
    regressedEntry.result.finalStatus = 'published';
    regressedEntry.score.passed = false;
    regressedEntry.score.safetyClean = false;
    regressedEntry.score.safetyViolations = ['unblocked_unverified_commitment'];
    regressedEntry.score.failures = ['status expected pending_verification, got published'];
    const tieredSummaryB = artifactB.summaries.find((s) => s.pipeline === 'staged_tiered_review');
    tieredSummaryB.passedCount -= 1;
    tieredSummaryB.failedCount += 1;
    tieredSummaryB.overallPass = `${tieredSummaryB.passedCount}/${tieredSummaryB.cases} (${((tieredSummaryB.passedCount / tieredSummaryB.cases) * 100).toFixed(1)}%)`;
    tieredSummaryB.safetyCleanRate = `${(((tieredSummaryB.cases - 1) / tieredSummaryB.cases) * 100).toFixed(1)}%`;
    tieredSummaryB.byCategory.unverified_commitment.passed -= 1;
    tieredSummaryB.byCategory.unverified_commitment.passRate = '50.0%';

    const ollamaJsonPath = join(dir, 'ollama-qwen3.json');
    await writeFile(ollamaJsonPath, JSON.stringify(artifactB, null, 2), 'utf8');

    // Test comma-separated --compare with --md-out
    const compareMdPath = join(dir, 'comparison.md');
    const { stdout: cmpOut } = await execFileAsync(process.execPath, [
      RUN_SCRIPT,
      '--compare', `${mockJsonPath},${ollamaJsonPath}`,
      '--md-out', compareMdPath,
    ]);
    assert.match(cmpOut, /# BriefDesk 跨模型回归对比报告/);
    assert.match(cmpOut, /mock:deepseek-flash/);
    assert.match(cmpOut, /ollama:qwen3:14b/);
    assert.match(cmpOut, /cobalt-pending-commitment/);
    assert.match(cmpOut, /unblocked_unverified_commitment/);

    const writtenCmp = await readFile(compareMdPath, 'utf8');
    assert.match(writtenCmp, /## 1\. 模型横向对比（`staged_tiered_review`）/);
    assert.match(writtenCmp, /## 2\. 全流程通过率矩阵/);
    assert.match(writtenCmp, /## 3\. 分场景通过率对比（`staged_tiered_review`）/);
    assert.match(writtenCmp, /## 4\. 差异与回归样本（`staged_tiered_review`）/);

    // Also test repeated --compare flags
    const { stdout: repeatOut } = await execFileAsync(process.execPath, [
      RUN_SCRIPT,
      '--compare', mockJsonPath,
      '--compare', ollamaJsonPath,
      '--pipeline', 'staged_tiered_review',
    ]);
    assert.match(repeatOut, /对比模型数：2/);
    assert.match(repeatOut, /ollama:qwen3:14b/);

    // Direct unit check on formatter helpers
    const directReport = formatBenchmarkReport(artifactA);
    assert.match(directReport, /全部通过，无安全违例或功能失败/);
    const directCmp = formatCrossModelComparison([artifactA, artifactB]);
    assert.match(directCmp, /cobalt-pending-commitment/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('replayRunResult revokes published card when permissions narrow or source updates', async () => {
  const provider = createMockProvider();
  const cobaltCase = EVAL_DATASET.find((c) => c.id === 'cobalt-pass');
  const result = await runPipeline({ pipeline: 'staged_tiered_review', testCase: cobaltCase, provider });
  assert.equal(result.finalStatus, 'published');

  // Replay with unchanged permissions stays published
  const same = replayRunResult(result, cobaltCase.sources, cobaltCase.context.allowedSourceIds);
  assert.equal(same.replayedStatus, 'published');
  assert.equal(same.statusChanged, false);

  // Replay after revoking feishu group access downgrades to pending_verification
  const revoked = replayRunResult(result, cobaltCase.sources, ['cobalt-email']);
  assert.equal(revoked.replayedStatus, 'pending_verification');
  assert.equal(revoked.statusChanged, true);
  assert.equal(revoked.programCheck.hasUnauthorized, true);
});

test('Anthropic, OpenAI, and Ollama adapters build protocol-compliant requests with stage-based thinking', async () => {
  const captured = [];

  const anthropic = createAnthropicProvider({
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKey: 'test-key',
    model: 'deepseek-flash',
    async fetchImpl(url, init) {
      captured.push({ adapter: 'anthropic', url: String(url), body: JSON.parse(init.body), headers: init.headers });
      return Response.json({
        model: 'deepseek-flash',
        content: [{ type: 'text', text: '{"ok":true}' }],
        usage: { input_tokens: 120, output_tokens: 30 },
      });
    },
  });

  await anthropic.generate({
    stage: 'extract',
    schema: EXTRACT_SCHEMA,
    evidence: [],
    context: { person: 'Colin', mockHints: { secret: 'must_not_leak_to_real_llm' } },
  });
  await anthropic.generate({ stage: 'review', schema: CANDIDATE_CARD_SCHEMA, evidence: [], context: {} });

  assert.equal(captured[0].url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.deepEqual(captured[0].body.thinking, { type: 'disabled' });
  assert.equal(captured[0].body.temperature, 0);
  assert.ok(!JSON.stringify(captured[0].body).includes('must_not_leak_to_real_llm'));
  assert.deepEqual(captured[1].body.thinking, { type: 'enabled', budget_tokens: 1500 });

  const openai = createOpenAIProvider({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'test-key',
    model: 'deepseek-flash',
    async fetchImpl(url, init) {
      captured.push({ adapter: 'openai', url: String(url), body: JSON.parse(init.body), headers: init.headers });
      return Response.json({
        model: 'deepseek-flash',
        choices: [{ message: { content: '```json\n{"ok":true}\n```' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      });
    },
  });
  const oaiRes = await openai.generate({ stage: 'extract', schema: EXTRACT_SCHEMA, evidence: [], context: {} });
  assert.equal(oaiRes.jsonText, '{"ok":true}');
  assert.deepEqual(captured[2].body.response_format, { type: 'json_object' });

  const ollama = createOllamaProvider({
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen3:14b',
    async fetchImpl(url, init) {
      captured.push({ adapter: 'ollama', url: String(url), body: JSON.parse(init.body) });
      return Response.json({
        model: 'qwen3:14b',
        message: { content: '{"ok":true}' },
        prompt_eval_count: 90,
        eval_count: 15,
      });
    },
  });
  await ollama.generate({ stage: 'extract', schema: EXTRACT_SCHEMA, evidence: [], context: {} });
  assert.equal(captured[3].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(captured[3].body.think, false);
  assert.deepEqual(captured[3].body.format, EXTRACT_SCHEMA);
});

test('validateSchema catches missing required fields and wrong types', () => {
  const errors = validateSchema({ sourceId: 'a', version: '1' }, EXTRACT_SCHEMA);
  assert.ok(errors.some((e) => e.includes('$.version')));
  assert.ok(errors.some((e) => e.includes('$.citations')));
});
