# Better LaTeX · LaTeX 工作台

`@local/dsh-better-latex` 是面向 **DeepSeek Harness (DSH)** + `dsh-better-sidebar` 的极简 Overleaf 风格 LaTeX 工作台插件，可随 `@local/dsh-better-experience` 聚合套件一键挂载，也可作为独立子包安装（自动识别并防冲突旧独立包 `dsh-better-latex`）。

## 核心能力

- **三栏 LaTeX 工作台（`better-latex:workbench`）**
  - **多配方编译与队列**：自动探测根 `.tex`（`% !TEX root`、`\documentclass`、`\input`/`\include` 依赖图）或手动锁定；内置 `latexmk`（`xelatex` / `pdflatex` / `lualatex`）、多步 `bibtex`/`biber`、`tectonic` 配方；支持清理辅助文件与 `texcount` 字数统计。
  - **多文件结构大纲**：跨子文件聚合 `\part`..`\subsubsection`、图表与 `% TODO` 导航。
  - **诊断与一键修错**：解析 `.log`、`.blg` 与 `chktex` 静态检查结果，点击跳行或一键送入主会话输入框请 Agent 修复。
  - **数学符号面板与文献检索**：常用希腊字母、算子、关系符、环境模板与 `.bib` 文献库实时检索插入。
- **CodeMirror 6 `.tex` / `.bib` 编辑器（`better-latex:tex-editor`）**
  - 智能补全 `\cite{}`、`\ref{}` / `\eqref{}`、`\begin{}`（自动闭合 `\end{}`）、`\input{}`、常用命令与工作区 `\newcommand`。
  - 悬停预览：KaTeX 数学公式渲染、BibTeX 文献卡片、`\ref{}` 定义上下文预览。
  - 支持外部改稿（如 DSH Agent 修改源码）后静默热重载未脏标签页，存在本地未保存修改时安全提示重载。
- **SyncTeX PDF.js 预览器（`better-latex:pdf-viewer`）**
  - 双缓冲离屏渲染热重载无白屏闪烁，精确保持缩放与滚动位置。
  - 双向 SyncTeX 定位（`Ctrl/Cmd+Alt+J` 正向定位，`Ctrl/Cmd+Click` 反向跳回 `.tex` 源码），支持夜间纸张反色与选中文本引用到对话。
  - **非 LaTeX 仓库零多余开销**：无 `.tex/.ltx` 文件的普通仓库打开 PDF 仍享有增强阅读与引用能力，但不会启动全仓递归文件监听或多余 SSE，并自动隐藏 SyncTeX 提示。
- **DSH Agent 协同与默认安全边界**
  - 提供 `latex_build` 与 `latex_diagnostics` Agent 工具。
  - 宿主路由严格通过 DSH `sessionId` 解析工作区目录；校验 `outDir` 必须位于工作区内；默认拦截 `-shell-escape`（需开启 `allowShellEscape`）；对 `.vscode/settings.json` 自定义 tool `command` 仅默认放行标准 TeX 工具链白名单（非标准可执行文件需显式开启 `allowCustomTools`）。

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 保存文件（触发自动编译） | `Ctrl/Cmd + S` |
| 编译 LaTeX 工程 | `Ctrl/Cmd + Alt + B` |
| 分栏打开编译后的 PDF | `Ctrl/Cmd + Alt + V` |
| SyncTeX 正向定位（光标 → 工作台内的 PDF） | `Ctrl/Cmd + Alt + J` 或 `Alt + 双击` |
| PDF 局部缩放（独立预览和工作台内预览均可用） | 在 PDF 阅读区 `Ctrl + 滚轮` |
| SyncTeX 反向定位（PDF → 源码行） | 在 PDF 页面 `Ctrl/Cmd + 点击` |

## 开发与预览

在仓库根目录执行：

```bash
npm install
npm run build:latex
npm run test:unit
```

启动独立交互式预览页（内置双子项目示例与亮/暗主题切换）：

```bash
npm --workspace @local/dsh-better-latex run preview
```

## 许可证

[MIT](./LICENSE)
