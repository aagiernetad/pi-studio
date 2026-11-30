# 撤回额外的 Python 文件语法检查

日期：2026-11-30。用户澄清，之前询问的是 Pi Studio 项目开发是否需要使用 Python，并未要求增加 Python 文件语法检查。该功能源于需求误解，因此撤回 2fbe491 中新增的工具能力及相关提取，恢复到 7294ac1 已验证的实现，不重写已推送历史。

当前主技术栈为 TypeScript / React、Rust 和 Node.js，常规开发不需要系统 Python。既有 WASM Python 计算工具属于可选产品能力，本轮保持不变；它与使用 Python 开发 Pi Studio 是两回事。后续按 Agent 核心流程推进，不因语言名称而追加功能或运行依赖。

业务代码与 7294ac1 完全一致，README 说明开发栈与可选计算能力的区别。本轮未修改 React、Rust、依赖、数据库或正式会话数据，不新增测试框架和重复用例。runtime:typecheck、109 项 Runtime 和 build 全部通过，无失败或跳过。
