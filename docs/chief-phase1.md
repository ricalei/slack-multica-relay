# Rbot 个人幕僚 Phase 1 上线清单

范围为现有 Vercel HTTP Relay。默认关闭。所有配置均为待执行步骤，代码提交不会修改线上 App、Agent 或部署。

## Slack App

只改接收主入口的 Rbot App，保留频道订阅、白名单和现有权限。已有项跳过。

1. OAuth & Permissions → Bot Token Scopes 核对 `chat:write`、`im:write`、`im:history`、`users:read`。分别用于[发卡与更新](https://docs.slack.dev/reference/methods/chat.update/)、[打开 Owner DM](https://docs.slack.dev/reference/methods/conversations.open/)、[接收私聊](https://docs.slack.dev/reference/events/message.im/)和[核对工作区成员及访客身份](https://docs.slack.dev/reference/methods/users.info/)。User Token Scopes 核对 Owner 的 `reactions:read`，用于[接收眼睛事件](https://docs.slack.dev/reference/events/reaction_added/)和[仅读取被选消息](https://docs.slack.dev/reference/methods/reactions.get/)。有新增 scope 时由 Owner 重新授权安装并核对 token 身份。
2. Event Subscriptions 保持 `https://slack-multica-relay-fawn.vercel.app/api/slack/events`。Subscribe to bot events 添加 `message.im`，Subscribe to events on behalf of users 添加 `reaction_added`。保留既有频道消息、app_mention 和发版订阅。无需为个人账本增加用户私聊或多人私聊消息订阅。眼睛覆盖范围受 Owner 安装身份和可见性限制。
3. App Home → Messages Tab 开启并允许用户发送消息。Interactivity & Shortcuts 开启，Request URL 为 `https://slack-multica-relay-fawn.vercel.app/api/slack/interactivity`。保存。RIntern 的 App、URL、token 和签名保持不变。无需 Socket Mode。

## Vercel

仅增加以下六项，原有 QStash、KV、团队白名单、Router、Rbot Bot ID 和两个 Slack token 全部复用。

| 名称 | 值 |
| --- | --- |
| CHIEF_LEDGER_ENABLED | 先设 false，隔离环境验收后再设 true 并重新发布 |
| MULTICA_CHIEF_WORKSPACE_ID | 私有主脑工作区完整 ID，现有 API 身份须可访问 |
| MULTICA_CHIEF_PROJECT_ID | 仅限 Owner 和主脑的独立项目完整 ID，核验工作区实际可见范围 |
| MULTICA_CHIEF_AGENT_ID | 独立只读 Agent 完整 ID |
| CHIEF_CALLBACK_TOKEN | 主脑专用随机 Secret，建议 32 随机字节编码为 hex |
| CHIEF_REVIEW_CALLBACK_TOKEN | Router 专用独立随机 Secret，不得与其他 token 复用 |

## Multica 上线前置

先确认项目和运行日志确实对其他人不可见。若工作区不支持隔离，使用私有工作区，未满足前保持开关关闭。Agent 必须由 Runtime 限制写能力，禁止主脑访问 Slack 写凭据、共享凭据文件、可写 MCP、其他 Agent 的环境或任意提权工具。仅允许个人上下文只读入口、团队只读资料和固定 Relay 回执通道。仅靠 Prompt 不能隔离主机上的权限。按仓库流程先审查 PR，再经授权使用 Multica CLI 写入与回读。

- 两个 Runtime 均需可读本版本 `scripts/chief-result.py`，配置 `CHIEF_RESULT_URL=https://slack-multica-relay-fawn.vercel.app/api/multica/chief`，测试环境换成对应隔离域名。仅主脑配置 CHIEF_CALLBACK_TOKEN 和 [主脑 Prompt](../CHIEF-AGENT-PROMPT.md)，仅 Router 配置 CHIEF_REVIEW_CALLBACK_TOKEN。
- 在原 [Router Prompt](../AGENT-PROMPT.md) 保留现行指令，追加以下交付要求。只在启用个人账本时配置这段及对应环境变量。

> 每次 Review / 复审 / 发版按原流程核验并交付后，从本次 eventPayload 读取 channelId 与 messageTs，从受信任 Runtime 取当前完整 Issue ID。用 JSON 标准输入调用 `python3 -B /Users/ricalei/project/slack-multica-relay-next/scripts/chief-result.py review`。全部目标当前 head 已回读批准才传 approved，其余含受阻、部分批准、无法核验均传 blocked。核实为普通非 PR 请求时保持原 thread 静默，传 not_review 交给主脑。系统噪声、权限不符不得转为 not_review。不得复用历史轮次。失败仅重试相同回执，409 核对来源并停止，不重做外部操作。回执格式如下。

```json
{"issueId":"<当前 Issue 完整 ID>","channelId":"<本轮频道>","messageTs":"<本轮原始消息 ts>","outcome":"approved","summary":"本轮结果和证据摘要"}
```

## 隔离验收与回滚

1. 在隔离部署使用独立 Slack 测试应用、私有 Multica 项目、KV 与 QStash，核对 RELAY_CONSUMER_URL、回调 URL 与签名。先关闭个人账本，复验仅 Owner 可调用和取消 Bug，进度与 PR 转发保持原行为。禁止向不可信 Preview 注入生产密钥。
2. 启用后测试 Owner DM、卡片 thread 追问和本人点眼睛入账。其他私聊仅允许 Owner 亲自点眼睛选中的单条消息入账。非 Owner 单独 `@Rbot`、多人私聊 `@Rbot` 或私聊 Rbot 均静默忽略，即使在 Bug 白名单内也不回复、不加表情。同事本人在允许的频道提及 Owner 或前端组时，即使同时 `@Rbot`，也只走原 Review / Chief 链路。验证普通预研和 Router 的 `not_review` 回执都只生成一张 Owner 私聊卡。未验证成员、访客和未受信 Bot 只落手动卡。黑名单优先。
3. 每条测 QStash 接收、消费、`chief:ledger:*`、Multica Issue、实际 run、回调和 DM 主楼时间戳。复测四按钮、错误用户、伪签名、乱序、网络超时重放、测试凭据阻断和未结查询。确认 draft 仅在本人卡片 thread，原频道零非 PR 写入。补充和交办每一轮创建独立 todo，用事项 ID 和 revision 关联原卡。仅创建 Issue 不代表 run 已启动。
4. 在获准的隔离 PR / 发版场景验 Router 原有去重、审批与阻塞回写。测试环境不得使用真实业务批准。测试通过再申请上线授权。保持开关关闭直到审批完成。
5. 本版设 `CHIEF_LEDGER_ENABLED=false` 重新部署并撤回 Router 回调附加配置后，个人账本暂停派活。只有通过 Bot 授权和 Bug 准入的 Owner DM 可走 Bug，非 Owner 仍被静默忽略。带 Chief 标记的旧队列任务将被忽略。启用 Bug 路由时，私聊旧包也不能转入 Review。切回前一 Vercel 部署前须核对旧版是否会重新开放非 Owner 权限。不要清 Redis。检查 DLQ、尚未回执的运行及已存在的卡片，核实外部写入后再补偿。账本与幂等记录按最近写入保留 90 天。响应不明时按 marker 回查，无法找到时人工核实，禁止盲重发。

设计参考 [Consigliere 的四档职责](https://github.com/Y-qwq/consigliere/blob/main/runtime/SPEC.md)、[账本及 DM 交互](https://github.com/Y-qwq/consigliere/blob/main/runtime/slack/ingress/LEDGER.md) 和[密钥模式](https://github.com/Y-qwq/consigliere/blob/main/runtime/tools/secret_scan.py)。
