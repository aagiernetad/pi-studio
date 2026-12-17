# 固定脚本配置安全重命名

日期：2026-12-17。基于 `465c189`。开始前核对远程、README 与固定脚本配置实现。只新增独立能力增量：允许用户重命名当前目录下已保存的固定脚本配置。配置 id、目录绑定、入口、文件清单、纯文本参数、格式、数量上限、逐次人工审批和隔离执行边界全部保持不可变；没有新增命令、配置导入导出、跨目录共享或任意脚本编辑。

## 实际功能

- 新增 Runtime 命令 `conversation.workspace.command.profile.rename` 与对应 Tauri 转发命令。
- `renameScriptProfile` 在 Durable 文档内原子完成：
  - 配置必须存在且属于当前已选择目录，否则返回 `WORKSPACE_PROFILE_NOT_FOUND`；未选择目录返回 `WORKSPACE_CHANGED`。
  - 名称仍限 1～40 个字符并拒绝控制字符；同目录内按大小写不敏感去重，冲突返回 `WORKSPACE_PROFILE_EXISTS`。
  - 重命名只更新名称并保留原配置 id；入口、文件、参数和格式不能通过该命令修改。
- 前端在已选择固定配置时显示“重命名”输入框与“重命名配置”按钮；名称未变化或为空时按钮禁用。重命名成功后保留当前选择，并立即更新本地状态；失败显示既有错误文案。
- 已提交消息保存的是当时的完整配置快照。待审批期间重命名会被视为配置内容变化，后续批准由固定配置工具再次核对并以 `WORKSPACE_PROFILE_NOT_FOUND` 阻止执行；不会用旧名称或旧快照静默运行。
- 删除未知配置后重命名同样返回 `WORKSPACE_PROFILE_NOT_FOUND`。重命名不是版本机制，不改变历史消息、审批记录或已保存输出。

## 边界与未实现

当前仅支持安全重命名，不支持在线修改固定配置的入口、文件清单、参数或格式；需要改变运行内容时，应删除旧配置并从新的脚本审批重新保存。固定配置仍不是命令模板、Shell 别名、依赖构建配置或可共享预设。

## 验证

- 扩展 runtime 测试 `fixed script profiles persist per directory and every selected run still needs fresh approval`：
  - 第二个配置尝试重命名为已有名称时返回 `WORKSPACE_PROFILE_EXISTS`；
  - 主配置成功重命名为“日报生成”，状态保留同一 id、入口、参数、格式与文件数；
  - 重命名后的固定配置审批显示新名称；
  - 删除后的配置重命名返回 `WORKSPACE_PROFILE_NOT_FOUND`。
- 扩展页面测试：选择固定配置后输入新名称并点击“重命名配置”，断言提交 `{conversationId, profileId, name}`，选项文本更新且当前选择不丢失；随后删除配置仍按原 id 调用。
- 复跑验证：`pnpm run runtime:typecheck`、前端 `tsc`、定向 runtime 测试、定向页面测试、`pnpm run build`、`cargo fmt --check` 与 `cargo test --locked` 通过；完整 164 项 Runtime 测试与 98 项页面测试通过，无失败、取消或跳过。没有调用付费模型或读取正式会话数据库。
