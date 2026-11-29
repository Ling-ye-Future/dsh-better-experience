# Better View

在 DeepSeek Harness（DSH）的 Better Sidebar 中查看 Markdown 和交互式 HTML。读文档、给 Agent 留批注、切回编辑器，都能在同一侧栏完成。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。先在同一 profile 启用 `dsh-better-sidebar`；聚合套件已声明该依赖。

已取得本地 `.tgz` 时，可在 PowerShell 中执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-view-0.1.3.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

示例从仓库根目录运行，要求 `dsh` 在 PATH 中。归档不在 `dist/` 时使用实际文件路径，`desktop` 替换为你的目标 profile。

## 第一次使用

1. 在 Better Sidebar 中打开工作区的一份 `.md` 文件。
2. 在预览中查看排版、公式或图表；选中文本可将片段引用到输入框，也可以收集多条批注后一起填入。
3. 需要修改时切到编辑视图，使用 Better Sidebar 的编辑器保存。

## 支持的文档与边界

| 文档 | 预览能力 |
| --- | --- |
| `.md`、`.markdown`、`.mdx` | Markdown 排版、目录、GFM 提示块、Mermaid 图表、KaTeX 公式，以及 `carousel` 分页内容。 |
| Workflow、Skill、Rule | 对识别出的工作流、`SKILL.md`、`AGENTS.md` 等文件显示对应信息；可根据文档类型插入命令或引用。 |
| `.html`、`.htm` | 在侧栏显示可交互的本地 HTML，例如架构图，支持放大查看。 |

编辑功能依赖 Better Sidebar 的编辑器已启用。HTML 在允许脚本的沙箱中预览，不是通用网页浏览器；只打开可信来源的交互式文件。

## 许可证

[MIT](./LICENSE)。
