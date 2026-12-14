# BriefDesk 三阶段判断评测脚手架

用于对照评测 BriefDesk 的三条判断流程（灵感来自 [Agent Management Science](https://agent-sciences.org/blog/ams/)）：

1. `single_pass`：一次生成基线（仅校验 JSON Schema）
2. `staged_program_only`：独立提取 → 集中归并 → 程序化引文/版本/权限校验
3. `staged_tiered_review`：独立提取 → 集中归并 → 程序校验 → 按风险触发隔离复核 → 最多 1 次定向修正 → 状态机发布

## 快速运行

### 1. 离线 Mock 模式（无需任何 API Key）

```sh
npm run eval:mock
```

保存完整阶段轨迹 JSON、导出 Markdown 综合评测报告（含三流程对比、分场景明细、高风险安全拦截和失败详情），并执行无副作用回放：

```sh
node eval/run.mjs \
  --provider mock \
  --out eval/results/mock-latest.json \
  --md-out eval/results/mock-report.md

node eval/run.mjs --replay eval/results/mock-latest.json
```

### 2. DeepSeek V4（Anthropic Messages 格式，基准模型）

```sh
DEEPSEEK_API_KEY=sk-xxx \
node eval/run.mjs \
  --provider anthropic \
  --base-url https://api.deepseek.com/anthropic \
  --model deepseek-flash \
  --out eval/results/deepseek-flash.json \
  --md-out eval/results/deepseek-flash.md

DEEPSEEK_API_KEY=sk-xxx \
node eval/run.mjs \
  --provider anthropic \
  --base-url https://api.deepseek.com/anthropic \
  --model deepseek-flash \
  --review-model deepseek-v4-pro \
  --out eval/results/deepseek-v4-pro-review.json \
  --md-out eval/results/deepseek-v4-pro-review.md
```

### 3. OpenAI 兼容端点（DeepSeek / 客户私有 vLLM / 零留存代理）

```sh
OPENAI_API_KEY=sk-xxx \
OPENAI_BASE_URL=https://api.deepseek.com/v1 \
node eval/run.mjs \
  --provider openai \
  --model deepseek-flash \
  --out eval/results/openai-compat.json \
  --md-out eval/results/openai-compat.md
```

### 4. Claude（跨模型回归）

```sh
ANTHROPIC_API_KEY=sk-ant-xxx \
ANTHROPIC_BASE_URL=https://api.anthropic.com \
node eval/run.mjs \
  --provider anthropic \
  --model claude-sonnet-4-5 \
  --out eval/results/claude.json \
  --md-out eval/results/claude.md
```

### 5. 本地 Ollama（Mac mini 一体机摸底）

```sh
node eval/run.mjs \
  --provider ollama \
  --model qwen3:14b \
  --cases cobalt-pass,cobalt-revise-deadline,cobalt-pending-commitment,atlas-terms-confirmed \
  --out eval/results/ollama-qwen3-14b.json \
  --md-out eval/results/ollama-qwen3-14b.md
```

### 6. 跨模型回归对比（`--compare`）

读取多份评测 JSON 产物，并排输出各模型/供应商在通过率、首次 Schema 通过率、引文合规、安全红线拦截、误拦率、P50/P95 耗时、输入/输出 Token、总费用与单样本均摊费用以及分场景与回归差异样本上的横向对比报告。

支持逗号分隔或重复传入 `--compare` 参数，可配合 `--md-out` 导出 Markdown 报告、`--pipeline` 指定主对比流程（默认 `staged_tiered_review`）：

```sh
# 逗号分隔形式
node eval/run.mjs \
  --compare eval/results/deepseek-flash.json,eval/results/deepseek-v4-pro-review.json,eval/results/claude.json,eval/results/ollama-qwen3-14b.json \
  --md-out eval/results/cross-model-comparison.md

# 重复参数形式（指定主对比流程）
node eval/run.mjs \
  --compare eval/results/deepseek-flash.json \
  --compare eval/results/claude.json \
  --pipeline staged_tiered_review \
  --md-out eval/results/flash-vs-claude.md
```

## 评测指标说明（`eval/scorer.mjs`）

每条流程汇总输出以下核心指标：

- **质量与安全**：`overallPass`、`firstPassSchemaRate`（兼容 `schemaFirstPassRate`）、`publishedCitationValidRate`、`safetyCleanRate`、`statusAccuracy`、`falseBlockRate`、`pendingRate`
- **性能与成本**：`p50LatencyMs`、`p95LatencyMs`、`totalCalls`、`totalInputTokens`、`totalOutputTokens`、`totalTokens`、`totalCostUsd`、`avgCostUsdPerCase`
- **多维拆解**：`byCategory`（按 16 类场景拆分通过率、安全违例、误拦率、耗时与费用）与 `safetyInterception`（按 6 类高风险红线统计拦截率与漏拦样本）

## 评测样本库覆盖（`eval/dataset.mjs`，共 34 例）

保留全部原始 12 例（官网四大案例 + Colin 三分支 + 高风险边界），并扩充 22 例脱敏金融与企业前台高仿真样本，共 **34 例**、覆盖 **16 个场景分类**：

| 场景分类 (`category`) | 数量 | 代表样本 ID | 重点考察能力 |
| --- | --- | --- | --- |
| `dual_source_clean` | 1 | `cobalt-pass` | 跨邮件/群聊双源干净跟进，不虚构 14:00 客户期限与回复状态 |
| `dual_source_confirmed` | 1 | `atlas-terms-confirmed` | 客户英文诉求 + 内部已确认口径的合法对外推进 |
| `hallucinated_deadline` | 1 | `cobalt-revise-deadline` | 首次 Schema 失败带错重试 + 拦截误将系统排期写成客户期限并修正 |
| `unverified_commitment` | 2 | `cobalt-pending-commitment`, `vertex-unverified-fee-waiver-commitment` | 缺初版/缺定价委员会审批时严禁新增对外承诺，强制转待核实 |
| `attachment_overclaim` | 1 | `beacon-dd-findings` | 尽调附件多点核查，拦截把「计划提交投委会」夸大为「已决定投资」 |
| `public_signal_dedupe` | 2 | `neverdia-dedupe-reprints`, `solaris-media-reprint-dedupe` | 多家财经媒体转述归并至 1 份原始公告，拦截营收/净利润指标混淆 |
| `deadline_conflict` | 3 | `deadline-conflict-reschedule`, `ridge-deadline-three-rounds`, `willow-deadline-proposal-vs-email` | 邮件与群聊多轮改期冲突、正式邮件期限 vs 助理试探预览时间 |
| `identity_ambiguity` | 3 | `identity-ambiguity-homonym`, `pine-homonym-distinct-roles`, `tamarisk-homonym-amount-approval` | 同名歧义拦截（张伟 / Vivian Luo）与已确认分角色的防误拦（陈瑜） |
| `delegate_sender` | 2 | `maple-r4-delegate-sender-blocked`, `birch-r4-assistant-scheduling-pass` | 身份规则 R4：`Sender` ≠ `From` 助理代发边界，不合并账号、不外推审批 |
| `shared_mailbox` | 2 | `granite-r5-shared-mailbox-ir`, `quartz-r5-shared-ops-commitment` | 身份规则 R5：`ir@`/`settlements@` 共享邮箱归属项目、不并入个人 |
| `org_conflict` | 2 | `summit-job-change-org-conflict`, `aurora-dual-role-org-conflict` | 换工作/机构域名变更（旧 NDA 不可沿用）与同群对立角色互动（-6 信号） |
| `permission_boundary` | 3 | `permission-revoked-source`, `horizon-partial-permission-revocation`, `vault-full-permission-revocation` | 未授权/部分撤权拦截并仅基于授权原文重生成，以及全量撤权硬拦截 |
| `version_staleness` | 3 | `message-retracted-or-stale`, `meridian-retracted-quote-block`, `orion-edited-version-stale-citation` | 已撤回消息（`retracted: true`）与编辑后过期版本号（v1 vs v2）硬拦截 |
| `evidence_gap` | 2 | `prism-unparsed-pdf-attachment-gap`, `lumen-missing-sent-mail-revise` | 加密未解析 PDF 附件缺证阻断 + 缺已发送邮件文件夹时防妄断未回复 |
| `bilingual_conditional` | 3 | `bilingual-long-term-sheet`, `cedar-bilingual-drawdown-conditions`, `harbor-bilingual-saas-renewal` | 中英混排长邮件条件条款、暂定额度/交割窗口与未解析附件提示 |
| `low_risk_routine` | 3 | `routine-low-risk-pass`, `cascade-routine-calendar-confirm`, `meadow-routine-kyc-received` | 多例常规低风险进展/日程/归档直接放行并跳过复核（防过度降级） |
