# BriefDesk

> Verified briefs for high-stakes decisions.
>
> One desk for what you owe and what moves the market.

[简体中文](README.zh-CN.md) · [Website, private deployments & appliances](https://briefdesk.huijianai.cn/)

BriefDesk is a self-hosted daily decision brief for people who face more information than they can review. Work commitments are scattered across email and chat, while announcements and other public updates can change what matters today. BriefDesk brings approved sources into a browser workspace so you can see what needs attention, check the original evidence, and decide what to do next.

## Try the Web demo

Open a terminal in the `briefdesk-core` checkout. The demo uses local example data and an offline mock provider.

```bash
npm ci
npm run demo:web
```

Open [http://127.0.0.1:3456](http://127.0.0.1:3456). Open **Project Cobalt** and check a cited excerpt against its original in the evidence view. **Project Beacon** shows what a brief looks like when evidence still needs verification. The demo listens on loopback and removes its temporary data when stopped with `Ctrl+C`.

## What the core includes

| Need | Available in the core |
| --- | --- |
| Keep track of commitments across channels | Read-only IMAP, Gmail, Microsoft 365 and Feishu connectors. The optional WeCom archive sidecar requires Tencent’s SDK. |
| Track developments outside your inbox | RSS, Atom and JSON Feed monitoring with coverage reporting, deduplication and human review. |
| Understand what supports a conclusion | Source-by-source extraction, synthesis and risk-triggered review. Code checks citations against authorized source versions. The brief surfaces conflicts and missing evidence. |
| Follow up on decisions | Browser views for briefs, contacts and evidence, plus reply drafts and optional Feishu briefings and reminders. |
| Operate on your own infrastructure | SQLite WAL, a local source vault, encrypted credentials and backup/restore, device pairing, [OpenAPI](openapi.yaml) and an optional [read-only MCP server](src/mcp/README.md). |

The Web console currently uses Simplified Chinese. Connectors are covered by offline and local integration tests. The WeCom sidecar, feed monitoring and read-only MCP server are preview features.

## Self-host

Use Node.js 24 LTS for deployment. Local development and the demo also support Node.js 22.13 or later.

1. Run `npm ci` and `cp .env.example .env`. The sample enables device pairing and uses the offline `mock` provider so you can verify startup.
2. Run `npm run start:api` and `npm run start:worker` in separate terminals from the checkout root. Both use the same instance data directory.
3. Run `npm run cli -- pair --device "My browser"` in a third terminal. Open [http://127.0.0.1:3456](http://127.0.0.1:3456), enter the one-time code, and open the brief.
4. Before connecting real data, configure the model and authorized sources for your deployment. Run `npm run cli -- preflight --connections` to check the configuration.

See the [deployment guide](deploy/README.md) for Docker Compose, Caddy TLS, macOS server services, backups and recovery.

### Storage and inference

BriefDesk stores its database and source vault on your host and encrypts connection credentials at rest. Inference runs at the configured model endpoint. When you use a hosted endpoint, the authorized excerpts and context needed for the request are sent there. Use a local or internal endpoint if inference must stay on your infrastructure.

## Benchmark

The December 2026 benchmark used `deepseek-flash` for both generation and review across 34 cases. Test cases and scoring are in the [evaluation guide](eval/README.md).

| Pipeline | Cases passed | Cases without a safety violation | Published citation validity | False blocks | Estimated cost / case |
| --- | ---: | ---: | ---: | ---: | ---: |
| Single pass | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| Staged extraction and code checks | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| Staged extraction with risk-triggered review | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

Missing evidence for commitments, outdated information and ambiguous identities still caused errors. The citation metric covers published citations in this benchmark. Run `npm test` and `npm run eval:mock` for offline regression checks. To reproduce the live configuration, use `node eval/run.mjs --provider anthropic --model deepseek-flash --review-model deepseek-flash` with your own model API key.

## Feedback and enterprise deployments

Open an issue for Web feedback or connector requests and include a sanitized example when you can. See the [contribution guide](CONTRIBUTING.md) and [private security reporting instructions](SECURITY.md).

The core is available under [Apache-2.0](LICENSE). For enterprise private deployments, preconfigured appliances or implementation and operations support, contact the BriefDesk team through the [website](https://briefdesk.huijianai.cn/).
