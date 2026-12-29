# rica-intern 接入记录（2026-10-29）

## 10:43 最新核验

- Slack App 已安装并显示为 RIntern（App `A0CCRC2QHQT`、Bot user `U0CCM7FH1FH`、Bot `B0CCM7FGH6K`）；已加入 `#ri-ca`。本机外置凭据已保存专用 Bot token，`moe-slack doctor` 核对通过。凭据不在仓库内。
- App-level token 已按 Rica 授权连接到现有 FinTech 每日分诊 Agent 的 Multica Desktop 原生 Slack 集成。真实用户 @mention 触发了 RIntern 的账号绑定提示；完成个人 Slack↔Multica 绑定后，仍需回归验证只读回答。使用旧 Rbot OAuth 用户 token 代发的测试消息带 Rbot `bot_id`，不能算有效入站测试。
- RIntern 已在当天 Datadog 原帖 thread 发一条人工核对的进度快照，回读 Bot 身份、root ts 和漏斗一致：[消息](https://moegoworkspace.slack.com/archives/C0BDF7DUXQE/p1793241761637219?thread_ts=1793239545.146289&cid=C0BDF7DUXQE)。这只证明专用 Bot 主动发帖可行，不证明 10:30／18:00 定时任务已启用。
- 每日分诊 Agent 的「看板同步」章节与进度 Autopilot description 已改为 RIntern 身份及专用 wrapper，分别与本地源文件逐字回读一致。正式 wrapper 位于 `/Users/ricalei/project/fintech-bff-daily-duty/rica-intern-slack.py`，不依赖本仓库未提交文件；`doctor` 回读 RIntern Bot 身份与频道成员资格。进度 Autopilot 已恢复 `active`，保留 Asia/Shanghai 10:30／18:00 日程；当天 10:30 已错过，上午快照由 RIntern 手动发出，下一个定时验收点为 18:00。当前本仓库 Relay `/api/slack/progress` 仍未部署；原生 Multica 集成已接入，勿同时打开同一 App 的 Relay 入口造成重复应答。
- 第一次真实 @mention 触发绑定提示。点击一次性链接后浏览器显示无效／过期，但后续同 thread 的真实 @mention 已创建并完成 Multica `chat` Run；RIntern 在原 thread 回复。最终只读进度问答 Run `01a18590-5b58-7748-a50d-08504b81eda1` 无错误结束，回读 [Bot 回复](https://moegoworkspace.slack.com/archives/C0BDF7DUXQE/p1793242411820549?thread_ts=1793239545.146289&cid=C0BDF7DUXQE)确认正确作者、原 thread、FBD-15 漏斗和未改代码／状态。绑定生效以运行和回复为准，不以一次性链接的最后错误页判断。
- 线上进度 Prompt 增加“需关注／待确认／处理中／观察中”的证据门槛，空类写 0；建议修复不自动算处理中，部署证据不足不算观察中。下一步验收 18:00 定时运行及同日报幂等。

以下「已准备／接通顺序」是安装前方案的历史快照；其中安装、token 和入站路线已由上述实际结果取代。

## 已准备

- MoeGo Slack App `rica-intern`（`A0CCRC2QHQT`）已创建，但未安装、无 OAuth Bot token。Rica 已要求暂不提交 Workspace 安装申请。
- App Manifest 的 `user` 28 项、`bot` 15 项、`user_optional` 7 项 OAuth scope 与当时 Rbot App `A0ALYDYBLB0` 逐项一致；保留新 App 原有的 `app_mention` 单事件订阅，尚无 Request URL。Slack 创建向导默认启用了 Socket Mode，但没有 App Level Token，因此现在不能接收事件。正式 HTTP 接入时，先配置并验证 Request URL，再关闭 Socket Mode。
- Relay 本地新增独立 `/api/slack/progress`，使用单独 Signing Secret，只接受指定频道的 `app_mention`。新路由独立 Multica Agent/Project/thread scope，禁用取消和 Relay reaction；原 Rbot、Review 入口不变。尚未部署。
- [Agent Prompt](../RICA-INTERN-PROMPT.md) 限定只读调查、进度与补证；专用 Slack wrapper 从外部环境读取 `SLACK_RICA_INTERN_BOT_TOKEN`，不借用 Rbot 的 Bot token。
- 原 `FinTech BFF 看板进度同步` Autopilot `7de31d92-8530-4aa0-8bb2-a776708aa137` 仍为 paused；每日 09:00 分诊 Autopilot 保持原状态。现有每日分诊 Agent 的本地 `agent-runbook.md`、`board-sync-prompt.md` 仍写 Rbot 身份，**不得在改为 rica-intern 并回读核对前恢复进度 Autopilot**。

## 接通顺序

1. 按本仓库 AGENTS.md，先为 Agent/Prompt 变更创建 PR；人工 Codex 会话没有当前任务的 commit/push 授权，因此本地工作树保持未提交。
2. 在 FinTech Multica 工作区创建独立的进度 Project 和 `rica-intern` Agent，绑定本机 Codex Runtime，设置私有调用与 [Prompt](../RICA-INTERN-PROMPT.md)，回读 ID 和 instructions。只允许该 Agent 对相关分诊卡追加补证，不给修复执行权。
3. 待 Rica 决定时，再向 MoeGo Slack 管理员提交安装申请。批准并安装后取得 Bot User ID、Signing Secret、Bot token；三个值仅存相应 Secret/本机外置凭据，不写入仓库或 Issue。邀请 Bot 进入 `C0BDF7DUXQE`。
4. 在 Relay 生产环境补齐 `.env.example` 的六个进度路由字段，部署并验证 `/api/slack/progress` 的 Slack URL challenge，再将该 URL 填入新 App Event Subscriptions，关闭 Socket Mode。先测签名拒绝、跨频道拒绝、同 thread 复用及 Rbot 路由互不干扰。
5. 在本机外置凭据配置专用 `SLACK_RICA_INTERN_BOT_TOKEN`，用 wrapper 的 `moe-slack doctor` 核对 team、Bot User ID、频道访问。把每日分诊 Agent 的看板同步身份和去重规则改为 rica-intern，先在测试 thread dry-run/回读，再恢复原 10:30／18:00 Autopilot。不能把旧 Rbot 测试回复算作新 Bot 已发送。

## 验证

- 本地定向路由测试：`tests/bug-routing.test.ts` 36/36 通过。
- 全部 TypeScript 测试：16 文件、306/306 通过；Python 单测 225/225 通过；`pnpm lint` 通过。
- 尚未验证：Slack 安装、真实 Bot 身份、URL challenge、线上 Relay、Multica Agent 运行、定时同步与 @mention 实际回复。
