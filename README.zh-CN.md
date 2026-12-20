<p align="center">
  <img src="src/server/ui/assets/paperclip-b-avatar.svg" alt="BriefDesk" width="60" height="60" />
</p>

<h1 align="center">BriefDesk</h1>

<p align="center">
  <strong>装在自己机器上的每日决策简报 Agent —— 每条建议都能点回原始邮件和聊天记录核对。</strong>
</p>

<p align="center">
  有据可查的每日决策简报。 / <em>Verified briefs for high-stakes decisions.</em><br />
  管住手头事，盯紧场外风。 / <em>One desk for what you owe and what moves the market.</em>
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

## 为什么要做 BriefDesk？

每天面对大量邮件、群聊和外部动态，真正困难的通常不是再生成一份摘要，而是回答三个问题：

1. **今天该先处理什么？** 同一件事可能散在邮件、群聊和日历里。客户发过需求，后来又在群里追问，漏掉任何一条都可能影响判断。
2. **这个结论凭什么成立？** 模型可能把系统建议时间写成客户期限，把媒体转述当成新的独立消息，也可能在没看到已发送邮件时断言你一直没有回复。
3. **敏感信息由谁保管？** 能读取工作邮箱和项目群的工具，应当运行在你能控制的电脑、Mac mini 或公司服务器上，并且能够随时撤销某个来源的授权。

BriefDesk 面向需要汇总信息、跟进事项并辅助决策的人。它只读同步你批准的来源，把「该跟进谁、为什么是现在、下一步做什么」整理成简报。每条结论保留逐字引文、来源版本和覆盖缺口，你可以点回原文核对，再自己决定如何行动。

<p align="center">
  <img src="docs/assets/readme/briefdesk-overview.zh-CN.png" alt="获批的邮件、群聊、日历和公开信源进入 BriefDesk，生成带原文引文和来源缺口的决策简报，再由人核对和行动。" width="960" />
</p>

本仓库包含核心服务与 Web 控制台。官网、其他客户端和内部设计标准独立维护。

## 两种启动方式

| 命令 | 用途 | 数据与进程 |
| --- | --- | --- |
| `npm run start:all` | 一键启动自己的真实工作区（最推荐） | 同时启动 API + Web 控制台与后台同步 Worker，数据持续保存在 `./data`，支持直接在界面配置 DeepSeek / OpenAI / Ollama 模型、接入邮箱/飞书/企微/Webhook、测试连通性与设置定时简报；同时内置**一键「查看样例」隔离沙箱（`/?mode=demo`）**，绝不污染真实数据库。 |
| `npm start` | 仅启动 API + Web 进程 | 等同 `npm run start:api`（适用于 API 与 Worker 分离部署的场景）。如需自动同步与后台推理，另开终端运行 `npm run start:worker`。 |
| `npm run demo:web` | 独立演示模式 | 直接进入样例模式并自动写入 4 组虚构案例，使用离线 Mock 模型，默认仅监听 `127.0.0.1` 且无需登录；使用临时目录，按 `Ctrl+C` 停止后自动清理。 |

上述命令默认都使用 **3456** 端口。启动真实工作区后，随时可点击左上角模式标签、引导卡片「查看样例」或设置菜单，在**真实工作区**与**样例模式**之间一键无缝切换，无需另起服务。

## 60 秒体验 Web 演示

需要 Node.js 22.13 或更高版本，不需要模型 API Key、真实邮箱密码或 Docker。

```bash
git clone https://github.com/Ronalci/BriefDesk.git
cd BriefDesk
npm ci
npm run demo:web
```

打开 **<http://127.0.0.1:3456>**，页面顶部会明确显示「样例模式」。

<p align="center">
  <img src="docs/assets/readme/web-demo.png" alt="BriefDesk Web 演示界面，顶部明确标注样例模式，下方展示四个虚构工作事项。" width="960" />
  <br />
  <sub>Web 演示中的人物、公司和事项均为虚构样例。</sub>
</p>

- **Project Cobalt**：对照跨邮件与群聊的跟进结论和逐字引文。
- **Project Atlas**：区分客户的「本周」要求与系统建议处理时间。
- **Project Beacon**：查看证据不足时如何降级为「待核实」。
- **NEVERDIA**：查看官方公告与多家媒体转述的去重结果。

还可以体验跨渠道身份确认、今日会议、离线回复草稿，以及一次模拟定时简报的生成、来源缺口和飞书投递记录。演示中的人物、事项和投递结果均为样例，不代表已经发生真实同步或外部投递。

## 它具体帮你做什么？

- **统一接入邮箱与即时通讯。** 支持腾讯企业邮 / QQ / 阿里 / 网易等国内常见邮箱授权码快捷预设、通用 IMAP、Gmail、Microsoft 365、飞书项目群（支持一键拉取可同步群列表）、企业微信会话存档，以及通用的 **Agent / Webhook 推送来源**。接入前支持连通性测试，接入后可按单渠道设置定时同步、编辑、暂停、撤权或删除。
- **界面零配置上手与安全治理。** 支持在 Web 界面直接加密配置 DeepSeek / OpenAI / Anthropic / 本机 Ollama 模型（无需编辑 `.env` 或重启服务）、配置每日定时简报时间、查看防注入与操作**安全审计日志**，以及一键生成只读、按来源最小授权的 **MCP 配置**。
- **关联今天的日程。** Microsoft 365 日历通过 `Calendars.ReadBasic` 只读接入。主题和参与者能唯一匹配时，会议会关联到已有待办和邮件证据。
- **汇总群聊与外部动态。** 支持飞书群消息，以及 RSS、Atom 和 JSON Feed 监测。可选的企业微信会话存档 Sidecar 需要自行提供腾讯官方 SDK。
- **谨慎归并跨渠道身份。** 组织通讯录邮箱或同平台 ID 等明确证据可以自动归并，其他情况展示证据和得分，等待人工确认。
- **保留依据与未知项。** 简报展示原文引文、信息冲突和来源缺口。撤销来源或设备授权后，相关简报、草稿、通知和 MCP 查询会隐藏受限内容。
- **把行动留在你手里。** AI 可以基于授权原文起草回复，不会自动代发。飞书晨报和提醒支持工作日、时区与免打扰配置。
- **在自己的环境运维。** API 与 Worker 分离，使用 SQLite WAL、本地原文库、加密凭证、设备配对、备份恢复和运维 CLI，同时提供 [OpenAPI](docs/architecture/openapi.yaml) 与[只读 MCP 服务](docs/guides/mcp.zh-CN.md)。

数据库和原文库保存在部署主机。模型推理使用你配置的端点；选择托管模型时，请求所需的授权片段和上下文会发送到该端点。需要让推理也留在本地或内网时，可配置 Ollama 或内部兼容端点。

## 怎么让 AI 少胡说？

BriefDesk 参考 [Agent Management Science (AMS)](https://agent-sciences.org/blog/ams/) 的思路，把「读所有消息并直接写日报」拆成可以独立检查和回放的流水线。分源提取减少观点相互带偏，程序校验划定客观边界，高风险结论再由独立复核检查。

<p align="center">
  <img src="docs/assets/readme/ams-inspired-pipeline.zh-CN.png" alt="AMS 启发的 BriefDesk 判断流水线。各来源独立提取后归并汇总，由程序校验引文、版本和授权。低风险卡片直接发布，高风险卡片进入隔离复核，最多定向修正一次，证据不足时标为待核实。" width="960" />
</p>

- **邮件和群聊分开读。** 提取阶段保持来源隔离，避免一条追问改变另一来源的原始条件。
- **程序先核对硬事实。** 引文必须出现在原文中，过期版本、已撤回消息和失效授权不能作为有效依据。
- **高风险事项单独复核。** 复核只看候选结论和授权原文，最多定向修正一次。证据仍然不足时保留「待核实」。

## 评测结果

2026 年 12 月使用 deepseek v4.1 flash 同时做生成和复核，共评测 34 例（当前离线回归集已扩充至 **36 例**，含 2 例间接提示词注入防线红队用例，并支持在详情页一键导出脱敏评测样本）。样本、指标定义和复现方法见[评测说明](docs/development/evaluation.md)。

| 流程 | 综合通过 | 无安全违例样本占比 | 已发布引文合规率 | 误拦率 | 单例估算成本 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 一次生成 | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| 分源提取与程序校验 | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| 分源提取与按风险触发复核 | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

缺证承诺、旧信息和身份歧义仍会引发误判。引文指标只统计本次评测中已发布的引文。流程拆分和复核不能替代人对关键决策的核对。

```bash
# 离线回归，无需 API Key
npm test
npm run eval:mock

# 使用自备 Key 复现上述模型配置
DEEPSEEK_API_KEY=你的Key \
node eval/run.mjs --provider anthropic \
  --model deepseek-flash --review-model deepseek-flash
```

## 当前成熟度

| 模块 | 状态 | 验证边界 |
| --- | --- | --- |
| 核心 API、SQLite WAL、凭证加密、备份恢复与运维 CLI | 核心可用 | Node.js 自动化测试覆盖主要流程 |
| IMAP、Gmail、Microsoft 365 与飞书只读采集 | 核心可用 | 已覆盖离线和本机集成测试，真实租户仍需按部署环境验收 |
| 三阶段判断、回复草稿与 34 例评测 | 核心可用 | 支持离线回放和真实模型复现 |
| Web 控制台、统一邮箱状态、M365 日历与简报投递记录 | 核心可用 | 当前界面为简体中文 |
| Linux Docker Compose、Caddy TLS 与 macOS 常驻服务 | 核心可用 | 部署配置与运维检查见[部署手册](docs/guides/deployment.md) |
| 公开源监测、只读 MCP 与企业微信 Sidecar | Preview | 公开源和 Sidecar 需要按实际数据源与运行环境验收 |

## 正式启动自己的实例

部署建议使用 **Node.js 24 LTS**。本地开发支持 Node.js 22.13 或更高版本。

### 1. 一键启动自己的实例（API + 后台同步 Worker）

```bash
npm ci
npm run start:all
```

打开 **<http://127.0.0.1:3456>**，数据持续保存在 `./data`。无需先手改 `.env`：可以直接在界面「系统设置 → 模型与推理」填入 DeepSeek / OpenAI / 本机 Ollama，在「来源与同步」中接入邮箱、飞书、企业微信或 Webhook（支持保存前测试连接），并在「简报与提醒」中设置每日定时简报时间。

如果部署到公网或团队内网，建议复制 `.env.example` 为 `.env` 并开启 `BRIEFDESK_REQUIRE_AUTH=true`，也可按需拆分进程分别运行 `npm run start:api` 与 `npm run start:worker`。

### 2. 配对浏览器并检查配置

```bash
npm run cli -- pair --device "我的浏览器"
npm run cli -- preflight --connections
```

在 Web 中输入一次性配对码。随后打开「头像菜单 → 来源与同步 → 邮箱」，添加 Microsoft 365、Gmail 或 IMAP 账号。Microsoft 365 日历可在同一连接的 `scope.calendar` 中启用，具体字段见[连接配置 API](docs/architecture/openapi.yaml)。

首次配对和空白工作区的截图见[操作手册（进行中）](docs/operation-guide.zh-CN.md)。该手册仍在补全，飞书真实租户接入和首次同步尚待实测。

### 3. Docker Compose 与常驻部署

```bash
cp .env.example .env
# 编辑 .env 后构建并启动 API + Worker
docker compose --env-file .env -f deploy/docker/docker-compose.yml up -d --build
docker compose --env-file .env -f deploy/docker/docker-compose.yml ps
```

TLS、固定基础镜像、Mac mini LaunchDaemon、升级、加密备份与恢复步骤见[部署手册](docs/guides/deployment.md)。企业微信 Sidecar 的独立配置见[接入说明](sidecars/wecom-msgaudit/README.md)。

## 开源协议与企业支持

BriefDesk 核心代码采用 **[Apache-2.0](LICENSE)** 协议。个人和公司可以自托管、审计代码和二次开发。

BriefDesk 名称、标志及「小简」形象属于项目品牌资产。你可以修改软件，但不得将修改版标为官方版本，或暗示获得 BriefDesk 团队背书。详见 [NOTICE](NOTICE)。

企业私有化部署、预配置一体机、实施运维和模型评测支持，可通过[官网](https://briefdesk.huijianai.cn/)联系 BriefDesk 团队。

## 参与贡献与安全反馈

- 欢迎提交 Web 使用反馈、只读连接器和脱敏边界评测样本。开发约定见[贡献指南](CONTRIBUTING.md)。
- 安全问题请按[安全反馈说明](SECURITY.md)私下报告。
- [行为准则](CODE_OF_CONDUCT.md) · [NOTICE](NOTICE)
