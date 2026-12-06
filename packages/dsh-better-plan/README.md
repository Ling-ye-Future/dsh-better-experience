# Better Plan · 澄清访谈与计划预览

在一个插件内打通 DeepSeek Harness（DSH）的「`/grill-me` 决策树澄清访谈 → `/plan` 计划起草 → Better Sidebar 富文档预览与行级批注」全流程；批准、拒绝等决定仍走 DSH 原生计划卡片。

[English summary](#english-summary)

## 依赖与安装

在支持计划模式的 DSH Profile 中安装 `dsh-better-plan-<版本>.tgz`，或直接使用已包含本模块的聚合套件。版本取自[包清单](./package.json)，安装入口见[仓库指南（源码仓库）](../../README.md#安装)。

- **澄清访谈与聊天围栏可独立运行**：`/grill-me`、`P&G` 组合开关以及聊天侧的 `ui-preview` / `flow-diagram` 围栏渲染均**不依赖** Better Sidebar。
- **侧栏计划文档预览按需启用**：在同一 Profile 启用 [Better Sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)（`0.32.1` 及之后的正式版，且提供 `fileIcon` 和 `openFile`）后，待审计划的「查看完整计划」会在右栏以 Antigravity 风格文档打开。已记录的实测组合是 DSH `0.2.2-rc.5` 和 Better Sidebar `0.32.1`。未满足侧栏依赖时，计划预览回退到 DSH 原生预览，`/grill-me` 与聊天围栏照常工作。

## 第一次使用

### 1. 澄清访谈（`/grill-me` 与 `P&G`）
在会话输入框发送 `/grill-me` 或 `/grill-me [需求]` 启动决策树访谈，例如：

```text
/grill-me 梳理导出功能的使用对象、格式和默认行为
```

也可直接点击输入框右侧的组合控件：

| 入口 | 行为 |
| --- | --- |
| `P&G` | 一起开关计划模式和访谈，适合先澄清再起草待审计划。 |
| 菜单 → Plan | 仅切换 DSH 计划模式（`/plan`）。 |
| 菜单 → Grill | 仅切换访谈澄清（`/grill-me`），暂不进入计划模式。 |

- `/grill-me off` 退出访谈；关闭命令不接受附件。
- `enableGrill`（默认 `true`）可总控开关内置访谈；`showComposerCapsule`（默认 `true`）可隐藏独立胶囊（聚合套件启用统一 Hub 时自动让位）。
- `autoExitWithPlan` 默认开启：与 Plan 同时开启时，原生计划获批或 `/plan off` 退出计划模式，访谈也会自动关闭；改为 `false` 可保留访谈。
- `customGrillPrompt`（最多 2000 字符）可追加自定义访谈偏好。
- 访谈规则向 Antigravity `/grill-me` 对齐：先探索代码库再提问、严格每轮单题按依赖决策树推进、首位给出 `(Recommended)` 推荐项与权衡说明、尊重跳过与提前收敛；遇到界面布局或复杂流程选型时，可先在聊天中输出 `ui-preview` / `flow-diagram` 预览块再发单题拍板。

### 2. 计划文档预览、原地修订复用与行级批注
1. 发送 `/plan`（或开启 `P&G`），请 Agent 起草并提交待审计划；在原生卡片点「查看完整计划」。
2. 划选同一段落、列表项、标题、代码块或表格单元格中的文字，再点「添加批注」。也可从置顶栏选择整块目标，或用段落旁的「+」批注整段；无需使用鼠标划选。
3. 点「带批注继续规划」才会发送批注；刷新不会保留未发送的草稿。修订同一计划时，Agent 遵循原地增量更新策略（不在工作区新建 `plan-v2.md` 等副本），且侧栏计划视图会复用同一视图原地切到最新修订，并可通过顶部版本栏回看 `v1` / `v2` 历史（`reusePlanView` 默认开启）。满意时回到原生卡片审批。

### 3. 工作轨迹报告（Walkthrough）与自动清理
- 每轮结束后，有已确认的文件写入才自动生成工作轨迹（`enableWalkthrough` 默认开启，无需先进入计划模式）。纯阅读、命令或测试不触发；有写入时，同轮命令与验证结果仍会记录。仅执行 shell 命令而工具未提供结构化写入证据时，不推断文件变更。
- 在 Better Sidebar 的「工作轨迹」中可按轮次查看报告、跳转文件或复制 Markdown；有已关联且尚保留的计划版本时，可一键打开只读正文，并返回原轨迹。发送 `/walkthrough` 查看摘要，或 `/walkthrough refresh` 手动补记。
- 计划修订历史与工作轨迹保存在 DSH 私有目录（`<DSH_HOME>/better-plan/sessions/`），不污染工作区 Git 状态，且在对应会话被归档或删除时自动清理。

## 预览与使用边界

- 支持 GFM 提示块、`[NEW]` 等动作徽章及带高亮、复制和换行切换的代码块。`flow-diagram` 交互式自动绕障流程图、Mermaid 和 KaTeX 按需加载；图表可切换源码、图形和弹窗缩放（`flow-diagram` 节点还支持工作区源码行跳转），渲染失败保留源码。Mermaid 在沙箱中渲染，显示前净化 SVG。
- `ui-preview` 声明式预览在计划与聊天里是同一个块：同一份 JSON 规格、同一套样式、同样的版本号和放大对话框，作用只是显示，不会启动它描述的界面。聊天侧通过宿主的 `conversation.chat.markdown.fence` hoc 槽接入（`entryKey` 为小写围栏语言），只认领 `ui-preview` 与 `flow-diagram` 两种语言。
- 普通会话可跳到当前工作区里的相对路径或绝对路径，支持 `#L1-L5`。需要启用 Better Sidebar 编辑器；临时和子代理预览不提供文件跳转，工作区外路径不打开。插件不把正文写入工作区，也不自动加载正文图片。
- `planGuidance` 默认开启，按任务复杂度提供计划结构提示；`customGuidance` 可追加不超过 4000 字符的团队约定。仅在计划模式且宿主提供非空 `plan:policy` 时注入；关闭不会影响预览和批注。
- 要看的是工作区里已有的文件，而不是待审批的计划，使用 [Better View（源码仓库）](../dsh-better-view/README.md)。

## 开发与验证

从仓库根目录安装依赖后，在本包目录运行 `npm run build` 和 `npm test`。桌面验收可分别检查 `/grill-me` 命令与 `P&G` 开关、退出计划模式后的状态联动、待审计划预览、批注回传和原生审批。

## 许可与致谢

[MIT](./LICENSE)。第三方许可清单由[包构建脚本（源码仓库）](./scripts/build.mjs)生成，随归档分发，解包后见 `lib/THIRD-PARTY-NOTICES.txt`。文档布局参考 [Google Antigravity 示例](https://codelabs.developers.google.com/static/getting-started-google-antigravity/img/e5f7bdf6da2674d8.png)。

## English summary

Better Plan combines Antigravity-style `/grill-me` decision-tree interviewing (with 1-click `P&G` composer controls) and sidebar plan previews with Mermaid, Flow Diagrams, KaTeX, code highlighting, workspace file links, and explicit inline review comments. Declarative `ui-preview` and `flow-diagram` chat fences and `/grill-me` work without Better Sidebar; enabling Better Sidebar 0.32.1 or later upgrades **View full plan** on native plan cards into the document review view. Approval stays in DSH.
