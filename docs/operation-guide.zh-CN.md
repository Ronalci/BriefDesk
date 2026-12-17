# BriefDesk 开源版操作手册

适用于第一次使用 BriefDesk 自托管工作区的读者。先配对浏览器，再接入信息源。部署时需要同时启动 API 和 Worker，后者负责持续同步和处理简报任务。 [部署手册](../deploy/README.md)

## 1. 配对并打开工作区

### 1.1 生成一次性配对码

在运行 BriefDesk 的机器上，进入项目目录并执行以下命令。若实例使用独立配置，命令也要读取该实例的配置或数据目录。

```bash
npm run cli -- pair --device "我的浏览器"
```

保留终端输出的配对码，下一步会用到。

### 1.2 输入配对码

打开你的 BriefDesk 实例。本机默认地址是 `http://127.0.0.1:3456`。在「配对码接入」页粘贴一次性配对码，填写设备名称，然后点击「换取设备会话并接入」。

![BriefDesk 配对页面，显示配对码、设备名称和接入按钮](images/operation-guide/briefdesk-01-pairing.png)

### 1.3 确认进入工作区

配对成功时，页面提示「设备会话配对成功」。如果还没有连接过信息源，简报页会显示「先连接你的信息源」。

![设备会话配对成功，BriefDesk 展示空白工作区的信息源引导](images/operation-guide/briefdesk-02-empty-workspace.png)

## 2. 接入飞书群聊

飞书群消息通过组织的企业自建应用接入。启用其中的机器人后，就可以让 BriefDesk 同步获准的群消息。下文称它为「BriefDesk 飞书机器人」。当前开源版网页可以查看已登记的飞书连接，登记连接需调用连接 API。 [BriefDesk 连接 API](../openapi.yaml#L268)

### 2.1 打开企业自建应用列表

用要接入的飞书账号登录开发者后台，核对当前组织。在「企业自建应用」页签点击蓝色的「创建企业自建应用」。 [飞书开发者后台](https://open.feishu.cn/app)

![飞书开发者后台的企业自建应用页签和创建按钮](images/operation-guide/feishu-02-create-entry.jpg)

### 2.2 创建测试应用

填写应用名称和用途说明，选择图标，然后点击「创建」。对使用者展示的应用名称可以填「BriefDesk 群消息助手」。本次实测截图沿用创建时的名称「BriefDesk 开源版验收」。

![填写应用名称、描述、图标并点击创建](images/operation-guide/feishu-03-create-form.jpg)

创建成功后，飞书进入该应用的「添加应用能力」页面。左侧可以进入权限管理，页面的「机器人」卡片也显示了添加入口。

![应用创建成功后的开发者后台，显示机器人卡片和权限管理菜单](images/operation-guide/feishu-04-app-capabilities.jpg)

### 2.3 开通消息读取、群名称和文档信息权限（建议全部开启）

在「权限管理」点击「开通权限」，选择「应用身份权限」。先开通两项群消息读取权限。`im:message.group_msg` 在飞书标为敏感权限，机器人必须在目标群内才可调用接口读取该群。 [飞书群历史消息接口](https://open.feishu.cn/document/server-docs/im-v1/message/list)

1. `im:message.group_msg`，对应「获取群组中所有消息（敏感权限）」。

   ![群消息权限被单独选中](images/operation-guide/feishu-05-group-read-scope.jpg)

2. `im:message:readonly`，对应「获取单聊、群组消息」。

   ![基础消息只读权限被选中](images/operation-guide/feishu-06-message-read-scope.jpg)

点「确认开通权限」，回到权限列表，核对这两项均显示「已开通」。

![权限列表显示两项读取权限均已开通](images/operation-guide/feishu-07-granted-scopes.jpg)

还想在判断依据页看到真实群聊名称，请继续搜索并勾选 `im:chat:readonly`（对应「获取群组信息」）。开启后，右侧原文卡片和关键引用行会显示群名；未开启时，消息仍可同步，页面会先用发送者姓名或「飞书群聊」显示。

3. `im:chat:readonly`，对应「获取群组信息」。用于读取群聊名称。

还想在 BriefDesk 里看到群聊中飞书文档的文件名和「打开原文」入口，请继续搜索并勾选下面两项。默认建议和消息读取权限一起开启，体验会更完整。这两项只读取文档的标题、类型等元数据，不读取文档正文。

4. `wiki:node:read`，对应「查看知识空间节点信息」。用于读取飞书知识库链接对应的文档名称。 [飞书知识库节点查询接口](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node)

5. `drive:drive.metadata:readonly`，对应「查看云空间中文件元数据」。用于读取其他飞书云文档链接的文档名称，也可作为知识库标题的备用查询方式。

核对各项权限均显示「已开通」。如果只为应用补开了群信息或文档权限，要按 2.5 创建并发布新版本，权限才会生效。应用还必须对该知识库或云文档有访问权，例如文档已向应用或其所在的用户范围开放；无权访问时，BriefDesk 会保留链接并显示通用类型，不会猜测或编造文档名称。

判断依据页按会话类型展示来源。私聊只显示联系人姓名；群聊显示「群名称、发言人、消息内容」，消息带有附件时，在原文卡片中另行列出附件文件名或类型。未开通 `im:chat:readonly` 时，群聊先以「飞书群聊」作为标题，仍保留发言人和消息内容。附件展示使用已同步到本机的名称和类型，当前不会自动下载或解析附件正文。

![判断依据页展示私聊联系人、群聊名称、发言人和附件](images/operation-guide/evidence-01-conversation-context.png)

![权限列表显示两项消息读取和两项文档元数据权限均已开通](images/operation-guide/feishu-07b-document-metadata-scopes.png)

### 2.4 启用机器人能力

进入「添加应用能力」，在「机器人」卡片点击「添加」。添加后，左侧出现「机器人」菜单，页面展示机器人配置。

![启用机器人能力后的配置页](images/operation-guide/feishu-08-bot-enabled.jpg)

### 2.5 发布应用版本

点击「创建版本」，填写版本号和更新说明，在「可用范围」检查可以使用机器人的人员。内部验收时可先设为应用所有者。接下来只选择获准接入的群。

![填写版本号和更新说明，检查机器人状态和可用范围](images/operation-guide/feishu-09-version-draft.jpg)

检查可用范围后点击「保存」。如果询问是否提交发布，点「确认发布」。回到版本详情查看状态。只有看到「已发布」，本次配置才已上线。

![发布确认提示](images/operation-guide/feishu-10-release-confirm.jpg)

![版本详情显示 0.1.0 已发布](images/operation-guide/feishu-11-release-published.jpg)

### 2.6 找到应用凭证

在「凭证与基础信息」进入「应用凭证」，找到 `App ID` 和 `App Secret`。注册连接时使用这两项。截图时让 `App Secret` 保持遮蔽，凭证仅交给运行 BriefDesk 的实例。

![应用凭证中的 App Secret 位置，密钥仍处于遮蔽状态](images/operation-guide/feishu-12-secret-location.jpg)

### 2.7 在群设置中找到机器人

打开获准接入的群，在聊天窗口右上角点「更多」，再选择「设置 → 群机器人」。在飞书客户端点击「添加机器人」，按步骤 2.2 中创建的应用名称搜索。找到应用后打开详情，检查读取权限，点击「添加」。以群内出现机器人加入提示为准。机器人必须在群内，BriefDesk 才能读到消息。

![飞书群设置中的群机器人入口](images/operation-guide/feishu-13-group-settings.jpg)

![飞书客户端的添加机器人对话框显示 BriefDesk 应用](images/operation-guide/feishu-14-desktop-add-picker.jpg)

本次实测中，网页端的全员群可以查看机器人，添加入口出现在飞书客户端。

### 2.8 获取群 ID

在飞书客户端打开获准接入的群，先检查「更多 → 设置」底部是否有「会话 ID」。如果找不到，可在飞书官方 API 调试台搜索「获取群信息」。在「路径参数」的 `chat_id` 右侧点击「获取」，按群名搜索，选中后确认，再复制输入框里以 `oc_` 开头的值。 [飞书群 ID 说明](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-id-description)

![官方调试台中的 chat_id 字段和获取入口，实际群 ID 已遮蔽](images/operation-guide/feishu-15-group-id.jpg)

### 2.9 在 BriefDesk 登记飞书来源

使用 `POST /api/v1/connections`。下面是请求正文示例。用真实的飞书应用名称、所在组织名称、应用凭证和获准读取的群 ID 替换示例值。BriefDesk 会把来源显示为「应用名称 · 组织名称」，接入多个账号或组织时更容易区分。企业自建应用使用应用身份接入，这里的 `displayName` 是应用在飞书中的名称，不是机器人联系人姓名。`chatIds` 可以填多个群 ID，前提是机器人已经加入这些群。`sinceMs` 是同步起始时间的毫秒时间戳，例如在终端执行 `node -p 'Date.parse("2026-12-14T00:00:00+08:00")'` 计算。 [BriefDesk 连接 API](../openapi.yaml#L268)

```json
{
  "id": "conn_feishu_account_1",
  "channel": "feishu",
  "displayName": "BriefDesk 群消息助手",
  "organizationName": "示例集团",
  "status": "active",
  "scope": {
    "chatIds": ["这里替换为获准读取的群 ID"],
    "sinceMs": 1797177600000
  },
  "credential": {
    "kind": "feishu",
    "appId": "这里替换为 App ID",
    "appSecret": "这里替换为 App Secret"
  }
}
```

在 BriefDesk 项目目录，把填好的正文保存为本机的 `data/feishu-connection.json`，然后执行以下命令。命令默认连接本机 `3456` 端口，从 `.env` 读取管理员密钥，输出登记结果。BriefDesk 会加密保存应用凭证。

```bash
chmod 600 data/feishu-connection.json
node --env-file-if-exists=.env --input-type=module <<'NODE'
import { readFile } from 'node:fs/promises';
const { BRIEFDESK_ADMIN_KEY: key, BRIEFDESK_PORT: port = '3456' } = process.env;
if (!key) throw new Error('请先在 .env 中配置实例的管理员密钥');
const response = await fetch(`http://127.0.0.1:${port}/api/v1/connections`, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: await readFile('data/feishu-connection.json', 'utf8'),
});
console.log(`登记来源 HTTP ${response.status}`);
if (!response.ok) process.exitCode = 1;
NODE
```

### 2.10 核对入库与简报

Worker 会同步活动状态的连接。打开 BriefDesk 左下角的实例菜单，进入「来源与同步」，查看飞书来源的入库条数和覆盖情况。本次验收只读取并入库了一条消息，所以页面显示「部分覆盖」。自动同步保持暂停。

![飞书来源显示一个同步范围、入库一条及暂停状态](images/operation-guide/briefdesk-16-feishu-source.jpg)

进入「我的简报」，打开同步后生成的事项，点击「判断依据」。核对引用能在原文中逐字找到。验收中，本机模拟模型生成了一条待处理事项，页面显示一条引文和一份原文，回复草稿也成功生成。

![简报的判断依据页显示一份原文和一条引文](images/operation-guide/briefdesk-17-verified-source.jpg)
