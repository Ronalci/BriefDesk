# BriefDesk 只读 MCP Server

在 BriefDesk 私有实例所在的主机上，由获准的 MCP 客户端启动 `stdio.mjs`。需要 Node.js 22 或更新版本，以及实例现有的 SQLite 数据库和原文库。入口使用逐行 UTF-8 JSON-RPC 2.0，标准输出用于协议消息。客户端关闭标准输入即可结束会话。[MCP stdio 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)

## 启动与鉴权

使用实例已有的设备配对流程获取会话令牌。由 MCP 客户端把令牌注入子进程环境变量 `BRIEFDESK_SESSION_TOKEN`。

```sh
BRIEFDESK_DATA_DIR=/srv/briefdesk/data \
BRIEFDESK_SESSION_TOKEN="$ASSISTANT_DEVICE_TOKEN" \
node /srv/briefdesk/src/mcp/stdio.mjs
```

`BRIEFDESK_DATA_DIR` 默认为 `./data`。可以用 `BRIEFDESK_DB_PATH` 和 `BRIEFDESK_VAULT_DIR` 分别指定数据库和原文库，默认取数据目录中的 `briefdesk.sqlite` 和 `vault`。入口沿用 store 的数据库打开流程，完成 schema 初始化后将该 SQLite 连接设为 `query_only`。

自行实现的客户端也可以在 `initialize.params._meta["briefdesk/sessionToken"]` 传入令牌。如果启动时已配置令牌，客户端传入的令牌必须与它一致。`initialize`、`tools/list` 和每次 `tools/call` 都校验设备会话，校验时跳过更新最后访问时间。缺少、无效或已撤销的令牌返回 JSON-RPC 错误 `-32001`。

在 `initialize` 发送 `protocolVersion`、`capabilities` 和 `clientInfo`，收到成功响应后发送 `notifications/initialized`，再使用 `tools/list` 和 `tools/call`。服务支持协议版本 `2025-11-25` 和 `2025-06-18`，并响应 `ping`。[MCP 生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)

## 来源范围

范围用原文的 **`sourceVersionId`** 表示。可以在以下位置传入 ID 数组，各层范围取交集。

| 作用范围 | 配置位置 |
| --- | --- |
| 进程 | `BRIEFDESK_MCP_ALLOWED_SOURCE_IDS`，值为 JSON 数组，例如 `["sv_mail_1","sv_chat_2"]` |
| 会话 | `initialize.params._meta["briefdesk/allowedSourceIds"]` |
| 单次查询 | `tools/call.params.arguments.allowedSourceIds` |

省略表示沿用当前范围，空数组表示当前范围内无可见原文。MCP 只读取实例 `default` 范围内、连接有效且尚未撤回的来源。若原记录的最新版本已撤回或超出此范围，其历史版本也会隐藏。

## 工具

| 工具 | 参数与返回值 |
| --- | --- |
| `briefdesk_list_brief` | 可传 `status`、`groupBy`、`q`。返回 `items`、分组 `groups` 和匹配事项的状态计数。`status` 支持 `all`、`pending`、`published`、`pending_verification`、`stale`、`completed`、`muted`。`groupBy` 支持 `person`、`project`、`company`、`event`。分组通过 `itemIds` 引用事项。搜索按可见文本匹配。 |
| `briefdesk_get_work_item_evidence` | 传 `workItemId`。返回 `item` 及其 `evidence`，包括可核对的引文、时间和可用的原文链接。原文缺失或引文无法核对时，`quote` 为 `null`。 |
| `briefdesk_get_person_timeline` | 传 `personId`。返回可见的客户身份 `person`，以及按发生时间倒序的 `timeline`。 |
| `briefdesk_get_sync_status` | 返回授权连接的 `connections` 和连接级 `gaps`。覆盖未完成的状态包括 `pending`、`partial` 和 `gap`。传入来源 ID 后，仅显示这些可见来源所属的连接。 |

有可见依据的事项可以打开。事项若曾使用当前不可见的依据或判断输入，仍可查看可见引用，标题和摘要等合成内容会隐藏，`detailsRestricted` 为 `true`。完全不可见的事项或客户使用与不存在时相同的工具错误响应。

成功结果在 `structuredContent` 中，同时提供 JSON 文本格式的 `content`。找不到可见事项或客户时，工具结果带 `isError: true`。[MCP 工具响应](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#calling-tools)

## 测试

```sh
node --test test/mcp-server.test.mjs
```
