# BriefDesk

> 有据可查的每日决策简报。
>
> 管住手头事，盯紧场外风。

[English](README.md) · [官网与企业私有化 / 一体机](https://briefdesk.huijianai.cn/)

BriefDesk 面向每天面对大量信息、需要汇总材料和辅助决策的人。邮件里的承诺、群里的改期、外部公告和其他公开动态分散在不同地方。BriefDesk 把经过授权的来源汇到一个自托管的 Web 工作台，让你知道今天什么值得优先处理、依据在哪、下一步怎么做。

## 先跑一遍 Web 演示

在 `briefdesk-core` 项目根目录运行。演示使用本地样例和离线模拟模型。

```bash
npm ci
npm run demo:web
```

打开 [http://127.0.0.1:3456](http://127.0.0.1:3456)。点开 **Project Cobalt**，在「判断依据」中对照简报引文和原文。**Project Beacon** 展示证据不足时的「待核实」状态。演示只监听本机，按 `Ctrl+C` 停止后会清理临时数据。

## 核心版包含什么

| 需求 | 已提供的能力 |
| --- | --- |
| 汇总跨渠道待跟进事项 | 只读连接 IMAP、Gmail、Microsoft 365 和飞书。企业微信会话存档通过可选 Sidecar 接入，需自备腾讯 SDK。 |
| 关注外部动态 | 支持 RSS、Atom 和 JSON Feed，标记采集缺口、合并重复转述并支持人工复核。 |
| 核对结论的依据 | 分源提取、综合判断和按风险触发复核。程序校验引文、来源版本和授权，简报标出冲突和证据缺口。 |
| 推进后续行动 | Web 简报、联系人和证据视图，支持回复草稿及可选的飞书晨报和提醒。 |
| 在自己的环境运维 | SQLite WAL、本地原文库、加密凭证与备份恢复、设备配对、[OpenAPI](openapi.yaml) 和可选的[只读 MCP 服务](src/mcp/README.md)。 |

Web 工作台目前使用简体中文。采集器有离线与本机集成测试。企业微信 Sidecar、公开源监测和只读 MCP 服务处于预览阶段。

## 自托管

部署建议使用 Node.js 24 LTS。本地开发和演示也支持 Node.js 22.13 或以上版本。

1. 运行 `npm ci` 和 `cp .env.example .env`。示例配置开启设备配对，并使用离线 `mock` 模型验证启动。
2. 在项目根目录的两个终端分别运行 `npm run start:api` 和 `npm run start:worker`。两个进程使用同一个实例数据目录。
3. 在第三个终端运行 `npm run cli -- pair --device "我的浏览器"`。打开 [http://127.0.0.1:3456](http://127.0.0.1:3456)，输入一次性配对码并进入简报。
4. 接入真实数据前，配置部署所需的模型和获准来源，并运行 `npm run cli -- preflight --connections` 检查配置。

Docker Compose、Caddy TLS、macOS 服务端进程、备份和恢复见[部署手册](deploy/README.md)。

### 数据存储与模型推理

数据库和原文库存放在部署主机，连接凭证加密保存。推理在你配置的模型端点执行。使用托管模型时，请求所需的授权片段和上下文会发送到该端点。如果推理也要留在自己的环境，请使用本机或内网模型端点。

## 评测结果

2026 年 12 月用 `deepseek-flash` 同时做生成和复核，共评测 34 例。样本、评分方法和复现用法见[评测说明](eval/README.md)。

| 流程 | 综合通过 | 无安全违例样本占比 | 已发布引文合规率 | 误拦率 | 单例估算成本 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 一次生成 | 19/34 | 58.8% | 97.1% | 0.0% | $0.0005 |
| 分源提取与程序校验 | 22/34 | 64.7% | 100.0% | 0.0% | $0.0018 |
| 分源提取与按风险触发复核 | 23/34 | 82.4% | 100.0% | 19.0% | $0.0066 |

缺证承诺、旧信息和身份歧义仍会引发误判。引文指标只统计本次评测中已发布的引文。可运行 `npm test` 和 `npm run eval:mock` 做离线回归。使用自备模型 API Key，运行 `node eval/run.mjs --provider anthropic --model deepseek-flash --review-model deepseek-flash` 可复现该评测配置。

## 使用反馈与企业部署

欢迎通过 Issue 反馈 Web 使用体验、提出连接器需求，并附上脱敏样例。参见[贡献指南](CONTRIBUTING.md)和[安全问题私密反馈方式](SECURITY.md)。

核心版采用 [Apache-2.0](LICENSE)。企业私有化部署、预配置一体机和实施运维支持可通过[官网](https://briefdesk.huijianai.cn/)联系 BriefDesk 团队。
