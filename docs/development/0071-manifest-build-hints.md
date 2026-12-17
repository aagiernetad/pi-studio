# 项目清单构建线索

日期：2026-12-17。基于 `8cc5e06`。开始前核对远程、README、目录授权、`workspace_manifest`、固定脚本配置与受控脚本边界。只新增独立能力增量：项目清单摘要额外返回模块格式、Node 版本要求和根目录锁文件名称。没有新增锁文件内容读取、依赖安装、npm / pnpm 脚本、Shell、任意命令、项目构建或 `node_modules` 访问；既有审批与隔离执行边界保持不变。

## 实际功能

- `workspace_manifest` 除原有包名、版本、包管理器、脚本名称、依赖计数和 `package.json` 哈希外，还返回：
  - `type`：仅当为 `module` 或 `commonjs`；
  - `engines.node`：仅当是不超过 128 字节的字符串；
  - `lockfiles`：根目录列表中实际存在的 `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`bun.lockb` 名称。
- 锁文件信息只来自根目录名称列表，不读取锁文件正文、不解析依赖树、不返回锁文件哈希。
- 工具仍不返回脚本命令、依赖版本、包描述或其他字段，不读取 `node_modules`，不安装依赖、执行脚本或构建项目。
- 页面项目清单结果以纯文本显示模块格式、Node 要求和锁文件名称。

## 边界与未实现

这些字段只是后续受控构建审批设计的只读线索，不表示当前环境满足 Node 要求、锁文件完整或项目可构建。当前仍不能解析 lockfile、判断依赖是否已安装、运行 `build` / `test` script、执行包管理器或做完整类型检查。

## 验证

- 扩展 runtime 清单测试：`package.json` 包含 `type` 与 `engines.node`，根目录包含 npm 与 pnpm 锁文件；验证摘要包含模块格式、Node 要求和两个锁文件名称，且仍不泄露脚本命令、依赖版本或描述。
- 扩展页面测试：项目清单结果显示模块格式、Node 要求和锁文件名称，继续保持纯文本与窄窗布局。
- 复跑验证：`pnpm run runtime:typecheck`、前端 `tsc`、定向 runtime / 页面测试、`pnpm run build`、`cargo fmt --check` 与 `cargo test --locked` 通过；完整 166 项 Runtime 测试与 99 项页面测试通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
