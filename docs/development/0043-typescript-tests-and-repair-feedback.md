# TypeScript 测试与失败提案修正

日期：2026-12-01。基于 `ec443ee`。开始前检查工作区、提交历史、AGENTS.md、ADR-0001、最新记录和实际代码。两项功能围绕同一项目验证流程合并提交，不把文档或整理单独作为版本。保留两个未跟踪的交接 / 约束文件。

## 功能

隔离快照测试新增 .ts / .mts / .cts 源码和对应 .test 文件，与既有 JavaScript / JSON 快照可以混用。`workspace_test` 和审批前提案测试共享读取、范围与格式选择；只扩展既有扩展名白名单。Rust 仍以固定 Node 测试命令运行，快照中有 TypeScript 时附加固定 `--experimental-transform-types` 参数，全 JavaScript 分支的参数不变。

支持 Node 可转换的类型标注、枚举等语法；.ts 使用已选 module / commonjs 格式，.mts / .cts 固定为 ESM / CommonJS。明确要求扩展名及 import type，不解析项目 tsconfig、不检查类型，不支持 JSX / TSX、装饰器、路径别名、第三方包或 .js 到 .ts 的导入重写。运行成功不等于类型检查或项目构建成功。没有额外引入 tsx / TypeScript 编译器作为产品执行依赖。

提案测试失败后，原有“提出修改”按钮变为“反馈测试失败”。点击后预填退出码、诊断及“仍需批准写入”的请求，用户可审阅编辑，再通过既有“退回修改”发送。测试输出明确标为不可信文本，不能充当指令或授权；控制字符替换，内容不超过既有 1000 UTF-16 字符限制，截断保留合法代理对并标记。结果不会自动发送或触发修复。

自动意见与手写意见区分：已有非空意见不被预填覆盖；重测或切换检查格式会清除仍等于自动生成内容的旧意见，用户修改过的意见继续保留。失败重试、未知决定核对、会话切换和新的提案继续复用既有状态保护。用户退回的诊断节选随原生提案 ToolResult 进入下一次模型请求与历史；完整 UI 测试报告仍不是持久化验证凭据。每个修订仍需新的审批，工具轮次和目录权限不变。

## 架构与隔离

没有新增 IPC、数据库、Manager、执行循环、Scheduler、Checkpoint 或独立编译服务。Node 仍独占项目读取、授权与 Durable；Rust 只暂存已选快照并监督进程，React 请求、展示及准备可编辑意见。执行、等待审批、模型续跑和历史均沿用 Pi Durable。

保留最多 12 个快照 / 3 个测试、单文件 64 KiB / 合计 128 KiB、3 秒原生监督期限、64 MiB Node 堆、256 MiB Job、输出上限、路径校验和原文件 / 依赖重新核对。TypeScript 转换在同一 AppContainer / Job 内完成；没有放宽文件写入、子进程、Worker、网络或凭据权限，不挂载项目，不运行安装和 Shell。原有异常强杀可能残留私有源文件副本的限制沿用 0041。

## 验证

- 一项新增 Rust 回归在真实 AppContainer 验证 .ts 的 ESM / CommonJS、.mts 与 .cts 固定格式、混合 JS / TS、枚举、刻意类型不匹配仍运行、无效 tsconfig 不参与执行、快照写入禁止，以及语法错误、TSX 和越界路径拒绝。
- 一项新增 Runtime 集成使用临时项目、本地模拟服务商和真实 helper，在同一原生 Submission 内完成“TypeScript 候选失败 → 显式退回诊断 → 助手重新提案 → 候选测试通过 → 显式批准 → 磁盘重测”，核对哈希一致和重启后反馈历史。纯类型模块包含禁止执行的标记，确认 import type 不加载它。
- 一项新增页面回归验证有界纯文本诊断、控制字符 / 代理对处理、自动意见失效、手写意见保留、用户确认后才发送、丢失决定回复核对、主题 / 窄窗及会话草稿。原有提案审批与 JavaScript 测试继续参加全量回归。
- `runtime:typecheck`、带真实隔离 helper 的 129 项 `runtime:test`、`build`、86 项页面回归、`cargo fmt --check`、16 项 Rust 测试全部通过，没有失败、取消或跳过。末次检查格式切换的 UI 状态修正后，构建与全量页面回归再次通过。
- 深色、浅色及 390px 窄窗截图已查看，临时截图脚本与产物在仓库外，临时浏览器用例已清理。既有 `pnpm tauri dev` watcher 重建后启动了桌面，日志确认 DurableHost / JSONL 就绪及 React HMR；测试使用临时数据与本地模拟服务商，没有在正式会话调用付费模型。

参考：[Node TypeScript 运行及限制](https://nodejs.org/download/release/latest-jod/docs/api/typescript.html)、[固定转换参数](https://nodejs.org/download/release/latest-jod/docs/api/cli.html#--experimental-transform-types)。实施以本机 Node 24.19.0 与真实隔离回归为准，未把文档支持范围当作运行验证。
