# Security Policy

[中文版本](#安全策略中文版)

BriefDesk processes high-stakes work communications, client obligations, and internal enterprise context. We treat security, data residency, and authorization boundaries as core product invariants.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

Security fixes are released on the latest `0.1.x` line. We recommend keeping your BriefDesk deployment and Node.js runtime (Node 24 LTS recommended, `>= 22.13`) up to date.

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue, pull request, or discussion for exploitable security vulnerabilities.**

To report a security issue privately, please use one of the following channels:

1. **GitHub Security Advisories (Preferred):** Use the **"Report a vulnerability"** button in the **Security** tab of this GitHub repository to open a private advisory directly with the maintainers.
2. **Private Contact:** Reach the BriefDesk team privately via our official website at [https://briefdesk.huijianai.cn/](https://briefdesk.huijianai.cn/).

### What to Include

To help us triage and remediate quickly, please include:

- Affected component(s), file path(s), or API endpoint(s)
- BriefDesk version / commit SHA, Node.js version, and OS / deployment mode (macOS LaunchDaemon, Linux Docker, WeCom sidecar, or MCP server)
- Clear step-by-step reproduction instructions or a minimal proof of concept
- Potential security impact (e.g., cross-source leakage, revocation bypass, credential exposure, SSRF, privilege escalation)
- Any suggested mitigation or patch (optional)

### Response Expectations

- **Acknowledgement:** Within 3 business days (72 hours).
- **Triage & Assessment:** Within 7 business days, including severity assessment and planned remediation timeline.
- **Coordinated Disclosure:** We ask reporters to keep details confidential until a fix is released and operators have had a reasonable window to upgrade. Credit will be given in the release notes/advisory unless anonymity is requested.

## Security Architecture & In-Scope Threat Model

BriefDesk is designed to run on user-controlled infrastructure (e.g., an on-premise Mac mini or Linux x86-64 host) with strict read-only collection and authorization boundaries. The following controls are **in scope** for security reports:

1. **Data Residency & Storage Isolation**
   - All structured records (SQLite WAL) and content-hashed raw source blobs (Vault) remain on the operator's host. No mandatory cloud relay is required.
   - Encrypted backups (`briefdesk backup` / `verify-backup` / `restore`) must preserve confidentiality and integrity, and database upgrades enforce a mandatory pre-migration backup.
2. **Credential Encryption & Secret Handling**
   - Stored channel credentials (OAuth tokens, app secrets, IMAP passwords) are encrypted at rest with **AES-256-GCM** using a host-managed master key (`0700` key directory, `0600` key file).
   - Secrets, private keys, and raw tokens must never be logged, exposed in API error responses, or leaked into model prompts or UI state.
3. **Authentication & Device Session Revocation**
   - Authenticated API deployments enforce admin key and paired device session verification.
   - Revoking a device session must take effect immediately across HTTP API endpoints and the read-only MCP server.
4. **Revocation-Safe Boundaries (Drafts, Pipeline, MCP, Notifiers)**
   - Revoked connections or revoked sources must never leak into:
     - AI reply draft generation (`POST /api/v1/work-items/:id/draft/generate`),
     - Scheduled briefings or instant notifications (`src/notify/`),
     - Read-only MCP queries (`src/mcp/`, which enforces SQLite `PRAGMA query_only = ON` plus device session auth),
     - Three-stage extraction, synthesis, and review replay (`src/pipeline/`).
   - Collectors must maintain read-only behavior against upstream work platforms (e.g., IMAP `EXAMINE`, read-only OAuth scopes) and never mutate remote mailboxes or chats.
5. **SSRF Protection on Public Feeds**
   - Public web / RSS / Atom / JSON Feed monitoring (`src/monitoring/`) validates URLs and schemes and blocks requests targeting loopback, link-local, RFC 1918 private networks, and cloud instance metadata endpoints. Bypassing these checks (including via DNS rebinding or HTTP redirects) is in scope.
6. **Safe macOS & Linux Operational Scripts and Containers**
   - `deploy/macos/install.sh`, `deploy/macos/upgrade.sh`, `deploy/macos/uninstall.sh`, and launchd plists must avoid unsafe shell injection, symlink/path traversal attacks, and overly permissive file modes, while supporting `--dry-run`.
   - Production containers (`deploy/docker/Dockerfile`, `sidecars/wecom-msgaudit/Dockerfile`) run as dedicated non-root users with restricted secret/key mount permissions.

### Out of Scope

- Compromise of the host operating system or root/administrator account on the self-hosted machine.
- Vulnerabilities solely in third-party upstream services (e.g., Feishu, Microsoft 365, Google Workspace, Tencent WeCom, or external LLM APIs) or in proprietary Tencent WeCom SDK binaries obtained outside this repository.
- Denial-of-service attacks requiring only excessive unauthenticated traffic against an exposed instance deployed without a reverse proxy/rate limiter.

---

## 安全策略（中文版）

BriefDesk 处理高敏感度的工作沟通、客户承诺与内部项目信息，我们将数据驻留、最小权限与撤权隔离视为核心安全红线。

### 支持版本

| 版本 | 是否提供安全更新 |
| ---- | ---------------- |
| `0.1.x` | 支持 |
| `< 0.1.0` | 不支持 |

### 漏洞私密上报方式

**请勿通过公开的 GitHub Issue、Pull Request 或 Discussion 披露可被利用的安全漏洞。**

请通过以下任一私密渠道联系维护团队：

1. **GitHub Security Advisories（推荐）：** 在本仓库的 **Security** 页面点击 **Report a vulnerability** 提交私密安全通告。
2. **官方私密联系渠道：** 通过官网 [https://briefdesk.huijianai.cn/](https://briefdesk.huijianai.cn/) 联系 BriefDesk 安全团队。

提交报告时，请尽量提供受影响模块/接口、版本号、Node.js 与操作系统环境、复现步骤或最小 PoC、潜在安全影响及建议修复方案。我们将在 **3 个工作日（72 小时）内**确认收到，并在 **7 个工作日内**完成评估与修复排期，与报告人协同披露。

### 安全架构与受理范围

以下安全边界均属于本仓库漏洞受理范围：

- **本地数据驻留与备份加密：** SQLite WAL 与内容哈希 Vault 仅存放在用户自有主机，备份与迁移前强制快照均保持加密与完整性校验。
- **凭证加密存储：** 渠道连接凭证采用 **AES-256-GCM** 静态加密，主密钥目录/文件受严格权限保护。
- **设备会话鉴权与即时撤权：** 管理密钥与配对设备会话支持即时吊销，并在 HTTP API 与只读 MCP Server 同步生效。
- **撤权隔离边界：** 已被撤销授权的连接或原文严禁泄露至 AI 回复草稿生成、三阶段判断与回放、定时简报/即时提醒推送，以及强制开启 SQLite `query_only` 的只读 MCP 查询接口。
- **公开舆情源 SSRF 防护：** 公开 RSS/Atom/JSON Feed 采集器拦截内网、回环、链路本地及云元数据地址访问（含重定向绕过）。
- **macOS / Linux 运维脚本与容器安全：** 安装/升级/卸载脚本（含 `--dry-run`）、launchd plist 与非 root 容器镜像须防范命令注入、路径穿越与密钥权限过宽。
