<p align="center">
  <img src="src/server/ui/assets/paperclip-b-avatar.svg" alt="BriefDesk" width="60" height="60" />
</p>

<h1 align="center">BriefDesk</h1>

<p align="center">
  <strong>装在自己机器上的每日决策简报 Agent —— 每条建议都能点回原始邮件和聊天记录核对。</strong>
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
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="https://briefdesk.huijianai.cn/">官网与企业私有化 / 一体机</a>
</p>

---

## 为什么做 BriefDesk？

大多数 AI 工具并不缺「再帮你总结一遍」，缺的是三件真正决定能不能用的事：

1. **跨渠道排优先级**：一件事先在邮件里提出，又在飞书 / 钉钉群被催，还出现在今天的日历里，漏掉任何一环都会判断错。
2. **结论有据可查**：模型容易把建议处理时间当成客户期限、把媒体转述当成多条独立信源，或在没读已发送邮件时断言「你还没回」。
3. **数据握在自己手里**：读工作邮箱和项目群的工具，理应跑在你能控制的电脑、Mac mini 或私有服务器上，并能随时撤销某个来源的授权。

BriefDesk 只读同步你批准的来源，把「该跟进谁、为什么是现在、下一步做什么」整理成简洁简报，每条结论附带**逐字引文、来源版本和覆盖缺口**，点一下就能回到原文核对。

<p align="center">
  <img src="docs/assets/readme/briefdesk-overview.zh-CN.png" alt="获批的邮件、群聊、日历和公开信源进入 BriefDesk，生成带原文引文和来源缺口的决策简报，再由人核对和行动。" width="960" />
</p>

> 本仓库包含核心服务与 Web 控制台；官网、其他客户端与内部规范独立维护。

---

## 核心能力

- **全渠道统一接入（免公网域名）**：内置渠道自注册表，开箱支持国内邮箱授权码预设（腾讯企业邮 / QQ / 阿里 / 网易）、通用 IMAP、Gmail、Microsoft 365（含只读日历）、**飞书长连接（WSClient）**、**钉钉 Stream 模式**（零依赖 Node 22+ 原生 WebSocket）、企业微信会话存档、RSS / Atom / JSON Feed 与 Webhook 推送。
- **附件纯文本提取与自动清理**：本地解析 PDF、HTML、CSV、TXT、MD、JSON 附件并留头尾安全截断（约 50 KB 上限）；二进制或加密 PDF 诚实标为覆盖缺口；缓存媒体按 `BRIEFDESK_MEDIA_RETENTION_DAYS` 定期清理（默认 30 天）。
- **三阶段防幻觉与授权隔离**：分源提取、程序校验引文与版本、高风险事项独立复核；来源撤权或消息撤回后，简报、草稿、提醒与 MCP 查询同步隐藏受限内容。
- **模型高可用与省钱分流**：直接在 Web 界面加密配置 **DeepSeek、通义千问、豆包、智谱 GLM、Kimi、OpenAI、Anthropic、本机 Ollama 或任意兼容接口**（无需改 `.env` 重启）。支持分源提取走便宜快模型（省钱分流），以及主模型 `401` / `403` / `429` / 5xx 时自动切备用模型（本机 Ollama 永不外泄到云端）。
- **行动留在人手里**：AI 仅基于授权原文起草回复，绝不自动代发；每日简报和提醒支持工作日、时区、免打扰及飞书 / 钉钉私信白名单推送。
- **本地运维与只读 MCP**：SQLite WAL、本地原文库、凭证加密存储、设备配对、加密备份恢复 CLI、[OpenAPI 3.1](docs/architecture/openapi.yaml)、安全记录页，以及供 Claude Desktop / Cursor 使用的[只读 MCP 服务](docs/guides/mcp.zh-CN.md)。

数据库和原文库始终保存在你的主机上；接入云端模型时仅发送推理所需的授权片段，需要完全离线时选择 **Ollama** 或内网兼容端点即可。

---

## 60 秒体验演示

需要 **Node.js 22.13+**（部署推荐 Node.js 24 LTS），无需 API Key、真实邮箱密码或 Docker。

```bash
git clone https://github.com/Ronalci/BriefDesk.git
cd BriefDesk
npm ci
npm run demo:web
```

打开 **<http://127.0.0.1:3456>**，即可体验隔离的「样例模式」（内置 4 组虚构案例）：

<p align="center">
  <img src="docs/assets/readme/web-demo.png" alt="BriefDesk Web 演示界面，顶部明确标注样例模式，下方展示四个虚构工作事项。" width="960" />
  <br />
  <sub>样例模式中的人物、公司和投递记录均为虚构演示数据。</sub>
</p>

- **Project Cobalt**：对照跨邮件与群聊的跟进结论和逐字引文。
- **Project Atlas**：区分客户「本周」期限与系统建议处理时间。
- **Project Beacon**：查看证据不足时如何自动降级为「待核实」。
- **NEVERDIA**：查看官方公告与多家媒体转述的去重结果。

---

## 三种启动方式

| 命令 | 适用场景 | 说明 |
| --- | --- | --- |
| `npm run start:all` | 运行自己的真实工作区（**推荐**） | 一键同时启动 API / Web 控制台与后台同步 Worker；数据持久化在 `./data`，可在界面直接配置 AI 模型、接入来源、测试连接与定时简报，并自带**一键「查看样例」隔离沙箱（`/?mode=demo`）**。 |
| `npm start` | 分进程部署（仅 API + Web） | 等同 `npm run start:api`，需另开进程运行 `npm run start:worker` 以执行定时同步、分析与简报调度。 |
| `npm run demo:web` | 独立演示预览 | 直接进入样例模式，使用离线 Mock 模型与临时目录，按 `Ctrl+C` 自动清理。 |

以上命令默认均监听 **3456** 端口。

---

## 支持的渠道与模型

| 类别 | 已支持 | 说明 |
| --- | --- | --- |
| **工作邮箱** | 腾讯企业邮、QQ 邮箱、阿里 / 网易企业邮、通用 IMAP、Gmail、Microsoft 365 | IMAP 只读 `EXAMINE` 不改未读，Gmail / Graph 增量同步，支持授权码快捷预设 |
| **日程** | Microsoft 365 日历（`Calendars.ReadBasic`） | 只读同步；主题与参与者唯一匹配时自动关联待办 |
| **群聊** | **飞书**（长连接 WSClient）、**钉钉**（Stream 模式）、**企业微信**（会话存档 Sidecar） | 飞书 / 钉钉免公网域名直连；保存前测试连通性，飞书支持一键拉取群列表 |
| **订阅与推送** | RSS / Atom / JSON Feed、Webhook 推送 | 支持渠道自注册表扩展，Webhook 自带测试推送 |
| **私信提醒** | 飞书私信、钉钉私信 | 接收人白名单、幂等投递、工作日与免打扰 |
| **AI 模型** | DeepSeek、通义千问、豆包、智谱 GLM、Kimi、OpenAI、Anthropic、Ollama、自定义兼容接口 | 密钥本地加密保存，热生效无需重启；支持省钱分流与故障备用切换 |

---

## 怎么让 AI 少胡说？

BriefDesk 参考 [Agent Management Science (AMS)](https://agent-sciences.org/blog/ams/)，把「读完所有消息直接写日报」拆成可检查、可回放的流水线：

<p align="center">
  <img src="docs/assets/readme/ams-inspired-pipeline.zh-CN.png" alt="AMS 启发的 BriefDesk 判断流水线。" width="960" />
</p>

1. **分源独立提取**：一条群聊追问不能悄悄改写原邮件里的条件。
2. **程序校验硬事实**：引文必须原样出现在原文里；过期版本、已撤回消息、已撤权来源不能支撑发布结论。
3. **高风险独立复核**：只向复核模型提供候选结论和授权原文，最多定向修正一次，证据不足保持「待核实」。

### 评测基准

2026 年 12 月使用 `deepseek v4.1 flash` 完成 34 例实测（当前离线回归集已扩充至 **36 例**，新增 2 例间接提示词注入红队用例，并支持在详情页「开发者工具」中一键导出脱敏样本）。指标定义与复现步骤见[评测说明](docs/development/evaluation.md)。

| 流程 | 综合通过 | 无安全违例样本占比 | 已发布引文合规率 | 误拦率 | 单例估算成本 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 一次生成 | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| 分源提取 + 程序校验 | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| 分源提取 + 风险触发复核 | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

> 流程拆分与独立复核能明显减少胡说，但不能替代人对关键决策的最终确认。

```bash
# 离线回归与 mock 评测（无需 API Key）
npm test
npm run eval:mock

# 使用自备 Key 复现真实模型评测
DEEPSEEK_API_KEY=你的Key \
node eval/run.mjs --provider anthropic \
  --model deepseek-flash --review-model deepseek-flash
```

---

## 正式启动自己的实例

### 方式一：本机一键启动

```bash
npm ci
npm run start:all
```

打开 **<http://127.0.0.1:3456>**。直接在界面里「系统设置 → AI 模型」填密钥、「来源与同步」接入邮箱 / 飞书 / 钉钉 / 企微 / Webhook、「简报与提醒」设时间即可，本机使用无需先手改 `.env`。

部署到内网或公网时，复制 `.env.example` 为 `.env`，保持 `BRIEFDESK_REQUIRE_AUTH=true`，并签发配对码：

```bash
npm run cli -- pair --device "我的浏览器"
npm run cli -- preflight --connections
```

### 方式二：Docker Compose 部署

```bash
cp .env.example .env
# 编辑 .env 后构建并启动 API + Worker
docker compose --env-file .env -f deploy/docker/docker-compose.yml up -d --build
docker compose --env-file .env -f deploy/docker/docker-compose.yml ps
```

TLS、Mac mini LaunchDaemon、升级、加密备份与恢复步骤见[部署手册](docs/guides/deployment.md)；首次配对截图见[操作手册（持续补全）](docs/operation-guide.zh-CN.md)；企微本地存档服务见 [sidecars/wecom-msgaudit/README.md](sidecars/wecom-msgaudit/README.md)。

---

## 当前成熟度

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 核心 API、SQLite WAL、凭证加密、备份恢复 CLI | 核心可用 | 自动化测试覆盖主流程 |
| IMAP、Gmail、M365、飞书 / 钉钉长连接采集 | 核心可用 | 已覆盖离线与本机集成测试，真实租户需按部署环境验收 |
| 附件解析、省钱分流与主备故障切换 | 核心可用 | 支持 PDF/HTML/CSV/文本提取与定期清理；本机 Ollama 永不外泄云端 |
| 三阶段判断、草稿与 36 例评测集 | 核心可用 | 支持离线回放；上方基准表为 2026 年 12 月 34 例实测结果 |
| Web 控制台、安全记录、M365 日历与投递记录 | 核心可用 | 界面当前为简体中文 |
| Docker Compose、Caddy TLS 与 macOS 常驻服务 | 核心可用 | 详见[部署手册](docs/guides/deployment.md) |
| 公开源监测、只读 MCP 与企业微信 Sidecar | Preview | 需按实际数据源与运行环境验收 |

---

## 开源协议、支持与贡献

- **协议**：核心代码采用 **[Apache-2.0](LICENSE)**，可自由自托管、审计与二开；品牌名称、标志及「小简」形象见 [NOTICE](NOTICE)。
- **企业支持**：私有化部署、预配置一体机、实施运维与模型评测支持，请访问[官网](https://briefdesk.huijianai.cn/)。
- **参与贡献**：欢迎提交使用反馈、只读连接器和脱敏边界评测样本，详见[贡献指南](CONTRIBUTING.md)与[行为准则](CODE_OF_CONDUCT.md)。
- **安全反馈**：安全漏洞请按[安全政策](SECURITY.md)私下报告。
