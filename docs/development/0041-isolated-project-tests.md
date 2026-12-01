# 无依赖 JavaScript 项目快照测试

日期：2026-12-01。基于 `81a9c98`。开始前重新检查真实 Git 工作区、提交记录、AGENTS.md、ADR-0001、最新记录和既有隔离实现。没有修改用户交接文件、约束文件或正式会话数据。

## 功能闭环

输入区新增默认关闭的“隔离测试”，仅 Windows 桌面隔离后端可用且当前会话已授权目录时可以启用。主助手随后可调用 `workspace_test`，显式选择源码、测试和数据文件，把快照交给固定 Node 内置测试命令。失败的退出码与 TAP 诊断返回原生工具历史，助手可以据此提出文件修改，等待既有批准写入后再测试新的快照。

这次交付限定无第三方依赖的 JavaScript 测试：最多 12 个 .js / .mjs / .cjs / .json 文件，单个 64 KiB、总计 128 KiB；最多 3 个 .test.js / .test.mjs / .test.cjs 测试文件，必须包含在快照列表中。所有本地导入与数据文件需要显式列出，不递归收集依赖。使用固定生成的 package.json 决定 .js 的 module / commonjs 格式；禁止把项目根 package.json 作为快照输入，不运行项目脚本、构建、安装或 Shell。TypeScript 仍保留原有只解析能力，没有把解析结果当作类型检查或测试。

结果包含执行退出码、最多保留 12 KiB 的 TAP 诊断、截断标记，以及每个输入文件的 SHA-256。UI 明确展示进程退出码，保持诊断和快照信息为纯文本。退出码为 0 本身不证明存在有效断言或所有预期测试都执行，仍需查看 TAP 数量、跳过信息与实际测试内容；不生成独立的“项目全部通过”状态。

## 授权与架构

- React 仍通过现有 chat.submit / status、Rust JSON 透传和 Node Handler Registry 工作，没有新增 IPC 命令或独立服务。Node 独占 Durable Storage，并负责按会话目录授权读取源文件；Rust 只接收已选快照，在私有隔离目录中暂存并监督进程。
- 请求携带 `projectTests` 和当前目录的 `testGrantId`，两者必须一致。凭据读取后、提交落盘前再次检查授权标识。原生输入 Entry 保存这一选择，工具执行还读取 `LiveDoc.run.first` 指向的原始输入，校验本条输入确实启用且授权标识完全相同，不能仅凭工具注册或之后的新目录授权执行。
- 同一已提交 requestId 重试沿用原生去重，改变启用状态或授权标识会冲突；已提交请求的核对先于当前授权、凭据检查。切换目录、撤销或重启后旧 grant 失效，不能自动获得新目录的测试权限。页面选择绑定 grant，重新进入会话默认关闭；尚未确认的发送保留原始请求与 grant 供核对。
- 快照读取及测试后继续检查授权，并重新读取全部源文件比对内容；变化或撤销时只返回受控错误，不把旧诊断交给模型。哈希标识实际提交测试的内容，不承诺文件之后不会改变。
- 执行、停止、轮次、ToolResult 留存继续复用 Pi Durable。同一测试为一个既有原生 Tool Task，replay 为 unsafe，崩溃后不自动重放测试。没有新增执行循环、Scheduler、Checkpoint、审批队列或数据库。分析子助手仍没有工具权限。

## 隔离与资源

扩展已有私有 `--studio-check` 模式及 stdio 请求，复用同一 AppContainer、Job、管道白名单、取消和输出限额；语法检查仍走原来的不执行源代码分支。测试仅在新建 profile 中放入快照和固定生成的类型配置，不修改原项目或系统 ACL。路径、数量、大小、类型和快照成员在 Node 与原生入口分别校验，原生暂存使用 create_new，拒绝别名覆盖。

测试命令固定使用 Node 内置 test runner，关闭测试文件的独立子进程模式以适配最多一个进程的 Job，串行运行。Node 测试默认超时 2 秒，整个进程仍受 3 秒监督期限约束；Node 堆 64 MiB、Job 总内存 256 MiB。无网络 capabilities，仅继承指定输入输出管道，环境不继承宿主 PATH、NODE_OPTIONS 或凭据；Node Permission Model 只增加私有快照读取许可，并限制文件写入、子进程、Worker、插件等。

Node 默认 realpath 会访问盘符根目录，在 AppContainer 中遭拒；固定命令使用 preserve-symlinks 参数避免这一步。宿主链接已经被目录读取拒绝，暂存的是新建的普通文件，未放宽盘符或项目目录 ACL。没有根据模型输入拼接 Shell，文件路径先验证，再作为引号包裹、带 ./ 前缀的显式测试参数传给固定可执行文件。

OS AppContainer / Job 是隔离基础，Node 权限是额外约束。Node 官方不把 Permission Model 视为对恶意代码的安全保证，AppContainer 也不等同于完整虚拟机，系统允许的公共资源仍可能可读。测试代码及输出应作为不可信内容，进程内代码也可能操纵测试结果，不能仅依赖退出码判断业务正确性。

正常结束、失败及正常取消复用 profile 删除流程，回归确认 DeleteAppContainerProfile 会删除已暂存内容。原生退出前先终止 Job、等待并关闭进程和管道句柄。强制杀死 helper、系统崩溃等异常路径的清理不具备事务保证，可能留下包含源文件副本的私有 profile；这一限制没有被描述为空目录残留。诊断清理大小写、反斜杠转义、斜杠路径和文件 URL 中的已知 profile 前缀，不将临时机器路径作为正常报告字段。

## 验证

- 两项原生 Rust 回归验证真实 AppContainer 中的快照导入与断言、退出码、宿主文件和环境隔离、子进程与快照写入限制、对实际监听的本地 TCP 服务不可达、失败输出、输出截断、死循环时限、路径拒绝，以及正常 profile 清理。保留既有 JavaScript / TypeScript 不执行检查回归。
- 两项 Runtime 原生集成回归通过真实桌面 helper 跑通“失败测试 → 提案 → 手动批准修复 → 重测成功”，验证哈希变化、默认关闭、授权 nonce、非法配置、幂等核对、重启历史、路径 / 容量限制、文件变化与撤销后旧结果不进入模型请求。全部使用临时目录和本地模拟服务商。
- 一项页面回归覆盖显式启用、未知发送复用原请求、目录授权变化后不继承选择、退出码与快照显示、纯文本诊断、生成状态、主题、窄窗及会话草稿。
- `runtime:typecheck`、带真实 helper 的 126 项 `runtime:test`、`build`、84 项 `ui:test`、`cargo fmt --check`、15 项 Rust 测试均通过，没有失败、取消或跳过。运行日志和一次性截图脚本均在仓库外。
- 开发桌面由既有 pnpm tauri dev 的 Rust watcher 重建启动，日志确认 DurableHost 和 JSONL 就绪，React 经 HMR 更新。执行链路由真实 helper 集成验证，页面由隔离浏览器夹具及深浅色 / 窄窗截图验证；没有用正式会话调用付费模型做人工端到端验证。

参考：[Node 测试执行选项](https://nodejs.org/download/release/v24.0.2/docs/api/cli.html)、[Node Permission Model 边界](https://nodejs.org/download/release/v24.0.2/docs/api/permissions.html)、[Windows Profile 删除](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-deleteappcontainerprofile)。
