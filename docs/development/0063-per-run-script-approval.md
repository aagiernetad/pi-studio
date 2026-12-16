# 脚本快照逐次人工审批

日期：2026-12-16。基于 `46f130e`。开始前核对远程、README 与既有项目脚本 / 分析委派实现。只新增独立能力增量：主助手 `workspace_run_script` 与分析子助手 `snapshot_run_script` 每次执行固定脚本快照前，都必须在当前用户会话中完成一次新的人工审批，审批界面展示入口、参数、捕获源码与文件哈希。没有新增 Shell、npm、依赖安装、项目 `package.json` 读取、任意命令、Docker 后端、数据库集合或 Agent Loop；没有改变固定入口、文件范围、参数、权限开关和隔离 runner 的既有边界。

## 实际功能

- `runtime/src/handlers/workspace.ts` 新增进程内单次脚本审批记录与 `requestRunApproval`、`runApprovalState`、`runPreview`、`decideRunApproval`：
  - 审批绑定当前会话的目录授权 `grantId`，记录入口、参数、格式、捕获文件原文与 SHA-256、来源（主助手或分析助手）；状态为 `pending` / `approved` / `rejected` / `expired`。
  - 同一会话已有待处理文件提案或待处理脚本审批时以 `WORKSPACE_COMMAND_BUSY` 拒绝；请求者必须持有当前目录授权。
  - 审批只能对同一 `commandId` 作出一次决定；相同决定的幂等重试保持成功，相反决定返回 `WORKSPACE_COMMAND_DECIDED`；未知审批返回 `WORKSPACE_COMMAND_NOT_FOUND`；失效审批返回 `WORKSPACE_COMMAND_EXPIRED`。
  - 撤销授权、关闭或切换工作目录、停止任务都会让未决审批失效并唤醒等待方；撤销/关闭后等待工具得到现有 `WORKSPACE_NOT_AUTHORIZED`，不会执行捕获脚本。已批准但尚未执行的同一审批在进程重启后不保留，必须重新发起。
  - `runPreview` 仅在当前授权仍有效时返回包含捕获源码的完整预览；对话状态只返回不含源码正文的入口、参数、格式、来源和逐文件哈希，避免每秒状态轮询传输完整源码。
- `runtime/src/durable/source-check.ts` 将捕获后的执行拆为 `runCapturedWorkspaceScript`：在审批通过后、执行前重新读取所有快照文件并核对原文与授权；`runSources` 完成隔离执行后再次核对所有源文件；执行期间或审批等待期间源文件变化、文件缺失或授权撤销均以 `WORKSPACE_FILE_CHANGED` / `WORKSPACE_NOT_AUTHORIZED` 阻止返回过期输出。固定离线 Node、3 秒总时限、64 MiB 堆、256 MiB Job、12 KiB 组合输出及全部宿主访问限制保持不变。
- `runtime/src/durable/workspace-tools.ts` 的 `workspace_run_script` 现在先校验消息级“项目脚本”同意项并捕获快照，再等待一次性人工审批；用户拒绝返回 `WORKSPACE_COMMAND_REJECTED` 且不执行任何代码。工具描述与 workspace 提示明确每次调用都需要新审批、一次批准不能复用于下一次、审批前不运行脚本。
- `runtime/src/durable/analysis-script.ts` 与 `analysis.ts`：固定脚本快照 Entry 额外保存不可见的 `approvalConversationId` 与 `grantId`（不进入模型清单），`snapshot_run_script` 只能通过工厂注入的 workspace 在父用户会话上发起新的人工审批；子助手不能指定审批会话、伪造批准、复用上次批准或携带参数扩大范围。模型清单、`describeScriptSnapshot` 结果与历史展示保持原样；拒绝会作为工具错误 `WORKSPACE_COMMAND_REJECTED` 返回子助手与父执行记录，批准后只执行该固定捕获版本一次。
- `runtime/src/durable/chat-handlers.ts` 新增两个只读/决定 IPC 语义：
  - `conversation.workspace.command` 读取指定脚本审批预览（含源码）；
  - `conversation.workspace.command.decide` 提交 `approved` 决定并返回状态；
  - `conversation.chat.status` 返回 `scriptApproval`，`conversation.activity` 与聊天状态在脚本审批待定时把 `phase` 映射为 `approval`，不会自动批准或执行。
- `src-tauri/src/lib.rs` 仅新增上述两个 Runtime 转发命令 `conversation_workspace_command` 与 `conversation_workspace_command_decide`，不直接访问文件或 SQLite。
- 前端新增 `src/ConversationScriptApproval.tsx`：待审批时显示“项目脚本 / 助手脚本 · 入口”状态条与“查看脚本”按钮；弹窗展示来源（主助手请求 / 分析助手请求）、入口、格式、JSON 文本参数（无参数明确显示）、逐文件 SHA-256、每个捕获文件的源码（默认展开入口文件），全部按纯文本渲染与 HTML 转义。提供“拒绝”与“批准并运行”，提交期间锁定，丢失回复时通过 `conversation_chat_status` 核对当前审批状态，避免重复批准；窄窗与明暗主题沿用现有对话框布局。
- `src/ConversationChat.tsx` 在脚本审批待定时显示“等待批准脚本执行...”，并更新项目脚本 / 允许助手脚本说明；`src/ConversationTranscript.tsx` 将 `WORKSPACE_COMMAND_REJECTED`、`WORKSPACE_COMMAND_NOT_ENABLED`、`WORKSPACE_COMMAND_BUSY`、`WORKSPACE_COMMAND_DECIDED`、`WORKSPACE_COMMAND_EXPIRED` 及助手快照拒绝转为可读纯文本。

## 边界与未实现

审批仍只覆盖固定入口脚本快照；不新增依赖项目构建、npm / pnpm 脚本、项目 `package.json`、Shell、任意命令、安装依赖或目录挂载。审批是单进程内存状态，不持久化到数据库，不提供签名令牌；进程重启期间未决审批失效属于预期行为。分析子助手在获得批准后仍只运行原捕获版本，不能修改入口、参数、文件或追加路径；每次新调用均需重新人工批准。文件修改提案的既有审批流程、独立同意项与限额未被改写。

## 验证

- 新增 runtime 测试覆盖：主助手脚本工具在捕获后暂停等待 `scriptApproval`，使用 `conversation.workspace.command` 读到入口、参数、源码与哈希；审批前不执行输出；拒绝返回 `WORKSPACE_COMMAND_REJECTED`、不运行代码、目标目录无变化，相同拒绝幂等、相反决定返回 `WORKSPACE_COMMAND_DECIDED`；下一次执行获得新的 `commandId` 且需重新批准；批准后真实 helper 输出、退出码与哈希保持不变；源文件变化与授权撤销阻止过期结果；待审批在撤销、中止、关闭工作区后失效且未运行任何代码；重复提交请求不重复审批或执行。
- 分析助手测试覆盖：委派固定脚本后在父会话出现 `origin: "assistant"` 的人工审批并展示精确捕获源码，未批准前不执行输出；批准后子会话执行一次并保存结果，撤销授权和删除磁盘源文件后恢复仍返回原结果且不重复执行；第二次委派中的读取、无效参数与有效脚本调用分别得到预期结果，其中有效脚本需要自己的新批准；该测试同时保持普通文件证据、技能 / 测试独立同意项与固定范围约束。
- 页面测试覆盖：主助手与分析助手脚本审批状态条、弹窗展示入口 / 格式 / JSON 参数 / 哈希 / 捕获源码与 HTML 纯文本；批准与拒绝分别提交正确 `commandId` 和 `approved` 布尔值；审批后状态条消失；明暗主题 390px 窄窗对话框保持在视口内且可操作。
- 最终代码复跑验证：`pnpm run runtime:typecheck`、`pnpm run build`（主包 527.58 kB，仅有既有非阻断体积提示）、163 项 `pnpm run runtime:test`（真实 `src-tauri/target/debug/pi-studio.exe` helper）、`cargo fmt --check`、17 项 `cargo test --locked`（含真实隔离测试）与 97 项 `pnpm run ui:test` 全部通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
