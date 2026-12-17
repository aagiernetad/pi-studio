# 按目录保存固定脚本配置

日期：2026-12-17。基于 `0769426`。开始前核对远程、README 与项目脚本 / 单次审批实现。只新增独立能力增量：用户可在批准一次项目脚本时，把该脚本的固定入口、文件清单、纯文本参数与模块格式保存为当前目录的脚本配置；之后发送消息时显式选择一个配置，助手才能通过 `workspace_run_script_profile` 请求运行该固定选择。没有新增 Shell、npm、依赖安装、项目 `package.json` 读取、任意命令、Docker 后端、数据库集合、IPC 暴露路径或 Agent Loop；逐次人工审批、快照捕获、授权检查和隔离 runner 全部保留。

## 实际功能

- 新增 `runtime/src/durable/script-profiles.ts`，以会话级 Durable 文档 `studio.script-profiles` 保存固定脚本配置：
  - 每个配置含不可变 `id`、1～40 字符名称、目录键、文件清单、入口、参数与格式；目录键是当前工作区根路径规范化后的 SHA-256，不把绝对路径写入文档。
  - 配置复用 `runSelection` 的既有边界：1～12 个 JS / TS / JSON 文件，入口属于文件清单且不是 `.test`，不选择 `package.json`，最多 8 个纯文本参数；配置只保存选择，不保存捕获源码或哈希。
  - 每个目录最多 8 个配置，名称按大小写不敏感去重；删除未知或其他目录配置返回 `WORKSPACE_PROFILE_NOT_FOUND`。
- `runtime/src/handlers/workspace.ts` 增加当前目录键和审批 `profileName`；固定配置运行的审批条会显示配置名称。审批仍是进程内一次性状态，不持久化批准结果。
- `conversation.workspace.command.decide` 在批准参数中新增可选 `saveProfileName`。前端勾选“保存为固定脚本配置”并输入名称后，Runtime 先校验目录、重复名称和数量上限；保存失败不会作出审批决定，保存成功后才批准该次执行。拒绝时不能保存配置。
- `conversation.chat.status` 返回当前目录的 `scriptProfiles` 摘要（id、名称、入口、参数、格式、文件数）；新增 `conversation.workspace.command.profile.delete` 删除配置，Tauri 侧仅增加对应 Runtime 转发命令。
- `conversation.chat.submit` 新增可选 `scriptProfileId`，仅允许与 `projectCommands` 和当前目录授权同时提交。提交时 Runtime 从本地配置文档读取该 id，校验属于当前目录后，把完整配置快照写入本条 `studio.chat-input` 元数据；未知发送重试只比较同一个配置 id，后续删除配置不会伪造或改变已提交请求。
- 新增主助手工具 `workspace_run_script_profile`：
  - 参数只有当前 `grantId`；模型不能提供入口、文件、参数、格式、配置名称或任意命令。
  - 工具只允许使用本条消息显式选择的配置，并核对配置仍属于当前目录且内容与提交时一致。
  - 每次执行都重新捕获配置指定的当前文件快照，然后等待新的单次人工审批；审批窗口展示配置名、入口、参数、捕获源码和文件哈希。一次批准只覆盖本次执行。
  - 执行前、执行后都再次核对配置仍存在且未变化；待审批期间删除配置会以 `WORKSPACE_PROFILE_NOT_FOUND` 阻止执行，已批准的其他调用也不能复用。
  - 输出仍包含真实退出码、合并输出、截断标记和每个捕获文件 SHA-256，并附配置 id / 名称；页面显示为“固定脚本配置「名称」已退出”。
- 前端在启用“项目脚本”后显示“固定配置”选择框和“删除配置”按钮；配置选择只随本条消息提交，未知发送重试保留原选择。脚本审批弹窗新增保存复选框与配置名称输入，说明配置不保存源码、不免除后续审批、每目录最多 8 个。批准按钮在勾选保存但未填写名称时保持禁用。
- 保持普通 `workspace_run_script` 不变：没有固定配置时助手仍可显式选择入口与文件；选择了固定配置的消息同时保留原工具，但新增工具只能运行该固定选择。

## 边界与未实现

固定脚本配置不是命令模板、Shell 别名或依赖构建配置；不能保存环境变量、工作目录、任意可执行文件、npm / pnpm 脚本、包管理命令、网络访问或写权限。配置按当前目录保存，但不向未授权会话提供访问；每条消息仍需勾选“项目脚本”并绑定当前目录授权，每次执行仍需人工批准。配置文档只存在本地应用数据中，删除配置不删除历史消息里的运行结果。当前不支持编辑配置、导入导出配置或跨目录共享配置；需要修改时删除后从新的审批重新保存。

## 验证

- 新增 runtime 测试 `fixed script profiles persist per directory and every selected run still needs fresh approval`：
  - 正常脚本批准后保存配置并返回名称、入口与文件数；状态显示同一配置。
  - 选择配置提交后，模型只能调用 `workspace_run_script_profile`，审批显示配置名称、固定入口和参数；批准才执行一次，输出附配置 id / 名称与真实快照哈希。
  - 同名保存返回 `WORKSPACE_PROFILE_EXISTS`，审批保持待处理，可用无保存字段的同一次决定继续批准。
  - 重启 Runtime 后重新打开同一目录并授权，配置仍可列出并运行，但每次仍有新的人工审批。
  - 待审批期间删除配置，批准不会执行脚本，工具返回 `WORKSPACE_PROFILE_NOT_FOUND`，状态不再显示配置；删除后的新提交返回 `WORKSPACE_PROFILE_NOT_FOUND`。
- 页面测试覆盖：审批弹窗可勾选保存并填写名称，批准提交 `saveProfileName` 后状态出现配置；“固定配置”选择框只在启用项目脚本后可用，未知发送重试保留同一个 `scriptProfileId`，删除配置调用专用命令并清空选择。
- 最终代码复跑验证：`pnpm run runtime:typecheck`、`pnpm run build`（主包 531.09 kB，仅有既有非阻断体积提示）、164 项 `pnpm run runtime:test`（真实 `src-tauri/target/debug/pi-studio.exe` helper）、`cargo fmt --check`、17 项 `cargo test --locked` 与 98 项 `pnpm run ui:test` 全部通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
