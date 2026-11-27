# @local/dsh-better-view · Antigravity 文档与工作流预览增强

以 `dsh-better-sidebar`（`>=0.32.1`）为前置，将 Google Antigravity 风格的 Markdown、Artifact、Workflow、Skill 与 Rule 文档预览体验带入 DSH。

## 核心特性

- **Antigravity 排版与富组件**：浅色/深色自适应，支持 GFM 五色提示块（`[!NOTE]` 等）、`[NEW]` / `[MODIFY]` / `[DELETE]` 动作徽章、```` ```carousel ````（`<!-- slide -->` 分页幻灯片）、按需分包加载的沙箱 Mermaid 图表与内嵌字体 KaTeX 公式、可折叠浮动目录大纲。
- **Agent 体系文档专属卡片**：自动识别 Workflow（`.agent(s)/workflows/*.md`，含 `// turbo` 与 `// turbo-all` 步骤徽章）、Skill（`SKILL.md` 及同级 `scripts/`、`references/` 附属目录统计）、Rule（`AGENTS.md` / `GEMINI.md` / `rules/*.md`），支持一键插入斜杠命令或引用文档到输入框。
- **双模编辑联动与划选/逐块批注**：无缝委托复用 Better Sidebar 原生 CodeMirror 6 编辑器实现「预览 ↔ 编辑」与 `Ctrl+S` 保存（支持 `#L行号` 跳转定位）；预览态支持划选片段一键生成引用 Chip 或收集多条行级批注汇总填入输入框。
