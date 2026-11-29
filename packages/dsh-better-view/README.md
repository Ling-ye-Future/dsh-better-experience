# Better View · 工作区文档预览

在 DeepSeek Harness（DSH）的 Better Sidebar 中阅读工作区 Markdown、Skill、Workflow、Rule 与本地 HTML。可以引用片段或给 Agent 留批注；要保存实际文件，仍使用侧栏编辑器。

## 依赖与安装

先在同一 Profile 启用 Better Sidebar，再安装按[包清单](./package.json)版本构建的 `dsh-better-view-<版本>.tgz`。聚合套件已声明侧栏依赖并内嵌本模块，不必重复安装。添加归档与重启方法见[仓库安装指南（源码仓库）](../../README.md#安装)。

## 第一次使用

1. 在 Better Sidebar 打开工作区内的一份 `.md`，切到「预览」。
2. 试着选中文本，将一段引用填入会话输入框；也可以收集多条批注后一起填入，再决定是否发送。
3. 需要改原文件时，切回 Better Sidebar 的编辑视图并保存。预览、引用和批注不会写入源文件。

| 文件 | 可以做什么 |
| --- | --- |
| `.md`、`.markdown`、`.mdx` | 查看目录、GFM 排版和提示块、`flow-diagram` 自动绕障交互流程图、Mermaid、KaTeX、`carousel` 分页；跟随支持的文档与源码行链接。 |
| Workflow、Skill、Rule | 识别相应文档并提供适合该类型的信息和入口，例如插入命令或引用；同时提供 `/flow-diagram` 斜杠命令与内置离线流程图技能。 |
| `.html`、`.htm` | 在侧栏预览本地交互文档（含零外网依赖的离线工作流画布），支持深浅色主题同步与全屏缩放查看。 |

## 使用边界

- HTML 在允许脚本的沙箱中预览，不是通用浏览器；只打开可信来源的交互文件。此处的本地 HTML 与 [SSH 的静态 HTML 预览（源码仓库）](../dsh-better-ssh/README.md#原生预览范围) 不是同一个入口。
- 编辑需要 Better Sidebar 已启用编辑器。DSH 原生待审计划不由 View 接管；使用 [Better Plan（源码仓库）](../dsh-better-plan/README.md) 审阅和反馈。

## 开发与验证

从仓库根目录安装依赖后，在本包目录运行 `npm run build`、`npm test`。桌面验收分别打开 Markdown 与可信的本地 HTML，核对引用、批注和编辑保存的区别。

## 许可

[MIT](./LICENSE)。第三方许可清单由[包构建脚本（源码仓库）](./scripts/build.mjs)生成，随归档分发，解包后见 `lib/THIRD-PARTY-NOTICES.txt`。
