# 锁文件只读指纹

日期：2026-12-17。基于 `aa6fbba`。开始前核对远程、README、目录授权、项目清单摘要、构建线索与受控脚本边界。只新增独立能力增量：已授权目录中的助手可对根目录的一个指定锁文件生成只读指纹。没有新增锁文件内容读取、依赖解析 / 安装、npm / pnpm / yarn / bun 命令、Shell、任意命令、项目构建或 `node_modules` 访问；既有审批与隔离执行边界保持不变。

## 实际功能

- `createWorkspace` 新增二进制安全的 `digest` 能力：以只读、非链接方式流式读取授权文件，单文件最多 2 MiB，计算字节数、行数和 SHA-256，并在读取前后复核文件身份，文件变化返回 `WORKSPACE_FILE_CHANGED`。
- 新增模型工具 `workspace_lockfile`，参数仅 `{grantId, path}`；`path` 只能精确选择根目录锁文件名：
  - `package-lock.json`
  - `pnpm-lock.yaml`
  - `yarn.lock`
  - `bun.lock`
  - `bun.lockb`
- 工具返回路径、格式名（npm / pnpm / yarn / bun）、字节数、行数和 SHA-256；不返回锁文件正文、不解析依赖树、不返回包名 / 版本 / 完整性字段。
- 缺失或读取失败返回 `WORKSPACE_LOCKFILE_UNAVAILABLE`，超过 2 MiB 返回 `WORKSPACE_FILE_TOO_LARGE`。
- 页面把工具调用显示为“锁文件指纹 · 文件名”，结果以纯文本显示格式、大小、行数和哈希。

## 边界与未实现

锁文件指纹只标识当时读取到的文件内容，不表示依赖已安装、锁文件完整、依赖树可信或项目可构建。当前仍不能读取锁文件正文、解析依赖版本、检查 `node_modules`、安装依赖或执行构建；它只能作为后续显式人工审批中的只读证据之一。

## 验证

- 扩展 runtime 清单测试：生成超过普通文本读取 64 KiB 上限的 `package-lock.json`，验证 `workspace_lockfile` 返回正确的 npm 格式、102404 字节、行数和 SHA-256；修改文件后指纹变化，删除文件返回 `WORKSPACE_LOCKFILE_UNAVAILABLE`。
- 扩展页面测试：展示“锁文件指纹”调用、npm 格式、大小、行数与哈希，继续保持纯文本和窄窗布局。
- 复跑验证：`pnpm run runtime:typecheck`、前端 `tsc`、定向 runtime / 页面测试、`pnpm run build`、`cargo fmt --check` 与 `cargo test --locked` 通过；完整 166 项 Runtime 测试与 99 项页面测试通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
