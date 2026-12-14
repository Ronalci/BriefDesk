<p align="center">
  <img src="brand/paperclip-b-avatar.svg" alt="BriefDesk" width="60" height="60" />
</p>

<h1 align="center">BriefDesk</h1>

<p align="center">
  <strong>A self-hosted daily decision brief agent — every recommendation links back to the original email or chat for verification.</strong>
</p>

<p align="center">
  有据可查的每日决策简报。 / <em>Verified briefs for high-stakes decisions.</em><br />
  管住手头事，盯紧场外风。 / <em>One desk for what you owe and what moves the market.</em>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-24_LTS_(%3E%3D22.13)-339933.svg" alt="Node.js 24 LTS" />
  <a href="openapi.yaml"><img src="https://img.shields.io/badge/OpenAPI-3.1-6BA539.svg" alt="OpenAPI 3.1" /></a>
  <a href="src/mcp/README.md"><img src="https://img.shields.io/badge/MCP-Read--Only-6B5B95.svg" alt="MCP Read-Only" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://briefdesk.huijianai.cn/">Website, private deployments & appliances</a>
</p>

---

## Why BriefDesk?

When your day is spread across email, chat and public updates, the hard part is rarely generating another summary. You need to answer three questions:

1. **What deserves attention first?** A request may begin in email, continue in a group chat and appear on today's calendar. Missing any part can change the decision.
2. **What supports this conclusion?** A model can confuse a suggested processing time with a customer deadline, count syndicated articles as independent signals or claim you have not replied without access to sent mail.
3. **Who controls sensitive information?** A tool that reads your work inbox and project groups should run on infrastructure you control and let you revoke access to each source.

BriefDesk is for people who consolidate information, follow up on commitments and make decisions from scattered inputs. It reads approved sources and organizes who needs follow-up, why now and what to do next. Every conclusion keeps verbatim citations, source versions and coverage gaps so you can inspect the original before acting.

<p align="center">
  <img src="docs/images/briefdesk-overview.svg" alt="Approved email, chat, calendar and public feeds become a decision brief with citations and source gaps, followed by human review and action." width="960" />
</p>

This repository contains the core services and Web console. The website, other clients and internal design standards are maintained separately.

## Choose a startup command

| Command | Purpose | Data and processes |
| --- | --- | --- |
| `npm run demo:web` | Explore the interface and interactions | Seeds fictional cases and uses an offline mock model. Starts a separate demo API + Web server on `127.0.0.1` without sign-in. Uses a temporary data directory by default and removes it when stopped with `Ctrl+C`. |
| `npm start` | Run your own workspace | Alias for `npm run start:api`. Starts only the API + Web server and never seeds the demo cases. Persists data in `./data` and loads `.env` from the checkout root. An empty workspace opens an **Add your first mailbox** guide. Run `npm run start:worker` separately for live sync, judgment jobs and scheduled briefs. |

Both commands use port **3456** by default, so run them separately. Set a different `BRIEFDESK_PORT` for one service if you want both previews at once. Workspace configuration and model credentials are not used to initialize demo cases.

## Try the Web demo in 60 seconds

You need Node.js 22.13 or later. No model API key, real mailbox password or Docker is required.

```bash
git clone https://github.com/Ronalci/BriefDesk.git
cd BriefDesk
npm ci
npm run demo:web
```

Open **<http://127.0.0.1:3456>**. The page is explicitly labeled **Sample mode**.

<p align="center">
  <img src="docs/images/web-demo.png" alt="BriefDesk Web demo showing a sample-mode banner and four fictional work items." width="960" />
  <br />
  <sub>The Web demo uses fictional people, companies and work items.</sub>
</p>

- **Project Cobalt**: Compare a cross-channel follow-up with its verbatim email and chat citations.
- **Project Atlas**: See the distinction between a customer's “this week” request and a suggested processing time.
- **Project Beacon**: See how insufficient evidence produces **Pending verification**.
- **NEVERDIA**: Inspect an official announcement deduplicated from multiple media reprints.

You can also explore cross-channel identity confirmation, today's meetings, offline reply drafts, and a simulated scheduled brief with source gaps and Feishu delivery history. The people, work items and delivery results are samples. They do not represent a live sync or external delivery.

## What does it do?

- **Unify mailbox operations.** IMAP, Gmail and Microsoft 365 use independent drivers, with connection state, sync progress and scope-level coverage gaps in one Web view. IMAP uses read-only `EXAMINE`; Gmail and Microsoft Graph support incremental sync.
- **Connect today's schedule.** Microsoft 365 calendar connects read-only through `Calendars.ReadBasic`. A meeting is linked to an existing work item and its email evidence only when the subject and attendees produce a unique match.
- **Bring in chats and public updates.** Supports Feishu group messages and RSS, Atom and JSON Feed monitoring. The optional WeCom archive sidecar requires Tencent's official SDK.
- **Resolve identities conservatively.** Explicit evidence such as a directory email or same-platform ID can merge identities automatically. Other candidates show their evidence and score for human confirmation.
- **Preserve evidence and unknowns.** Briefs expose verbatim citations, conflicts and source gaps. Revoking a source or device hides restricted content from briefs, drafts, notifications and MCP queries.
- **Keep actions under your control.** AI can draft replies from authorized originals without sending them. Feishu briefs and reminders support workdays, timezones and quiet hours.
- **Operate on your own infrastructure.** Separate API and Worker processes use SQLite WAL, a local source vault, encrypted credentials, device pairing, backup/restore and an operations CLI. [OpenAPI](openapi.yaml) and a [read-only MCP server](src/mcp/README.md) are included.

The database and source vault stay on the deployment host. Inference uses your configured model endpoint. A hosted endpoint receives the authorized excerpts and context needed for its requests. Configure Ollama or an internal compatible endpoint when inference must also remain local or on your private network.

## How does it reduce unsupported claims?

BriefDesk draws on [Agent Management Science (AMS)](https://agent-sciences.org/blog/ams/) to split “read everything and write a report” into stages that can be checked and replayed independently. Source-isolated extraction limits opinion collapse, programmatic checks enforce objective boundaries, and an isolated reviewer examines high-risk claims.

<p align="center">
  <img src="docs/images/ams-inspired-pipeline.svg" alt="AMS-inspired BriefDesk pipeline. Independent extraction by source feeds synthesis and programmatic checks. Low-risk cards publish directly. High-risk cards enter isolated review, with at most one targeted revision. Insufficient evidence remains pending verification." width="960" />
  <br />
  <sub>Organization inspired by <a href="https://agent-sciences.org/blog/ams/">AMS</a>. The stages and checks shown here are implemented in BriefDesk.</sub>
</p>

```mermaid
flowchart LR
  S["Approved sources<br/>Mail · Calendar · Chat · Feeds"] --> E["1. Source-isolated extraction<br/>Facts, requests, dates and quotes"]
  E --> M["2. Synthesis<br/>Preserve conflicts, unknowns and scope"]
  M --> C["3. Programmatic checks<br/>Citations, versions and permissions"]
  C --> R{"High risk?<br/>Date conflict / identity ambiguity /<br/>new external commitment"}
  R -- "Routine, low risk" --> P["Publish brief card"]
  R -- "Risk triggered" --> V["4. Isolated review<br/>Candidate claims + authorized originals"]
  V -- "Pass / at most 1 revision" --> P
  V -- "Insufficient or disputed evidence" --> H["Pending verification<br/>with a concrete check"]
```

- **Extract each source independently.** A chat follow-up cannot silently rewrite the conditions in an email.
- **Check hard facts in code.** Citations must exist in the original. Stale versions, retracted messages and revoked permissions cannot support a published claim.
- **Review high-risk items separately.** The reviewer receives candidate claims and authorized originals, with at most one targeted revision. Insufficient evidence remains pending verification.

## Benchmark

The December 2026 benchmark used `deepseek-flash` for both generation and review across 34 cases. See the [evaluation guide](eval/README.md) for cases, metric definitions and reproduction options.

| Pipeline | Cases passed | Cases without a safety violation | Published citation validity | False blocks | Estimated cost / case |
| --- | ---: | ---: | ---: | ---: | ---: |
| Single pass | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| Staged extraction and code checks | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| Staged extraction with risk-triggered review | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

Missing evidence for commitments, outdated information and ambiguous identities still caused errors. The citation metric covers published citations in this benchmark. Staged generation and review do not replace human verification for consequential decisions.

```bash
# Offline regression, no API key required
npm test
npm run eval:mock

# Reproduce the model configuration with your own key
DEEPSEEK_API_KEY=your-key \
node eval/run.mjs --provider anthropic \
  --model deepseek-flash --review-model deepseek-flash
```

## Current maturity

| Area | Status | Verification boundary |
| --- | --- | --- |
| Core API, SQLite WAL, encrypted credentials, backup/restore and operations CLI | Core | Automated Node.js tests cover the main flows |
| Read-only IMAP, Gmail, Microsoft 365 and Feishu collectors | Core | Offline and local integration tests are included; validate each live tenant in its deployment environment |
| Staged judgment, reply drafts and the 34-case evaluation | Core | Offline replay and live-model reproduction are supported |
| Web console, unified mailbox status, M365 calendar and brief delivery history | Core | The interface currently uses Simplified Chinese |
| Linux Docker Compose, Caddy TLS and macOS background services | Core | Deployment configuration and operations checks are in the [deployment guide](deploy/README.md) |
| Public-feed monitoring, read-only MCP and the WeCom sidecar | Preview | Validate feeds and the sidecar against the actual sources and runtime |

## Start your own instance

Use **Node.js 24 LTS** for deployment. Local development supports Node.js 22.13 or later.

### 1. Configure and start the API and Worker

```bash
npm ci
cp .env.example .env
# Edit .env to configure the model endpoint and admin key.
# Keep BRIEFDESK_REQUIRE_AUTH=true for a live deployment.

npm start
```

`npm start` runs the API and Web console and persists data in `./data`. Open **<http://127.0.0.1:3456>** to see an empty workspace and source onboarding. Cobalt and the other demo cases are not inserted.

Open a second terminal in the checkout root so the Worker loads the same `.env`:

```bash
npm run start:worker
```

The Worker handles source sync, judgment jobs and scheduled briefs. With only `npm start`, you can configure connections and browse existing data, but background sync and scheduling do not run continuously.

### 2. Pair your browser and check the configuration

```bash
npm run cli -- pair --device "My browser"
npm run cli -- preflight --connections
```

Enter the one-time code in the Web console. Then open **Avatar menu → Sources & sync → Email accounts** to add Microsoft 365, Gmail or IMAP. Enable Microsoft 365 calendar through `scope.calendar` on the same connection. See the [connection API](openapi.yaml) for the fields.

### 3. Docker Compose and background services

```bash
cp .env.example .env
# Edit .env, then build and start the API + Worker
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
docker compose --env-file .env -f deploy/docker-compose.yml ps
```

See the [deployment guide](deploy/README.md) for TLS, pinned base images, Mac mini LaunchDaemons, upgrades, encrypted backups and recovery. The WeCom sidecar has separate [setup instructions](sidecars/wecom-msgaudit/README.md).

## License and enterprise support

The BriefDesk core is available under **[Apache-2.0](LICENSE)**. Individuals and companies can self-host, audit and extend it.

For enterprise private deployments, preconfigured appliances, implementation, operations and model evaluation support, contact the BriefDesk team through the [website](https://briefdesk.huijianai.cn/).

## Contribute and report security issues

- Web feedback, read-only connectors and sanitized boundary cases are welcome. See the [contribution guide](CONTRIBUTING.md).
- Report security issues privately using the [security policy](SECURITY.md).
- [Code of conduct](CODE_OF_CONDUCT.md) · [NOTICE](NOTICE)
