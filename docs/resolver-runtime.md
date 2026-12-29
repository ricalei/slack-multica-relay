# Resolver 本机启动配置

## 目标与边界

修复新 Multica 会话没有加载现有测试授权、账号目录和正确 Node 的问题。专属入口只准备进程配置，业务操作仍由 Resolver 和现有 Skills 执行；不包含浏览器动作宏、业务状态机或模型覆盖。不修改共享 Codex 配置、静态凭据、其他 Agent、生产环境或 Git 授权。

唯一授权正文仍为 `~/.codex/decision-system/profiles/global.md` 中 `decision-120225ef8c3cc816`。入口每次读取此规则，通过 Codex `developer_instructions` 注入；不缓存授权正文，不加载其他全局决策以改变 Resolver 的 Git 边界。缺失或重复规则在启动模型前报错，不打印文件内容。

## 实现与安装

- `scripts/resolver-codex.sh`：通过既有 `with-skill-env` 加载外置配置；不读取或复制凭据正文。
- `scripts/resolver-codex.py`：保留传入参数、认证环境与 CODEX_HOME，通过 `shell_environment_policy.set` 固定 Node 24.18.0 PATH 和当前账号目录路径。专属 ZDOTDIR 转接既有用户 shell 配置，再恢复本 Runtime 的 Node 路径，防止 `/bin/zsh -lc` 在切目录后被系统 path_helper 改回 Node 18；原 shell 文件不修改。保留 Multica 生成的环境白名单，仅补入 ZDOTDIR、MOE_RESOLVER_NODE_BIN、MOE_ACCEPTANCE_ACCOUNT_CATALOG 三个非敏感键；不把 token/password 加入白名单。秘密不进入 CLI overrides，凭据命令仍通过原 with-skill-env 按需读取。入口使用本机已安装的 uv Python 3.13.12 标准库 tomllib，不新增包。
- 安装目录：`/Users/ricalei/.config/moego-ai-plugin/resolver-codex/`；两文件权限 0700。
- 命令：`/Users/ricalei/.local/bin/moego-resolver-codex`，链接到上述 shell 文件。
- 官方配置依据：[Codex config reference](https://developers.openai.com/codex/config-reference/)。

Multica 本工作区 `12ae138f-6c79-4aff-84ac-b0393a4834b2`：

| 对象 | ID |
| --- | --- |
| 指定 Bug Resolver | b198894c-31f5-4ecb-ac84-4a4a6f90abb9 |
| 专属 profile | f1005020-d9d9-4d5c-8026-880734794f17 |
| 专属 Runtime | 08389763-a3bb-4168-a1a5-0d87f3f9f12b |
| 原共享 Codex Runtime | b80bb51d-56ae-4e89-b984-cec79b53dee3 |

profile 的 protocol family 为 codex，command name 为 moego-resolver-codex；本机 pin 指向安装命令。仅指定 Resolver 使用新 Runtime，模型仍 gpt-6-luna / high / priority。不要为恢复此入口重启承载其他任务的共享 daemon。

## 实施与验证顺序

1. 以线上 instructions 为基线，保留有效增量，合并启动核验与本轮阻塞证据要求到 `BUG-RESOLVER-PROMPT.md`。
2. 先执行 `tests/resolver_runtime_test.py`，验证新鲜授权、参数/环境保持、缺失授权拒绝启动及秘密不进入参数；安装后跑 `--version` 和 strict startup validation。
3. 在不启动模型的 app-server `config/read` 中核对授权规则、Node PATH 和账号目录确实存在，不打印其余配置。
4. 回读 Agent，仅改变 instructions 和 runtime_id；保留 model、thinking_level、service_tier、MCP 及其他字段。
5. 原 Issue 无活动运行时，使用 `issue rerun-task <原run> --fresh` 验证新会话。复用任务和业务分支，但不提供逐条操作命令；观察其是否独立进入目标业务页并执行适用场景。

已验证启动不等于业务验收通过。新会话仍须核对实际页面、商家、代码版本、动作与结果；报告预览不算业务现场，历史“缺 fixture”不能代替本轮尝试。用户当前限制优先于默认流程。

## 恢复

出现本入口引入的问题时，先核对指定 Resolver 活动运行，避免切换时留下并发任务。将该 Agent runtime_id 恢复为表中原 Runtime，并回读；其他 Agent 无须改动。instructions 保留当前有效版本，不用历史整份文件覆盖线上并发变化。安装文件或 profile 仅在确认没有使用者后处理，不清理业务数据或现有报告。

本轮修改保持未提交，不自动推送。
