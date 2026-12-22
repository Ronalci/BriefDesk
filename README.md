<p align="center">
  <img src="src/server/ui/assets/paperclip-b-avatar.svg" alt="BriefDesk" width="60" height="60" />
</p>

<h1 align="center">BriefDesk</h1>

<p align="center">
  <strong>Self-hosted daily decision brief agent — every recommendation links back to the original email or chat.</strong>
</p>

<p align="center">
  有据可查的每日决策简报 · <em>Verified briefs for high-stakes decisions.</em>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-24_LTS_(%3E%3D22.13)-339933.svg" alt="Node.js 24 LTS" />
  <a href="docs/architecture/openapi.yaml"><img src="https://img.shields.io/badge/OpenAPI-3.1-6BA539.svg" alt="OpenAPI 3.1" /></a>
  <a href="docs/guides/mcp.zh-CN.md"><img src="https://img.shields.io/badge/MCP-Read--Only-6B5B95.svg" alt="MCP Read-Only" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://briefdesk.huijianai.cn/">Website &amp; private deployments</a>
</p>

---

## Why BriefDesk?

Most AI inbox tools generate another smooth summary you still cannot trust. When decisions span emails, group chats, attachments, and today's calendar, you actually need three things:

1. **Priority across channels.** A request starts in email, gets nudged in Feishu or DingTalk, and shows up on today's calendar. Missing one message changes the answer.
2. **Verifiable facts.** Models confuse suggested follow-up times with customer deadlines, double-count reprinted news, or claim you never replied without reading Sent mail.
3. **Full data custody.** Anything reading work email and project groups should run on hardware you control, with source-level revocation and strict local encryption.

BriefDesk pulls read-only data from approved sources and produces concise briefs showing **who needs follow-up, why now, and what to do next** — with verbatim citations, source versions, and explicit coverage gaps you can verify before acting.

<p align="center">
  <img src="docs/assets/readme/briefdesk-overview.png" alt="Approved email, chat, calendar and public feeds become a decision brief with citations and source gaps, followed by human review and action." width="960" />
</p>

> This repository hosts the BriefDesk core service and Web console. The marketing site, extra clients, and internal specs are maintained separately.

---

## Key Capabilities

- **One workspace for email, chat, feeds, and calendar** — Plug-in channel registry covering IMAP presets (Tencent Exmail, QQ, Aliyun, NetEase, generic IMAP), Gmail, Microsoft 365 (+ read-only Calendar), **Feishu long connection (WSClient)**, **DingTalk Stream mode** (zero-dependency Node 22+ native WebSocket), WeCom archive sidecar, RSS/Atom/JSON Feed, and inbound Webhooks — no public domain required for Feishu or DingTalk.
- **Attachment text extraction with safe retention** — Parses PDF, HTML, CSV, TXT, MD, and JSON attachments locally with head-and-tail truncation (~50 KB cap), honestly flags unparsed binaries/encrypted PDFs as gaps, and prunes cached media via `BRIEFDESK_MEDIA_RETENTION_DAYS` (default `30`).
- **Source-isolated, auditable reasoning** — Breaks synthesis into three checkable stages: per-source extraction, programmatic citation/authorization checks, and isolated high-risk review. Revoked or retracted sources are automatically hidden from briefs, drafts, notifications, and MCP queries.
- **Model resilience & cost routing** — Configure **DeepSeek, Qwen (Aliyun), Doubao (Volcengine), Zhipu GLM, Kimi (Moonshot), OpenAI, Anthropic, local Ollama, or any OpenAI-compatible endpoint** right in the Web UI. Supports a cheaper fast **utility model** for Stage 1 extraction and automatic **failover** on `401`/`403`/`429`/5xx (local `ollama` never fails over to the cloud).
- **Human-in-the-loop actions** — AI drafts replies strictly from authorized originals and never auto-sends. Scheduled daily briefs and reminders support workdays, timezones, quiet hours, and allowlisted Feishu or DingTalk delivery.
- **Local-first ops & read-only MCP** — SQLite WAL + content-addressed vault + encrypted credentials at rest, device pairing, encrypted backup/restore CLI, [OpenAPI 3.1](docs/architecture/openapi.yaml), Security Records UI, and a [read-only MCP server](docs/guides/mcp.zh-CN.md) for Claude Desktop and Cursor.

Data and the source vault stay on your host. When you choose a cloud model, only the authorized excerpts required for inference are sent to that endpoint. Use **Ollama** or an internal compatible gateway for fully offline inference.

---

## Try It in 60 Seconds

Requires **Node.js 22.13+** (Node.js 24 LTS recommended for production). No API key, mailbox password, or Docker needed.

```bash
git clone https://github.com/Ronalci/BriefDesk.git
cd BriefDesk
npm ci
npm run demo:web
```

Open **<http://127.0.0.1:3456>** to explore the isolated **Sample mode** with four fictional cases:

<p align="center">
  <img src="docs/assets/readme/web-demo.png" alt="BriefDesk Web demo showing a sample-mode banner and four fictional work items." width="960" />
  <br />
  <sub>All people, companies, and delivery records in Sample mode are fictional.</sub>
</p>

- **Project Cobalt** — Cross-channel email + chat follow-up with verbatim citations.
- **Project Atlas** — Distinguishes a customer's "this week" request from a suggested processing time.
- **Project Beacon** — Downgrades insufficient evidence to **Pending verification**.
- **NEVERDIA** — Deduplicates an official announcement from reprinted news articles.

---

## Choose a Startup Command

| Command | Best for | Details |
| --- | --- | --- |
| `npm run start:all` | Personal workspace **(recommended)** | Starts API + Web console and background Worker/Collector together. Persists data in `./data`, lets you set up AI models, sources, schedules, and MCP right in the UI, and includes a **1-click Sample mode sandbox** (`/?mode=demo`) that never touches real data. |
| `npm start` | Split-process API only | Alias for `npm run start:api`. Run `npm run start:worker` in another process for background sync, judgment jobs, and scheduled briefs. |
| `npm run demo:web` | Standalone preview | Boots straight into Sample mode on `127.0.0.1` with offline mock models and a temporary directory cleaned up on `Ctrl+C`. |

All three listen on port **3456** by default.

---

## Supported Channels & Models

| Category | Supported integrations | Mode / Notes |
| --- | --- | --- |
| **Email** | Tencent Exmail, QQ Mail, Aliyun, NetEase, generic IMAP, Gmail, Microsoft 365 | Read-only (`EXAMINE` for IMAP, incremental sync for Gmail / Graph), domestic authorization-code presets |
| **Calendar** | Microsoft 365 (`Calendars.ReadBasic`) | Read-only meeting links matched uniquely by subject and attendees |
| **Team Chat** | **Feishu** (WSClient long connection), **DingTalk** (Stream mode), **WeCom** (archive sidecar) | No public domain needed for Feishu/DingTalk; pre-save connectivity test and Feishu chat picker |
| **Feeds & Push** | RSS / Atom / JSON Feed, inbound Webhook | Extensible via the built-in channel registry; test-push button for Webhooks |
| **Notifications** | Feishu DM, DingTalk DM | Allowlisted recipients, idempotency, workdays & quiet hours |
| **AI Models** | DeepSeek, Qwen, Doubao, Zhipu GLM, Kimi, OpenAI, Anthropic, Ollama, custom OpenAI-compatible | Encrypted local storage, hot-reload without restart, utility model routing & failover |

---

## How BriefDesk Cuts Unsupported Claims

Inspired by [Agent Management Science (AMS)](https://agent-sciences.org/blog/ams/), BriefDesk splits "read everything and write a report" into independent stages you can inspect and replay:

<p align="center">
  <img src="docs/assets/readme/ams-inspired-pipeline.png" alt="AMS-inspired BriefDesk pipeline." width="960" />
</p>

1. **Source-isolated extraction** — A chat nudge cannot silently rewrite terms stated in an email.
2. **Programmatic hard checks** — Verifies every citation exists verbatim; blocks stale versions, retracted messages, and revoked sources.
3. **Isolated risk-triggered review** — High-risk items go to a separate reviewer with at most one targeted revision; unresolved gaps stay **Pending verification**.

### Benchmark

December 2026 live evaluation with `deepseek v4.1 flash` across 34 cases (the offline regression suite now includes **36 cases**, adding 2 indirect prompt-injection red-team cases, plus 1-click redacted eval export from any item). See the [evaluation guide](docs/development/evaluation.md) for definitions and reproduction steps.

| Pipeline | Cases passed | No safety violation | Published citation validity | False blocks | Est. cost / case |
| --- | ---: | ---: | ---: | ---: | ---: |
| Single pass | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| Staged extraction + code checks | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| Staged extraction + risk-triggered review | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

> Staged checks reduce unsupported claims but do not replace human verification on high-stakes decisions.

```bash
# Offline regression & mock eval (no API key required)
npm test
npm run eval:mock

# Live model benchmark
DEEPSEEK_API_KEY=your-key \
node eval/run.mjs --provider anthropic \
  --model deepseek-flash --review-model deepseek-flash
```

---

## Self-Host Your Own Instance

### Option A: One-command local run

```bash
npm ci
npm run start:all
```

Open **<http://127.0.0.1:3456>**. Configure your AI model in **Settings → AI Model**, connect sources in **Sources & Sync**, and schedule daily briefs in **Briefs & Reminders** — no manual `.env` editing required for local use.

For shared networks or production, copy `.env.example` to `.env`, set `BRIEFDESK_REQUIRE_AUTH=true`, and pair your browser:

```bash
npm run cli -- pair --device "My browser"
npm run cli -- preflight --connections
```

### Option B: Docker Compose

```bash
cp .env.example .env
# Edit .env (keep BRIEFDESK_REQUIRE_AUTH=true for production)
docker compose --env-file .env -f deploy/docker/docker-compose.yml up -d --build
docker compose --env-file .env -f deploy/docker/docker-compose.yml ps
```

See the [deployment guide](docs/guides/deployment.md) for Caddy TLS, macOS LaunchDaemons, upgrades, encrypted backups, and disaster recovery. WeCom archive sidecar setup lives in [sidecars/wecom-msgaudit/README.md](sidecars/wecom-msgaudit/README.md).

---

## Current Maturity

| Area | Status | Notes |
| --- | --- | --- |
| Core API, SQLite WAL, encrypted credentials, backup/restore CLI | Core | Covered by automated Node.js tests |
| IMAP, Gmail, Microsoft 365, Feishu & DingTalk Stream collectors | Core | Offline & local integration tests included; verify live tenants on deployment |
| Attachment parsing, utility routing & model failover | Core | PDF/HTML/CSV/text extraction with retention cleanup; local Ollama never fails over to cloud |
| Three-stage judgment, drafts & 36-case eval suite | Core | Replayable offline; benchmark table reflects the Dec 2026 34-case live run |
| Web console, Security Records, M365 calendar & brief history | Core | UI is currently Simplified Chinese |
| Docker Compose, Caddy TLS & macOS LaunchDaemons | Core | Documented in the [deployment guide](docs/guides/deployment.md) |
| Public feeds, read-only MCP & WeCom sidecar | Preview | Validate against target feeds and runtime SDK |

---

## License, Support & Contributing

- **License**: [Apache-2.0](LICENSE). Self-host, audit, and extend freely. Project brand assets (name, logo, "小简") remain covered by [NOTICE](NOTICE).
- **Enterprise support**: Private deployments, preconfigured appliances, ops, and model evaluations — visit [briefdesk.huijianai.cn](https://briefdesk.huijianai.cn/).
- **Contribute**: Bug reports, read-only connectors, and redacted edge cases are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **Security**: Please report vulnerabilities privately per [SECURITY.md](SECURITY.md).
