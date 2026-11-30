# 隔离 JavaScript 语法检查

日期：2026-11-30。基于 31e359c，修改前重新阅读 ADR-0001。按用户要求，普通产品不要求安装 Docker；本轮先交付“读取 / 批准修改后检查语法”的闭环，不提前开放完整终端。

## 实现

- 现有 workspace Extension 增加 model-only 的 workspace_check，复用会话目录授权、路径 / 符号链接检查、UTF-8 文本读取和单文件 64 KiB 限制，只接受 grantId、相对文件路径及语法格式。支持 .js / .mjs / .cjs；.js 默认 module，可指定 commonjs，后两种扩展名固定格式。不加载 package.json 或依赖，不运行脚本、测试和类型检查。
- 文件仍只由 Node 读取。固定 Node --check 从 stdin 接收文件内容，Rust 只监督检查进程的隔离与生命周期，不读写工作区、SQLite 或凭据，不承载 Agent 执行循环。复用现有桌面可执行文件的私有 --studio-check 模式，在 Tauri 初始化前处理；没有新增面向 React 的任意命令接口、独立安装程序、数据库或调度器。
- Supervisor 将自身可执行路径交给 Node。命令参数固定；不接受 Shell、可执行文件名或模型提供的命令。普通 Runtime CLI 和其他平台不向模型提供此工具；恢复到缺失后端的环境时返回失败，不回退到宿主执行。
- 检查前后分别验证文件和授权，变化时拒绝结果；返回被检查内容的 SHA-256、格式、valid、诊断及截断标记，沿用原生 Tool Task / ToolResult 留存。哈希描述读取到的内容，不承诺之后的文件不会再变化。读取和审批规则不变，检查不会授权写入。
- 页面显示“正在检查语法”、文件路径、通过或错误诊断，保留原始内容入口。诊断保持纯文本，不添加新的设置页面。

## Windows 隔离边界

每次检查新建独立 AppContainer profile，不声明网络能力，不向该 SID 授权项目目录。进程挂起创建，先加入私有 Job、核验 TokenIsAppContainer，再启动。Job 最多一个进程、总提交内存 256 MiB，Node 堆上限 64 MiB；原生执行限时 3 秒，Node 外层限时 5 秒并保留短暂清理时间。仅继承指定 stdin/stdout 管道，合并并持续排空诊断，最多保留 12 KiB；不继承宿主 NODE_OPTIONS、API Key、PATH 或其他环境变量。

AppContainer 启动需要少量 Windows 路径环境：子进程保留 SystemRoot，LOCALAPPDATA / USERPROFILE / TEMP / TMP 均指向自己的 profile。未修改宿主项目或用户目录 ACL。普通 AppContainer 仍可读取系统允许的公共资源，不等同于虚拟机或“整个文件系统不可见”；本轮只开放不执行源代码的固定语法检查。

私有协议只接受一条有大小上限的 JSON 行。Node 保持输入管道打开，取消、超时或父 Runtime 退出时 EOF 通知原生监督器终止 Job、等待进程退出并清理 profile；监督器失效时外层强制终止，Job 的 kill-on-close 仍结束检查进程。正常完成、语法错误和正常取消均清理 profile。系统崩溃或被强制终止时清理不是事务性的，可能留下不含源文件副本的空 profile；源代码只经管道传入，不写入 profile。

原生探针曾验证私有目录可写、外部合成文件读取被拒绝及网络连接返回 EACCES。该探针未提交为可供模型调用的执行后端；它不替代未来完整项目命令的权限、隔离工作副本、资源边界和逐次审批验证。未安装、启动 Docker 或 WSL，没有管理员或虚拟机配置操作。

## 验证

复用现有测试框架：Runtime 覆盖工具可用性、原生 Harness 参数校验、授权撤销、隐藏 / 越界 / 链接 / 超限文件和后端缺失时拒绝执行；同一用例可带真实桌面 helper 路径再次运行，验证合法 / 非法语法与内容哈希。Rust 在真实 AppContainer 中验证 module / commonjs、语法错误、输入限制及合法 throw 语句不会执行。页面验证进度、诊断、纯文本、深浅色和窄窗。额外通过真实桌面 helper 检查取消、父管道关闭和 profile 清理，不使用付费模型或正式会话作为测试数据。

runtime:typecheck、109 项 Runtime、76 项页面测试、build、cargo fmt --check、12 项 Rust 回归全部通过，无失败或跳过。真实桌面 helper 路径下另跑同一 Runtime 用例通过，确认工具由原生 Harness 调用后返回合法 / 非法语法与正确内容哈希；真实 helper 额外验证立即取消、运行中取消、父输入管道关闭及对应 profile 清理。开发桌面已由现有 pnpm tauri dev 自动重建并启动，日志确认 Node DurableHost / JSONL 服务正常；没有调用付费模型，未把正式 SQLite 或用户会话作为测试数据。

## 后续

继续完善 Agent 的项目验证能力。完整项目命令另做最小闭环，需要命令审批、独立工作副本、输出和资源限制，再把变更交回已有文件提案；不因本轮隔离检查通过就开放任意终端。

参考：[Microsoft AppContainer 启动与权限](https://learn.microsoft.com/en-us/windows/win32/secauthz/implementing-an-appcontainer)、[进程创建标志](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags)、[AppContainer 隔离](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)。
