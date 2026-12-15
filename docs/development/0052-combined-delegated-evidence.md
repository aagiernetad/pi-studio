# 组合委派文件、测试与技能快照

日期：2026-12-15。基于 `dcf17b3`。开始前确认工作区与远程同步、已阅读 ADR-0001、0050 / 0051 开发记录及现有分析助手、技能读取、快照测试、Durable Host 与页面代码；本轮不修改 Rust，也不触碰未跟踪的本地约束 / 交接文件。

## 实际功能

此前 `agent_analyze` 的 `files`、`test`、`skill` 三种证据模式互斥，限制了受限 Worker 的能力：无法同时提供文件与项目技能规范，也无法让子助手按项目技能说明运行一组固定测试。现在 `skill` 快照可以与 `files` 或 `test` 同时交付，也可以单独使用；`files` 与 `test` 仍不能混用，避免同时在一次委派中携带两类较大的证据集合。`grantId` 仍与证据选择配对，`files` 最多 4 个文件、任务与文件正文合计 16 KiB，`test` 最多 12 个文件 / 3 个测试入口、合计 128 KiB，`skill` 最多 8 份文档、每份 16 KiB，分别沿用原有限制。

组合委派时子助手只获得本次证据所需的固定工具：文件 + 技能只有 `snapshot_skill`；测试 + 技能同时有 `snapshot_test` 与 `snapshot_skill`；计算仍由独立的 `analysisCompute` 选择加入。子助手继续最多三轮模型请求（含最终回答），不获得目录浏览、文件修改、项目命令、网络或继续委派权限。技能正文仍只在子会话的 `studio.analysis-skills` Entry 中，模型自动得到清单与 SHA-256 并按需读取；测试正文只供固定隔离执行器使用，模型只收到测试清单与执行结果；文件正文沿用原文件快照消息。结果同时返回对应的 `files`、`testing`、`skills` 与执行记录，页面“委派测试与技能”折叠可同时查看测试和技能快照，结果区按纯文本显示各自捕获版本与哈希。

## 授权、组合条目与恢复

证据仍要求 analysis 开启并匹配本输入目录 grant。`test` 另需本条输入的 analysisTests / analysisTestGrantId，`skill` 另需 projectSkills / skillGrantId；组合请求必须分别满足对应授权，缺少任一项在创建子会话前拒绝。主助手的隔离测试或项目技能开关不能代替子助手授权。提交时仍沿用原 requestId 去重与权限冲突检查，改变任一 consent 会产生冲突。

修复了组合时多个子会话初始 Entry 的上下文链问题：第一个追加的快照 Entry 使用 `head: "self"`，后续快照 Entry 不再重置上下文，而是接在当前上下文之后；因此文件正文、测试清单和技能清单都进入子会话模型请求。`analysis-tests` 与 `analysis-skills` 扩展改为在前四条 Entry 中查找各自的 `studio.analysis-*` 记录，而不是只看第一条，恢复时 `agent_analyze` 也从同一初始范围分别解析文件、测试与技能快照，兼容此前单模式子会话。

沿用既有不可变 Entry、原生所有权与恢复机制，没有新增数据库、工具、持久化管理器、Agent Loop、Scheduler、IPC 命令或依赖。撤销目录授权或修改 / 删除源文件后，新委派被阻止；已交付组合快照在恢复时继续使用原始内容，已保存的技能读取和测试结果不重复执行，未保存的固定测试仍按 Durable safe replay 语义处理。子会话模型用量仍归原生账本，不重复计入父级工具用量。

## 验证

- 新增原生 Harness 集成覆盖 `files + skill`：子助手只获得 `snapshot_skill`，文件正文进入初始消息而技能正文按需读取，未选技能与宿主路径不泄露；撤销并修改两个源文件后重启，原文件与技能快照仍同时返回，已保存的读取结果不重复，符合原 requestId 去重与权限冲突。
- 新增原生 Harness 集成覆盖 `test + skill`：验证 `files` 与 `test` 仍互斥、缺少测试或技能 consent 分别返回 `WORKSPACE_TEST_NOT_ENABLED` / `SKILLS_NOT_ENABLED`、无隔离环境返回 `CHECK_UNAVAILABLE` 且不创建子会话；在可用 helper 分支中验证两个固定工具、正文不自动注入模型、技能加载与固定测试执行、撤销修改后的恢复与结果哈希 / 退出码 / 原始条目保留。
- 扩展已有页面回归覆盖组合委派折叠标签、测试与技能快照捕获版本、执行记录、纯文本转义及深浅 / 390px 窄窗；没有新增重复测试文件。
- `pnpm run runtime:typecheck`、145 项 `pnpm run runtime:test`、`pnpm run build`（主包 508.72 kB，保留既有非阻断体积提示）、93 项 `pnpm run ui:test` 通过，无失败、取消或跳过。Runtime 全量使用临时目录 / SQLite、模拟服务商和本地模拟接口；没有调用付费模型或读取正式会话数据库。
- 真实 Windows 隔离 helper 与 Rust 工具链在当前环境不可用，helper 相关既有用例按不可用分支执行。组合 `test + skill` 的完整执行分支另外使用仓库外的临时假 helper 可执行文件本地跑通一次，仅用于验证 Node 侧组合编排、工具结果与恢复；假 helper 不执行真实 OS 隔离或 node:test，不计为真实隔离验收。未修改 Rust，不重复执行 Rust 检查；未启动或重启桌面进程，Node 后端需下次桌面重启加载。

后续仍需推进受控项目执行、带依赖的构建、完整 Router / Worker 与任务领域；本轮只扩展受限分析 Worker 的证据组合，不将组合快照等同于可自主构建或修改项目的完整开发 Worker。
