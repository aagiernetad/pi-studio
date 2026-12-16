# 受控项目脚本快照执行

日期：2026-12-16。基于 `1647b00`。开始前核对远程、README、ADR-0001 及既有隔离测试 / 语法检查 / 权限开关实现。只新增最小完整闭环：在独立勾选后运行一个明确选择的入口脚本快照，不执行 Shell、不读取项目 package.json、不安装依赖、不挂载正式项目，也没有新增通用命令 / npm 脚本 / 任意可执行文件执行路径。没有重新实现 AppContainer / Job、Node 权限沙箱、目录授权或工具轮次。

## 实际功能

新增 `workspace_run_script` 工具、提交同意项与页面“项目脚本”复选框：

- 监听输入新增 `projectCommands` 与绑定的 `commandGrantId`。仅当目录仍由当前会话授权、目录授权未变化且桌面隔离 helper 可用时才允许提交；请求去重、冲突检测、持久化入口元数据和既有分析 / 测试 / 技能同意项保持独立。主助手普通输入、仅开启隔离测试或仅分析助手时都不会暴露该工具；工具执行时还会复核本条输入确实带有同目录 `projectCommands + commandGrantId`，防止恢复配置后绕过同意项。
- 工具参数严格限制：`files` 为 1～12 个已授权相对快照路径（`.js` / `.mjs` / `.cjs` / `.ts` / `.mts` / `.cts` / `.json`，不含 `package.json`、隐藏路径和链接）；`entry` 必须属于 `files`，且为 JS / TS 文件而不是 `.test` 入口（测试仍交给 `workspace_test`）；`args` 最多 8 个纯文本参数，每个最多 200 字符、合计最多 1000 字符且不含控制字符；可选 `format` 仍为 `module / commonjs`，默认 `module`。文件去重忽略大小写，单文件 64 KiB、合计 128 KiB。
- 执行只把选中的不可变文本快照按原相对路径写入新建的临时 AppContainer profile；根目录生成固定 `package.json` 类型配置，不使用项目配置。固定 Node 入口参数以 `--` 结束 Node 选项，每个参数按 Windows 命令行规则独立转义，因此脚本参数不能变成 Node 选项，也没有 Shell 解析。`.mjs` / `.mts` 与 `.cjs` / `.cts` 固定格式，`.js` / `.ts` 按所选格式，含 TS 文件时启用 Node 内置类型转换；不检查类型、不读取 tsconfig、不支持 JSX / TSX、装饰器或路径别名。
- 复用现有原生 helper 的 AppContainer（无 capability）、单进程 Job、3 秒总期限、256 MiB Job 内存、64 MiB Node 堆、最小环境变量、无网络 / 子进程 / Worker / 插件 / 宿主文件读写访问及 12 KiB 组合输出上限。脚本退出码原样返回（包括非零）；非零退出不丢弃诊断，工具以 `isError` 标记但保留结构化输出。成功或失败都返回捕获文件的 SHA-256，结果只表示该快照执行情况，不代表类型检查、完整构建或当前磁盘已验证。
- 执行前后每次读取都重新校验目录授权；运行后重新读取全部捕获文件，内容变化时抛出 `WORKSPACE_FILE_CHANGED`，撤销授权抛出 `WORKSPACE_NOT_AUTHORIZED`，超时 / 忙碌 / 不可用继续沿用 `CHECK_TIMEOUT` / `CHECK_BUSY` / `CHECK_UNAVAILABLE`，过期输出不会进入工具结果或模型上下文。日志中的临时 profile 路径继续替换为 `[sandbox]`。
- 页面“项目脚本”默认关闭、绑定当前目录授权，与“隔离测试”分开；未知提交重试保留原授权参数，目录重新授权或切换会话后需重新勾选。生成阶段显示“正在隔离运行脚本...”，会话列表阶段显示“隔离脚本”；对话记录的调用展示入口与参数，工具结果以纯文本展示退出码、入口、参数 JSON、输出截断与逐文件哈希，不渲染可执行 HTML。

## 边界与未实现

没有新增 Shell、任意命令白名单、npm / pnpm 脚本、第三方依赖、包安装、项目 `package.json` 读取、构建工具、Docker 后端、IPC 命令、数据库集合或 Agent Loop。Node 权限模型与 AppContainer 仍限制写宿主 / 快照文件、子进程、Worker、插件和网络；脚本仅能读取临时 profile 内的选中快照与生成的类型配置。完整带依赖项目构建和通用项目命令执行仍待后续独立设计与授权。

## 验证

- Rust 原生隔离测试新增入口脚本执行场景：验证参数原样到达 `process.argv`（含空格、引号、空参数和尾部反斜杠）、ES module / JSON / 本地导入读取、TypeScript 枚举转换、宿主文件读取、快照写入、子进程、环境变量泄漏和本机监听网络均被拒绝；同时验证非零退出码及诊断保留、入口不在文件列表 / `.json` 入口 / `.test` 入口 / 非法或过多参数 / 同时带 source 或 tests 均以 `INVALID_PARAMS` 拒绝，且日志不含临时 profile 路径。
- Harness 集成测试覆盖：默认输入不暴露 `workspace_run_script`；缺少绑定授权、错误授权、helper 不可用时提交拒绝；正常运行返回参数、退出码、组合输出与全部快照哈希且项目与宿主文件不变；非零退出保留输出；错误同意项返回 `WORKSPACE_COMMAND_NOT_ENABLED`；入口不属于文件、大小写重复、隐藏 / package.json 路径、文件总量、控制字符与参数数量 / 长度边界分别拒绝；执行后源文件变化或授权撤销不返回过期输出；重启后同一请求去重、参数冲突检测及撤销后的新请求拒绝。
- 页面回归覆盖“项目脚本”默认禁用与启用、未知重试沿用同一授权参数且不夹带测试同意项、重新授权取消勾选、对话记录调用与纯文本结果转义、输出截断 / 哈希展示、生成阶段“正在隔离运行脚本...”与窄窗明暗布局。
- `pnpm run runtime:typecheck`、160 项 `pnpm run runtime:test`、`pnpm run build`（主包 518.96 kB，保留既有非阻断体积提示）与 95 项 `pnpm run ui:test` 全部通过，无失败、取消或跳过。Runtime 测试使用真实 `src-tauri/target/debug/pi-studio.exe` helper 执行 Windows 隔离测试，没有调用付费模型或读取正式会话数据库。
- `cargo fmt --check` 与 `cargo test --locked` 17 项（含真实隔离测试）全部通过。
