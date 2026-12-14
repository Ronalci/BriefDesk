# Contributing to BriefDesk

[中文贡献指南摘要](#中文贡献指南摘要)

Thank you for your interest in contributing to **BriefDesk**! BriefDesk is built around a few strict engineering principles:

- **Evidence first:** Every extracted obligation, risk, or deadline must link back to verifiable source citations.
- **Read-only by default:** Channel collectors sync work context without modifying remote mailboxes or chats.
- **Revocation-safe:** Revoked connections or device sessions must never leak into briefings, alerts, AI drafts, or MCP queries.
- **Offline-verifiable:** Core logic, collectors, identity matching, judgment pipelines, benchmarks, and Web integration tests must run deterministically offline without live external credentials.

---

## 1. Local Development Setup

### Prerequisites

- **Node.js:** `>= 22.13` (**Node 24 LTS** recommended — includes Node's built-in `node:sqlite` WAL stability fixes)

### Install & Verify

From the repository root:

```bash
# Install dependencies cleanly from package-lock.json
npm ci

# Launch the one-command interactive web demo (with realistic seeded fixtures)
npm run demo:web

# Run the full offline Node.js test suite
npm test

# Run the 34-case offline benchmark evaluation with the deterministic mock provider
npm run eval:mock
```

---

## 2. Contributing a New Channel Collector

Existing collectors live under `src/collectors/` (`feishu-collector.mjs`, `imap-collector.mjs`, `msgraph-collector.mjs`, `gmail-collector.mjs`, `wecom-collector.mjs`) and are wired into `src/collectors/runner.mjs`.

Every new collector **must** satisfy five contracts:

1. **Strict Read-Only Guarantee**
   - Request only the minimum read-only API scopes / permissions (e.g., IMAP `EXAMINE` instead of `SELECT`, Gmail `gmail.readonly`, Microsoft Graph `Mail.Read`).
   - Never mark messages read/unread, delete, archive, or send messages from a collector.
2. **Atomic Cursor & Provenance Persistence**
   - Persist raw source content into the content-hashed Vault and update SQLite source versions and sync cursors (e.g., `historyId`, `deltaLink`, `seq`, `uidValidity`/`lastUid`, pagination watermark) atomically inside a single SQLite transaction (`withImmediateTransaction`).
   - Re-running sync on the same window or recovering from a mid-batch crash must be strictly idempotent with no duplicate work items.
3. **Revocation & Auth-Expiry Handling**
   - Classify authentication revocation and permission-loss errors cleanly (HTTP `401`/`403`, OAuth `invalid_grant`, revoked token/app errors) with `revoked: true` / `code: 'credential_revoked'` so `src/collectors/runner.mjs` transitions the connection state accurately without corrupting existing cursors or audit records.
   - Ensure revoked sources are excluded from downstream briefings, AI reply drafts, and MCP responses.
4. **Cross-Channel Identity Attributes (R4 / R5 / R6)**
   - Emit normalized participant identity attributes so the deterministic matcher (`src/identity/matcher.mjs`) and P2 assist (`src/identity/p2-assist.mjs`) can link people accurately without false merges:
     - **R4 (Verified Enterprise Email / Domain Binding):** Normalized lowercase email address, corporate domain (excluding public mail domains), and verified flag when attested by the platform.
     - **R5 (Platform Directory / Tenant Account Binding):** Stable platform user ID (`userId`, `openId`, `unionId`, `accountId`), workspace/tenant key, and external/guest indicator.
     - **R6 (Display Name & Corroborating Context):** Raw display name, alias/nickname, channel/chat/thread context, and signature metadata when present, allowing ambiguous candidates to route safely to human confirmation rather than auto-merging.
5. **Offline Automated Tests**
   - Inject HTTP/SDK transports (e.g., custom `fetch` or mock client) so the collector can be tested fully offline under `test/`.
   - Cover at least: initial backfill, incremental cursor advance, duplicate/replay idempotency, rate-limit/retry handling, revocation (`401`/`403`/`invalid_grant`), and R4/R5/R6 identity attribute emission.
   - Register the collector in `src/collectors/runner.mjs` and document its setup and scopes.

---

## 3. Contributing Benchmark Cases to `eval/dataset.mjs`

The evaluation suite (`eval/dataset.mjs`, `eval/scorer.mjs`, `eval/run.mjs`) validates extraction accuracy, deadline discipline, conflict detection, citation integrity, and revocation boundaries.

When adding a new benchmark case:

1. **Anonymized / Fictional Fixtures Only:** Never commit real customer communications, PII, emails, or material non-public information (MNPI). All names, projects, and quotes must be fictional or strictly scrubbed.
2. **Structured Case Definition:** Use the `benchmarkCase(...)` helper in `eval/dataset.mjs` to define:
   - `id`, `category`, and a clear `description`
   - `sources`: raw source records with `id`, `version`, `channel`, `date`, `sender`, `text`, and `quote`
   - `context`: `date`, `person`, `project`, `allowedSourceIds`, `identityConfirmed`, `suggestedFollowupTime`, `knownReplyStatus`, etc.
   - `expected`: precise assertions for required/forbidden facts, deadline discipline (e.g., never fabricating an unstated deadline), revocation enforcement, and citation accuracy
   - `mockHints` (`extractions`, `singlePass`, `summary`, and optional `revisedSummary` / `authorizedOnlySummary`) so `--provider mock` remains deterministic
3. **Verify Locally:**
   ```bash
   npm run eval:mock
   npm test
   ```
   If you have access to a real model provider (DeepSeek, Claude, or local Ollama), you can also run `npm run eval` and compare results with `--compare` before opening a PR.

---

## 4. Pull Request Checklist & Licensing

Before submitting a Pull Request, please verify:

- [ ] `npm test` and `npm run eval:mock` pass cleanly offline.
- [ ] If touching launchd plists: `plutil -lint deploy/macos/*.plist` passes.
- [ ] If touching shell scripts: `bash -n deploy/macos/*.sh` passes and `--dry-run` behavior is preserved.
- [ ] If modifying HTTP endpoints or schemas: `docs/architecture/openapi.yaml` and relevant documentation are updated and valid YAML.
- [ ] Security boundaries (read-only collection, AES-256-GCM credential handling, revocation isolation, SSRF protection) are intact and tested.
- [ ] No secrets, `.env` files, real customer data, or proprietary third-party binaries (such as Tencent's `libWeWorkFinanceSdk_C.so`) are included in the diff.

### License (Inbound = Outbound)

BriefDesk is licensed under the **Apache License, Version 2.0** (`LICENSE`). Under Section 5 of the Apache License 2.0, any contribution you intentionally submit for inclusion in BriefDesk is licensed under the Apache License, Version 2.0, with no additional terms or conditions.

---

## 中文贡献指南摘要

欢迎向 **BriefDesk** 提交代码、评测样本与文档改进！

### 本地开发与测试

需要 Node.js `>= 22.13`（推荐 **Node 24 LTS**）：

```bash
npm ci
npm run demo:web   # 一键启动交互式 Web 演示环境
npm test           # 运行全部离线自动化测试
npm run eval:mock  # 运行 34 例脱敏基准评测（Mock 模式）
```

### 贡献新渠道采集器要求

1. **严格只读：** 仅申请只读权限/接口（如 IMAP `EXAMINE`、只读 OAuth Scope），严禁修改远端邮件或会话状态。
2. **游标原子性：** 原文落库、来源版本写入与增量游标推进须在同一 SQLite 事务内原子提交，确保重试与重启幂等。
3. **撤权处理：** 准确识别 `401`/`403`/`invalid_grant` 等授权撤销错误，保留审计溯源同时阻断撤权内容进入简报、草稿与 MCP。
4. **跨渠道身份字段（R4/R5/R6）：** 输出规范化的企业邮箱/域名、平台账号/租户 ID 及显示名上下文，配合 `src/identity/matcher.mjs` 完成跨渠道识别与人工复核路由。
5. **离线测试：** 在 `test/` 中提供基于 Mock 传输层的离线单测与集成测试，并在 `src/collectors/runner.mjs` 注册接入。

### 贡献评测样本（`eval/dataset.mjs`）

所有新增样本必须完全虚构或彻底脱敏（严禁包含真实客户 PII 或敏感信息），补全 `sources`、`context`、`expected` 与 `mockHints`，并确保 `npm run eval:mock` 与 `npm test` 全部通过。

### 开源许可协议

本项目采用 **Apache License 2.0**。向本仓库提交 Pull Request 即表示您同意依据 Apache-2.0 第 5 条以相同协议（Inbound = Outbound）授权您的贡献，且不提交任何密钥或专有二进制文件（如企微官方 `libWeWorkFinanceSdk_C.so`）。
