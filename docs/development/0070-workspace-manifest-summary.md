# 项目清单依赖摘要

日期：2026-12-17。基于 `a0e6eca`。开始前核对远程、README、目录授权、搜索、固定脚本配置与受控脚本边界。只新增独立能力增量：已授权目录中的助手可读取 `package.json` 并返回有界依赖 / 构建清单摘要。没有新增依赖安装、npm / pnpm 脚本、Shell、任意命令、项目构建、`node_modules` 读取或自动执行能力；逐次人工审批和隔离执行边界保持不变。

## 实际功能

- 新增模型工具 `workspace_manifest`，参数仅 `{grantId}`。
- Runtime 使用既有 `captureWorkspaceFiles` 读取当前授权目录根部的 `package.json`，单文件仍限 64 KiB，并在交付摘要前复核读取期间未变化。
- 工具只返回：
  - 包名、版本、`packageManager`；
  - `private` / workspaces 标志；
  - npm script 名称（最多 32 个）与脚本总数；
  - dependencies、devDependencies、peerDependencies、optionalDependencies 的数量；
  - `package.json` 的路径、大小和 SHA-256。
- 工具明确不返回脚本命令、依赖版本、包描述或其他字段；不会读取 `node_modules`、安装依赖、执行脚本、运行构建或判断项目可构建。
- `package.json` 缺失或读取失败返回 `WORKSPACE_MANIFEST_UNAVAILABLE`；JSON 无效或不是对象返回 `WORKSPACE_MANIFEST_INVALID`。
- 页面把工具调用显示为“项目清单 · package.json”，结果以纯文本显示名称、版本、包管理器、脚本名、依赖数量和清单哈希；错误映射为可理解中文，不会渲染 HTML。

## 边界与未实现

这是后续受控依赖构建的只读准备能力，不等于支持带依赖构建。当前仍不能根据 `scripts` 执行命令，不能安装或解析依赖，不能读取 lockfile / `node_modules`，也不能做 TypeScript 类型检查或完整项目验证。摘要进入对话历史及当前模型上下文；目录撤销不删除已交付摘要，但会阻止新的读取。

## 验证

- 新增 runtime 测试 `workspace manifest returns bounded dependency summary without commands, versions, installs or builds`：构造含敏感脚本命令、依赖版本和描述字段的 `package.json`，验证摘要、哈希、大小和各类依赖计数正确，并断言模型请求与工具结果不含这些敏感字段；无效 JSON 返回 `WORKSPACE_MANIFEST_INVALID`，缺失文件返回 `WORKSPACE_MANIFEST_UNAVAILABLE`。
- 扩展页面搜索测试：展示“项目清单”调用、名称版本、包管理器、脚本名、依赖计数与哈希，确认无 HTML 渲染且窄窗检查继续通过。
- 复跑验证：`pnpm run runtime:typecheck`、前端 `tsc`、定向 runtime / 页面测试、`pnpm run build`、`cargo fmt --check` 与 `cargo test --locked` 通过；完整 166 项 Runtime 测试与 99 项页面测试通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
