#!/usr/bin/env node
/**
 * BriefDesk 3-stage evaluation runner, Markdown reporter, trace replay, and cross-model comparison CLI.
 *
 * Examples:
 *   npm run eval:mock
 *   node eval/run.mjs --provider mock --out eval/results/mock.json --md-out eval/results/mock-report.md
 *   node eval/run.mjs --provider anthropic --model deepseek-flash --review-model deepseek-v4-pro --out eval/results/deepseek.json --md-out eval/results/deepseek.md
 *   node eval/run.mjs --compare eval/results/deepseek-flash.json,eval/results/deepseek-v4-pro.json,eval/results/claude.json --md-out eval/results/comparison.md
 *   node eval/run.mjs --replay eval/results/mock.json
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createProvider } from '../src/model/provider.mjs';
import { replayRunResult, runPipeline } from '../src/pipeline/judge.mjs';
import { EVAL_DATASET } from './dataset.mjs';
import {
  aggregateMetrics,
  formatBenchmarkReport,
  formatCrossModelComparison,
  formatMarkdownSummary,
  resolveComparisonEntries,
  scoreCaseResult,
} from './scorer.mjs';

const ALL_PIPELINES = ['single_pass', 'staged_program_only', 'staged_tiered_review'];

function parseArgs(argv) {
  const args = {
    provider: process.env.BRIEFDESK_EVAL_PROVIDER || 'mock',
    model: process.env.BRIEFDESK_MODEL || undefined,
    reviewProvider: process.env.BRIEFDESK_REVIEW_PROVIDER || undefined,
    reviewModel: process.env.BRIEFDESK_REVIEW_MODEL || undefined,
    baseUrl: process.env.BRIEFDESK_BASE_URL || undefined,
    pipelines: ALL_PIPELINES,
    comparePipeline: 'staged_tiered_review',
    cases: null,
    extraDir: null,
    out: null,
    mdOut: null,
    replay: null,
    compare: [],
    concurrency: 1,
    verbose: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--provider' && next) { args.provider = next; i += 1; }
    else if (flag === '--model' && next) { args.model = next; i += 1; }
    else if (flag === '--review-provider' && next) { args.reviewProvider = next; i += 1; }
    else if (flag === '--review-model' && next) { args.reviewModel = next; i += 1; }
    else if (flag === '--base-url' && next) { args.baseUrl = next; i += 1; }
    else if (flag === '--pipelines' && next) {
      const list = next.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length > 0) {
        args.pipelines = list;
        args.comparePipeline = list[list.length - 1];
      }
      i += 1;
    }
    else if (flag === '--pipeline' && next) { args.comparePipeline = next.trim(); i += 1; }
    else if (flag === '--cases' && next) { args.cases = new Set(next.split(',').map((s) => s.trim()).filter(Boolean)); i += 1; }
    else if (flag === '--extra-dir' && next) { args.extraDir = next; i += 1; }
    else if (flag === '--out' && next) { args.out = next; i += 1; }
    else if (flag === '--md-out' && next) { args.mdOut = next; i += 1; }
    else if (flag === '--replay' && next) { args.replay = next; i += 1; }
    else if (flag === '--compare' && next) {
      const files = next.split(',').map((s) => s.trim()).filter(Boolean);
      args.compare.push(...files);
      i += 1;
    }
    else if (flag === '--concurrency' && next) {
      const n = Number(next);
      if (Number.isInteger(n) && n >= 1 && n <= 16) args.concurrency = n;
      i += 1;
    }
    else if (flag === '--verbose') { args.verbose = true; }
  }
  return args;
}

async function writeTextFile(filePath, content) {
  const outPath = resolve(filePath);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, content, 'utf8');
  return outPath;
}

async function runReplay(replayPath) {
  const raw = JSON.parse(await readFile(resolve(replayPath), 'utf8'));
  const caseMap = new Map(EVAL_DATASET.map((c) => [c.id, c]));
  console.log(`BriefDesk 回放校验 · 文件：${replayPath}\n`);

  let changed = 0;
  let total = 0;
  for (const pipelineGroup of raw.results || []) {
    for (const entry of pipelineGroup.runs || []) {
      const testCase = caseMap.get(entry.result.caseId);
      if (!testCase) continue;
      total += 1;
      const replayed = replayRunResult(
        entry.result,
        testCase.sources,
        testCase.context.allowedSourceIds,
      );
      if (replayed.statusChanged) changed += 1;
      const mark = replayed.statusChanged ? '⚠️ CHANGED' : '✔ OK';
      console.log(
        `[${entry.result.pipeline}] ${entry.result.caseId}: ${replayed.previousStatus} -> ${replayed.replayedStatus} (${mark})`,
      );
    }
  }
  console.log(`\n共回放 ${total} 条结果，状态变化 ${changed} 条。`);
}

async function runCompare(compareFiles, { pipeline, mdOut, out }) {
  const artifacts = [];
  for (let i = 0; i < compareFiles.length; i += 1) {
    const filePath = compareFiles[i];
    const absPath = resolve(filePath);
    const data = JSON.parse(await readFile(absPath, 'utf8'));
    artifacts.push({
      ...data,
      filePath: absPath,
      ...(data.runId ? { runId: data.runId } : {}),
    });
  }

  const resolvedEntries = resolveComparisonEntries(artifacts, pipeline);
  const caseCounts = new Map();
  for (const entry of resolvedEntries) {
    for (const run of entry.runs) {
      const caseId = run.score?.caseId || run.result?.caseId;
      if (!caseId) continue;
      caseCounts.set(caseId, (caseCounts.get(caseId) || 0) + 1);
    }
  }
  const comparableCases = resolvedEntries.length >= 2
    ? [...caseCounts.values()].filter((n) => n >= 2).length
    : caseCounts.size;

  const markdown = formatCrossModelComparison(artifacts, { pipeline });
  console.log(markdown);

  if (mdOut) {
    const written = await writeTextFile(mdOut, markdown);
    console.log(`跨模型对比报告已写入：${written}`);
  }
  if (out) {
    const written = await writeTextFile(
      out,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          pipeline,
          comparableCases,
          comparable: comparableCases > 0,
          models: resolvedEntries.map((entry) => ({
            runKey: entry.runKey,
            label: entry.label,
            filePath: entry.artifact.filePath,
            fileName: basename(entry.artifact.filePath),
            provider: entry.artifact.provider,
            reviewProvider: entry.artifact.reviewProvider,
            hasPipeline: Boolean(entry.summary || entry.runs.length > 0),
            summary: entry.summary,
          })),
        },
        null,
        2,
      ),
    );
    console.log(`跨模型对比 JSON 已写入：${written}`);
  }
}

async function loadExtraCases(extraDir) {
  if (!extraDir) return [];
  const absDir = resolve(extraDir);
  let entries;
  try {
    entries = await readdir(absDir);
  } catch {
    return [];
  }
  const extra = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(join(absDir, name), 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.id && Array.isArray(parsed.sources)) {
        extra.push(parsed);
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return extra;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.replay) {
    await runReplay(args.replay);
    return;
  }
  if (args.compare.length > 0) {
    await runCompare(args.compare, {
      pipeline: args.comparePipeline,
      mdOut: args.mdOut,
      out: args.out,
    });
    return;
  }

  const provider = createProvider(args.provider, {
    ...(args.model && { model: args.model }),
    ...(args.baseUrl && { baseUrl: args.baseUrl }),
  });
  const reviewProvider = args.reviewProvider || args.reviewModel
    ? createProvider(args.reviewProvider || args.provider, {
        ...(args.reviewModel || args.model ? { model: args.reviewModel || args.model } : {}),
        ...(args.baseUrl && { baseUrl: args.baseUrl }),
      })
    : provider;

  const extraCases = await loadExtraCases(args.extraDir);
  const allCases = [...EVAL_DATASET, ...extraCases];
  const selectedCases = args.cases
    ? allCases.filter((c) => args.cases.has(c.id))
    : allCases;
  if (selectedCases.length === 0) {
    throw new Error('未匹配到任何评测样本，请检查 --cases 参数');
  }

  console.log(`BriefDesk 三阶段评测开始`);
  console.log(`- Provider: ${provider.name} (${provider.model}) @ ${provider.endpoint}`);
  if (reviewProvider !== provider) {
    console.log(`- Review Provider: ${reviewProvider.name} (${reviewProvider.model})`);
  }
  console.log(`- Pipelines: ${args.pipelines.join(', ')}`);
  console.log(`- Cases: ${selectedCases.length}\n`);

  const summaries = [];
  const fullResults = [];

  for (const pipeline of args.pipelines) {
    const runs = new Array(selectedCases.length);
    let nextIdx = 0;
    const workerCount = Math.min(args.concurrency, selectedCases.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= selectedCases.length) break;
          const testCase = selectedCases[idx];
          const result = await runPipeline({
            pipeline,
            testCase,
            provider,
            reviewProvider,
          });
          const score = scoreCaseResult(testCase, result);
          runs[idx] = { testCase, result, score };

          if (args.verbose || !score.passed) {
            const icon = score.passed ? '✔' : '✖';
            const notes = [...score.safetyViolations, ...score.failures].join('; ');
            console.log(
              `  ${icon} [${pipeline}] ${testCase.id} -> ${result.finalStatus}${notes ? ` (${notes})` : ''}`,
            );
          }
        }
      }),
    );
    const summary = aggregateMetrics(pipeline, runs);
    summaries.push(summary);
    fullResults.push({
      pipeline,
      summary,
      runs: runs.map(({ result, score }) => ({ result, score })),
    });
  }

  console.log('\n### 评测汇总对比\n');
  console.log(formatMarkdownSummary(summaries));

  const payload = {
    generatedAt: new Date().toISOString(),
    datasetSize: selectedCases.length,
    provider: { name: provider.name, model: provider.model, endpoint: provider.endpoint },
    reviewProvider: { name: reviewProvider.name, model: reviewProvider.model, endpoint: reviewProvider.endpoint },
    summaries,
    results: fullResults,
  };

  if (args.out) {
    const outPath = await writeTextFile(args.out, JSON.stringify(payload, null, 2));
    console.log(`\n完整轨迹已写入：${outPath}`);
  }

  if (args.mdOut) {
    const mdReport = formatBenchmarkReport(payload);
    const mdPath = await writeTextFile(args.mdOut, mdReport);
    console.log(`Markdown 评测报告已写入：${mdPath}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
