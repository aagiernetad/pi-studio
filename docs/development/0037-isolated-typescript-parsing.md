# TypeScript 文件与提案的隔离解析检查

日期：2026-12-01。基于 `627baef`。开始前检查 Git 工作区、ADR-0001 和最新开发记录；用户未提交的交接与约束文件保持原样。

## 实际功能

既有 `workspace_check` 与“检查提案语法”现在支持 `.ts / .mts / .cts`，继续支持 JavaScript。工作区补充 `.mts / .cts` 的文本白名单，因此手动预览、授权读取、搜索、新建提案和检查可沿用同一文件边界。没有增加独立入口、Provider、执行循环或依赖。

`.ts` 与 `.js` 可选择 ES module / CommonJS；`.mts / .mjs` 固定 ES module，`.cts / .cjs` 固定 CommonJS，客户端提供的相反格式不能覆盖扩展名。Runtime 根据受信任的提案路径或授权文件路径决定语言，不接受模型或 React 传入任意源代码、语言后端或命令。

页面对 TypeScript 显示“解析通过，未检查类型”或“解析未通过”。不会将成功解释为类型检查或项目测试通过。提案检查仍使用内存中固定的修改后内容，返回原内容 SHA-256，检查前后重新核对授权及提案状态；检查不写入文件、不自动批准、不改变原文件。原有切换会话、格式变化和迟到结果保护保留。

## 复用原生隔离

本机 Node 24.19.0 探针确认 `--check` 不接受 TypeScript。使用现有私有 `--studio-check` helper 增加一个固定语言分支：在 AppContainer 内执行内置的受信任检查程序，从 stdin 读取源文本，调用 `node:module.stripTypeScriptTypes({ mode: 'transform' })` 转换类型语法，再通过 `vm.SourceTextModule` 或 CommonJS 包装后的 `vm.Script` 仅编译检查。没有调用 link、evaluate 或 run 方法，不执行提交的代码、不解析导入、不读取项目配置或挂载目录。VM API 在此用于编译，隔离边界仍是已有 OS AppContainer。

检查器兼容协议中缺省 language 的 JavaScript 请求；参数仍严格校验。沿用无网络能力、最大发送 64 KiB 源码、单进程 Job、256 MiB Job 内存、64 MiB Node 堆、3 秒原生 / 5 秒外层限时、12 KiB 诊断截断、取消及 EOF 清理；不继承 NODE_OPTIONS、密钥或其他宿主环境。解析器自身不可用时失败，不回退到宿主执行。

内置转换模式支持枚举等需要转换的语法，但不保证兼容项目的全部 TypeScript / tsconfig 功能；JSX / TSX 不在本轮范围。转换后 JavaScript 的诊断可能对应转换后的代码，不能冒充完整 TypeScript 编译器的精确项目诊断。故意保留类型不匹配但语法合法的代码仍会通过，以验证界面没有误报类型检查。

原 `javascript-check.ts` 随职责扩展更名为 `source-check.ts`，统一决定六种扩展名的语言及格式。没有新增管理层、数据库或通用 Shell API。

## 验证

- 新增一项真实 AppContainer 回归，覆盖合法带类型代码、类型不匹配、枚举转换、CommonJS、语法错误，以及不存在的导入和 throw 不被执行；Rust 总计 13 项回归通过，cargo fmt --check 通过。
- 扩展已有两项原生 Harness / IPC 相关回归，实际检查 TypeScript 文件、修改和新建提案，核对内容哈希、模块格式、源文件不变和未自动批准。带真实桌面 helper 路径重跑这两项通过；首轮发现 `.mts / .cts` 白名单缺失并修复，没有跳过或放宽断言。
- 页面新增一项完整回归，覆盖三种 TypeScript 扩展名、模块格式选择、类型检查口径、失败诊断纯文本、Transcript 结果和手动批准保留。
- 测试继续使用临时目录与本地模拟服务商，没有读取正式会话数据库或调用付费模型。
- `pnpm run runtime:typecheck`、119 项 `runtime:test`、`pnpm run build`、81 项 `ui:test` 全部通过，没有失败、取消或跳过。Runtime 主要扩展既有回归，没有新增镜像实现的单元测试。
- 已运行的 `pnpm tauri dev` 自动重建桌面 helper，日志确认 Node DurableHost 和 JSONL Server 正常启动。之后补齐的纯 Node 文本白名单需下次重启桌面加载；没有额外强制关闭当前桌面，完整链路已在临时数据和真实桌面 helper 下验证。

参考：[Node TypeScript 输入限制](https://nodejs.org/download/release/v24.0.2/docs/api/typescript.html)、[内置类型语法转换 API](https://nodejs.org/download/release/v24.0.2/docs/api/module.html#modulestriptypescripttypescode-options)、[VM 编译 API](https://nodejs.org/download/release/v24.0.2/docs/api/vm.html)。实际实现以本机 Node 探针和真实 AppContainer 验证为准。
