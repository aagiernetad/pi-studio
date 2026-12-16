# 分析助手运行固定项目脚本快照

日期：2026-12-16。基于 `1fa7391`。开始前核对远程、README 与既有分析委派 / 固定项目脚本实现。只新增独立的能力增量：在“分析助手”基础上另行显式授权后，主助手可将一个固定项目脚本快照（入口、参数、文件）委派给独立助手执行；没有重复实现隔离 runner、测试快照、技能快照、候选测试、文件审批或权限开关，也没有开放 Shell、npm 脚本、项目 package.json、依赖安装或任意命令执行。

## 实际功能

- 提交参数新增 `analysisCommands` 与绑定的 `analysisCommandGrantId`，必须同时开启 `analysis` 并通过当前目录授权的 `host.workspace.authorized` 校验；Windows 隔离 helper 不可用时以 `CHECK_UNAVAILABLE` 拒绝，缺失或错配同意项遵循既有 `INVALID_PARAMS` / `WORKSPACE_NOT_AUTHORIZED` 语义。请求去重、元数据一致性、重试与撤销后的冲突检测均包含这两个字段；不改变既有 `analysisTests` / `analysisEdits` / `projectCommands` 的独立同意与限额。
- `agent_analyze` 新增可选 `script` 参数，复用现有 `runSelection`：`files` 为 1～12 个已授权非隐藏 `.js/.mjs/.cjs/.ts/.mts/.cts/.json` 路径（不含 `package.json`），`entry` 必须属于 `files` 且为 JS / TS 源文件而非 `.test` 文件，`args` 最多 8 个、每个 200 字符、合计 1000 字符且无控制字符，`format` 为 `module` / `commonjs`。脚本快照与普通文件、测试快照、技能快照分别限额、可分别或同时交付；本次授权只接受 `files + test + script + skill` 组合的合法范围。
- 捕获调用新增 `captureRunSources`：在同一 `captureSelectedSources` 路径中读取固定大小与路径范围、校验授权，并在捕获后再次确认每个源文件未变化；不把正文自动注入子助手上下文。子会话新增不可变 Entry `studio.analysis-script`，保存选择与源文件副本；模型上下文只收到入口、参数、格式、路径和 SHA-256 清单。撤销授权或修改磁盘文件不会影响已捕获副本，恢复时复用原 Entry 与已保存工具结果，不重新执行。
- 子助手新增扩展 `analysis-script`，仅在交付脚本快照时获得工具：
  - `snapshot_run_script`：只接受空参数对象，不能更换入口、追加文件、传递参数或使用新的路径；调用 `runSources` 复用现有 Windows AppContainer / Job 与 Node 权限模型，固定离线 Node、3 秒总期限、64 MiB 堆、256 MiB Job、最多 12 KiB 合并输出，禁止宿主目录、Shell、npm、依赖、安装、写文件、子进程、Worker、插件和网络，返回真实退出码、诊断、截断标记与全部源文件 SHA-256。
  - `snapshot_script_read`：复用 `readCapturedSnapshotSource` 的有界行窗口（默认 60 行、最多 120 行 / 10 KiB、单行 2000 字符），只允许读取捕获清单中的路径，不访问当前工作区；与测试源码读取共享实现，不复制解析逻辑。
- 主助手汇总结果时保留固定脚本清单 `scripting`、带 `snapshot_run_script` 工具名的执行记录、实际退出码、错误状态、诊断节选与截断标记；子助手结果仍不进入主模型账本重复计费。工具结果、脚本输出与技能 / 文件内容仍作为不可信证据展示，不代表当前磁盘或完整项目验证。
- 页面仅在“分析助手”开启后显示“允许助手脚本”复选框，默认关闭、绑定当前目录授权和 Windows 隔离可用性；未知提交重试保留原授权参数，目录重新授权或切换会话后需重新勾选。对话记录将 `agent_analyze` 的脚本范围显示为“委派脚本”（与其他范围组合显示“委派文件、测试、脚本与技能”），结果以纯文本显示脚本快照入口 / 参数 / 文件哈希、`快照脚本` 退出码与诊断，并转义 HTML。

## 边界与未实现

没有新增 Shell、npm / pnpm 脚本、项目 `package.json` 读取、第三方依赖、构建工具、Docker 后端、IPC 命令、数据库集合或 Agent Loop。子助手不能自行发现文件、追加快照、改变参数或使用提案测试把脚本结果当作候选验证；脚本快照仍只是固定入口的一次离线执行，完整带依赖项目构建和通用项目命令执行仍待后续独立设计与授权。

## 验证

- 新增 runtime 集成测试覆盖：委派脚本的工具、扩展与轮次配置；子会话不继承目录授权；模型首轮只收到清单而非源码正文或宿主路径；真实 helper 执行参数 / 本地导入 / JSON 读取并返回退出码与输出；普通文件证据与固定脚本快照可同时交付；结果写入原生历史且重启后不重复执行；撤销授权、源文件变化与删除后仍验证已保存结果使用原快照；重复请求幂等与参数冲突；`snapshot_script_read` 仅服务捕获行窗口，越界路径得到 `SNAPSHOT_NOT_CAPTURED`，`snapshot_run_script` 传入扩大参数被 schema 拒绝。
- 新增拒绝测试覆盖：缺少 `analysisCommands` 授权、缺少/错配 `analysisCommandGrantId`、未开启 `analysis`、隐藏同意项、错误授权、`script` 与测试/技能组合缺少各自同意项、重复/大小写重复路径、`.test` 入口、非 JS 入口、控制字符、超长参数、缺少捕获文件等均不会创建子会话或执行脚本。
- 页面回归覆盖“允许助手脚本”默认禁用与独立授权、未知提交重试保留原参数、重新授权取消勾选、脚本范围调用与结果纯文本 / HTML 转义、脚本快照哈希展示、窄窗明暗布局与关闭分析助手后重置。
- 最终代码复跑验证：`pnpm run runtime:typecheck`、162 项 `pnpm run runtime:test`（真实 `src-tauri/target/debug/pi-studio.exe` helper）、`pnpm run build`（主包 521.76 kB，仅有既有非阻断体积提示）与 96 项 `pnpm run ui:test` 全部通过，无失败、取消或跳过。Rust 代码未改动，既有 `cargo fmt --check` 与 17 项 `cargo test --locked`（含真实隔离测试）保持通过。没有调用付费模型或读取正式会话数据库。
