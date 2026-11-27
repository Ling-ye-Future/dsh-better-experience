# @local/dsh-agent-toolkit · Agent 开发工具箱

将 Claude Code、OpenAI Codex 与 Google Antigravity 中最核心而 DSH 尚未内置的四项体验集中移植为统一插件：

- **时光机安全快照（`/checkpoint` & `/rewind`）**：每轮执行前通过临时 `GIT_INDEX_FILE` + `refs/dsh-checkpoints/` 自动去重保存工作区快照（含未跟踪文件、零污染暂存区与提交历史），回滚前自动生成保护备份。
- **结构化代码审查（`/review`）**：一键采集未提交变更、分支对比或指定 Commit 的 Git Diff，启用只读 P0–P2 分级审查并输出可点击跳转行号的链接。
- **项目记忆与经验沉淀（`/init`、`/remember`、`/learn`）**：分层维护根目录 `AGENTS.md` 与 `.agents/rules/*.md`，侧栏可视化增删管理。
- **深度推演自证模式（`/boost`）**：输入框提供极简 `Boost` 胶囊开关，注入多假设推演、反例证伪与实测验证准则。
