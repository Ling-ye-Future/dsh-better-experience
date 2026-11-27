# @local/dsh-grill-me · Plan + Grill-Me 协作模式增强

将 Antigravity 的 `/grill-me`（先检索代码确认事实、沿设计决策树单题递进提问、推荐项置顶标注 `(Recommended)`）原生移植到 DSH，并在会话输入框右下角提供 `[⚡ Plan+Grill | Plan | Grill]` 组合胶囊控件。

## 核心特性

- **一键双开 `/plan` + `/grill-me`**：绕过 DSH 单条消息仅识别首个斜杠命令的限制，点击 `⚡ Plan+Grill` 即可无损同时激活计划模式与深度澄清访谈模式（不改动输入框草稿、不拍平 `@文件` 引用 Chip、不产生冗余聊天消息）。
- **独立子开关与斜杠命令**：支持单独点击 `Plan` 或 `Grill` 切换，同时注册全局 `/grill-me [off|message]` 命令（兼容附件与首条消息直接发送）。
- **智能随计划审批退出**：当联合模式下计划经 `exit_plan_mode` 获批（`Approve`）或执行 `/plan off` 退出时，自动同步关闭 `Grill-Me`，确保实施阶段不再追问。
