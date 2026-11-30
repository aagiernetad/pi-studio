# 隔离 Python 文件语法检查

日期：2026-11-30。基于 7294ac1，修改前重新阅读 ADR-0001。沿用同一个 workspace_check 工具，为 Python 项目补齐“读取 / 批准写入 → 检查语法 → 根据诊断修正”的闭环。

- 新增 .py 支持，不新增工具名、IPC、Rust 命令或页面设置。Python 在普通 Runtime 中也可检查，JavaScript 仍要求 Windows 桌面原生检查后端，缺失时拒绝执行。工具仍以当前 Conversation 的目录授权为前提，继续拒绝隐藏、链接、越界、非 UTF-8 和超过 64 KiB 的文件；检查前后核对内容和授权，返回相同格式的诊断及 SHA-256。
- 从已有 Python 工具中提取相同的进程执行函数，计算和检查都复用 python-runner.mjs、WASM / WASI 和共享并发名额。没有第二套解释器、沙箱或调度器。原计算输入仍限 16000 字符；文件检查由授权读取的 64 KiB 上限约束，二者输入用途不同。
- 文件内容以 Base64 作为数据传入固定包装代码，只调用 compile(..., "exec", dont_inherit=True)，不调用 exec / eval，不执行被检查脚本。解释器文件系统仍只含内存标准库，不挂载项目；不读取宿主环境，不运行宿主 Python，不安装依赖，不写 .pyc。沿用 3 秒期限、256 MiB WASM 内存、独立子进程及取消 / 退出后释放名额。
- SyntaxError 转换为行、列、源代码片段和诊断，最多保留 4096 字节；SyntaxWarning 不作为语法失败，也不会混入结构化结果。异常退出、资源限制或无效结果仍失败，不伪装成语法错误。检查使用当前 CPython 3.11.3，只说明该版本能否编译文件，不代表依赖、测试、类型检查或新版 Python 兼容性通过。
- 页面继续使用已实现的检查进度、纯文本结果和原始详情，不添加重复标签。新功能加载于下次 Runtime 启动；本轮仅改 Node 代码，未主动重启正在打开的桌面，保留其内存草稿。

## 验证

扩充已有原生 Harness 用例，实际检查 BOM / 中文 / 合法 raise / SyntaxWarning、非法语法、64 KiB 边界及内容哈希；现有资源用例增加并发名额、取消和恢复验证。继续使用临时目录和本地模拟服务商，不调用付费模型或读取正式会话数据。

runtime:typecheck、109 项 Runtime、build、cargo fmt --check 和 12 项 Rust 回归全部通过，无失败或跳过。另在真实 Windows 桌面 helper 环境中复用同一 Runtime 用例，确认 JavaScript 与 Python 两条路径均正常。页面组件与上一轮 76 项页面回归覆盖的实现相同，本轮未重复运行或新增同类页面测试。

参考：[Python 3.11 compile 文档](https://docs.python.org/3.11/library/functions.html#compile)。
