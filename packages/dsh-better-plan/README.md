# DSH Better Plan · 计划预览增强

用 Better Sidebar 把 DeepSeek Harness（DSH）的原生计划显示成右栏文档，支持 Mermaid、公式和工作区文件跳转。待审时可批注段落、标题、代码、图表、表格和公式，审批仍使用 DSH 原生卡片。

[English summary](#english-summary)

## 快速开始

预览需要已启用的 [Better Sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)。当前源码构建接受 Better Sidebar `0.32.1` 或更高的正式版，且要求提供 `fileIcon` 和 `openFile` 接口。以下安装示例使用已发布的 `v0.1.10`，该版仍只接受 Better Sidebar `0.32.1`。

已记录的实测组合为 DSH `0.2.2-rc.5` 与 Better Sidebar `0.32.1`。DSH 清单范围 `>=0.2.2-rc.5 <0.3.0-0` 不代表整个范围都已实测。

1. 从 [v0.1.10 发布页](https://github.com/Ling-ye-Future/dsh-better-plan/releases/tag/v0.1.10) 下载 `dsh-better-plan-0.1.10.tgz`，核对 SHA-256 后解压。
2. 打开 **插件 → 添加插件**，选择解压后的 `package/` 目录并启用 **计划预览增强**。无需构建。
3. 输入 `/plan` 并请代理拟定计划。点击待审卡片的 **查看完整计划**，右栏应显示计划文档；若包含 Mermaid 图表，可在 **图形** 和 **源码** 间切换。


```powershell
dsh plugin --profile desktop add "github:Ling-ye-Future/dsh-better-plan#v0.1.10"
```

禁用或移除 **计划预览增强** 即可回到原生预览，不影响计划记录。缺少匹配的 Better Sidebar 时也会使用原生预览。

## 文档预览

- **排版与代码**：适配浅色和深色主题，支持 GFM 提示块与 `[NEW]`、`[MODIFY]`、`[DELETE]`、`[RENAME]`、`[MOVE]` 行首动作徽章；代码块支持语言标签、语法高亮、复制和换行切换。
- **图表与公式**：从当前源码构建时，KaTeX 和 Mermaid 分别按需加载；普通 Markdown 不加载这两个模块，加载失败时保留源码。KaTeX 使用内嵌字体渲染行内 `$…$`、块级 `$$…$$` 和 `math` 代码块。Mermaid 支持 `mermaid`、`mermaidjs` 和 `mmd` 代码块，图表在沙箱中渲染、展示前净化 SVG，可切换源码或弹窗缩放；渲染失败时显示源码。
- **文件跳转**：普通会话计划可在 Better Sidebar 中打开当前会话工作区内的文件。支持相对路径、绝对路径、`file://` 和 `#L1-L5` 行范围；工作区外的路径不打开，临时和子代理预览不提供文件跳转。打开文件需要启用 Better Sidebar 的编辑器。插件不会把计划正文写入工作区，也不会自动加载正文图片。
- **计划批注**：划选同一段落、列表项、标题、代码块或单元格内的文字后，可用选区旁或置顶栏的「添加批注」。键盘和触屏也可直接使用置顶的「添加批注」；没有有效选区时，它会列出整块目标，表格可选整张或单个单元格。悬停在段落、列表项或标题上，点击右侧「+」可直接批注整块。完成后用「带批注继续规划」显式提交，刷新不会保留未发送的草稿。

## 计划结构引导

| 插件设置 | 默认值 | 作用 |
| --- | --- | --- |
| `planGuidance` | `true` | 简单任务（L0）使用精简结构；多文件、架构或高风险任务（L1/L2）按需列出目标、待确认事项、改动及验证。 |
| `customGuidance` | 空字符串 | 在默认引导后追加团队约定，最多 4000 字符。 |

两项设置均可在运行中调整。只有宿主处于计划模式且提供非空的 `plan:policy` 时才注入引导；关闭 `planGuidance` 不影响预览和批注。

## 许可与致谢

本项目采用 [MIT 许可证](<./LICENSE>)。随构建产物分发的依赖见[第三方许可清单](<./lib/THIRD-PARTY-NOTICES.txt>)。文档布局参考 [Google Antigravity 官方示例](https://codelabs.developers.google.com/static/getting-started-google-antigravity/img/e5f7bdf6da2674d8.png)。

## English summary

DSH Better Plan adds a document view for native plans in the DSH web interface, with Mermaid, KaTeX, code highlighting, and workspace file links. The current source build requires Better Sidebar to be enabled and accepts `0.32.1` or later (excluding prereleases) if `fileIcon` and `openFile` are available. The published `v0.1.10` below still requires exactly `0.32.1`. The recorded test setup uses DSH `0.2.2-rc.5` with Better Sidebar `0.32.1`.

On Desktop, download and extract the [v0.1.10 release package](https://github.com/Ling-ye-Future/dsh-better-plan/releases/tag/v0.1.10). Under **Plugins → Add plugin**, select the extracted `package/` folder and enable **Better plan preview**. Enter `/plan` and open the full plan from the native card. The plan appears as a document in the right sidebar; approval still uses the native DSH controls.
