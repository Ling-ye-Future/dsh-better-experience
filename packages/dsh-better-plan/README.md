# Better Plan · 计划预览与批注

在 Better Sidebar 中把 DeepSeek Harness（DSH）的待审计划显示为可读文档。可批注代码、图表和表格，也可带批注请 Agent 继续规划；批准、拒绝等决定仍走 DSH 原生计划卡片。

[English summary](#english-summary)

## 依赖与安装

在同一 Profile 启用 [Better Sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)，再安装 `dsh-better-plan-<版本>.tgz`，或直接使用已包含本模块的聚合套件。版本取自[包清单](./package.json)，安装入口见[仓库指南（源码仓库）](../../README.md#安装)。

当前构建接受 Better Sidebar `0.32.1` 及之后的正式版，并要求它提供 `fileIcon` 和 `openFile`。已记录的实测组合是 DSH `0.2.2-rc.5` 和 Better Sidebar `0.32.1`；包清单中的 DSH 兼容范围不是逐版测试结果。依赖不满足、禁用或移除本插件时，使用 DSH 原生预览，计划记录不受影响。独立项目的 [v0.1.15 发布记录](https://github.com/Ling-ye-Future/dsh-better-plan/releases/tag/v0.1.15)仅供追溯历史。

## 第一次使用

1. 发送 `/plan`，请 Agent 起草并提交待审计划；在原生卡片点「查看完整计划」。
2. 划选同一段落、列表项、标题、代码块或表格单元格中的文字，再点「添加批注」。也可从置顶栏选择整块目标，或用段落旁的「+」批注整段；无需使用鼠标划选。
3. 点「带批注继续规划」才会发送批注；刷新不会保留未发送的草稿。满意时回到原生卡片审批。批注不会自动批准或改写当前计划。

## 预览与使用边界

- 支持 GFM 提示块、`[NEW]` 等动作徽章及带高亮、复制和换行切换的代码块。`flow-diagram` 交互式自动绕障流程图、Mermaid 和 KaTeX 按需加载；图表可切换源码、图形和弹窗缩放（`flow-diagram` 节点还支持工作区源码行跳转），渲染失败保留源码。Mermaid 在沙箱中渲染，显示前净化 SVG。
- `ui-preview` 声明式预览在计划与聊天里是同一个块：同一份 JSON 规格、同一套样式、同样的版本号和放大对话框，作用只是显示，不会启动它描述的界面。聊天侧通过宿主的 `conversation.chat.markdown.fence` hoc 槽接入（`entryKey` 为小写围栏语言），只认领 `ui-preview` 与 `flow-diagram` 两种语言。

  ```ui-preview
  { "id": "checkpoints", "version": "v2", "title": "主会话检查点",
    "items": [{ "label": "发送记录 · 定时巡检", "value": "3", "badge": "静默注入", "tone": "warning", "selected": true },
              { "label": "定位到会话" }] }
  ```

  预览块沿用代码块的批注锚点，因此在计划里可以照常整块批注和定位，只是批注目标会显示为「代码块」；把它单独作为一种批注目标需要在共享包里新增类型，不在本包范围内。

  字段：`id`（必填，字母数字与 `._-`，最多 64）区分稿件，`version`（必填，最多 24）标出用户选定的那一版，`items`（必填，1–12 条）每项至少要有 `label`，可加 `value`、`badge` 与 `tone`（`neutral`/`info`/`success`/`warning`/`error`）。`title`、`note`、`layout`（`rows`/`grid`）和 `maxRows`（默认 4，最多 8）只影响显示；画布按行数封顶并自己滚动，不随文档变长。超出范围或解析失败时只在本地降级成「已显示源码」，不影响整篇计划；聊天流式输出期间保持普通代码块，不会闪出错误提示。计划正文里写用户选定的完整规格，聊天里按 `id` 和 `version` 讨论同一稿。
- 普通会话可跳到当前工作区里的相对路径或绝对路径，支持 `#L1-L5`。需要启用 Better Sidebar 编辑器；临时和子代理预览不提供文件跳转，工作区外路径不打开。插件不把正文写入工作区，也不自动加载正文图片。
- `planGuidance` 默认开启，按任务复杂度提供计划结构提示；`customGuidance` 可追加不超过 4000 字符的团队约定。仅在计划模式且宿主提供非空 `plan:policy` 时注入；关闭不会影响预览和批注。
- 要看的是工作区里已有的文件，而不是待审批的计划，使用 [Better View（源码仓库）](../dsh-better-view/README.md)。

## 开发与验证

从仓库根目录安装依赖后，在本包目录运行 `npm run build` 和 `npm test`。桌面验收可分别检查待审计划、批注回传、原生审批和无侧栏依赖时的回退。

新增的自动化覆盖在 `test/plan-enhancements.test.mjs`：`ui-preview` 规格的必填字段、范围上限、未知枚举回退与本地降级；放大对话框的打开、缩放读数、重置与关闭。聊天侧注册两个具名围栏层（`ui-preview` 与 `flow-diagram`），测试用同一份 `lib/client.js` 验证它们与计划正文渲染出同一个卡片、只按需加载一次 `client.flow.js`、流式期间保持普通代码块、其它语言不受影响。聊天侧不依赖 Better Sidebar：侧栏不可用时计划预览回退到原生控件，围栏层照常工作。

## 许可与致谢

[MIT](./LICENSE)。第三方许可清单由[包构建脚本（源码仓库）](./scripts/build.mjs)生成，随归档分发，解包后见 `lib/THIRD-PARTY-NOTICES.txt`。文档布局参考 [Google Antigravity 示例](https://codelabs.developers.google.com/static/getting-started-google-antigravity/img/e5f7bdf6da2674d8.png)。

## English summary

Better Plan opens native DSH plans as sidebar documents, with Mermaid, KaTeX, code highlighting, workspace file links, and explicit annotation submission. A declarative `ui-preview` fence renders one JSON draft — id, version, title, a bounded canvas, zoom — identically in the reviewed plan and in Chat, where it registers as the `ui-preview` layer of the host's `conversation.chat.markdown.fence` slot and never starts the UI it describes. Enable Better Sidebar 0.32.1 or later (stable, with the required APIs), install the matching workspace archive, and use **View full plan** on a native plan card. Approval stays in DSH; the recorded test setup is DSH 0.2.2-rc.5 with Better Sidebar 0.32.1.
