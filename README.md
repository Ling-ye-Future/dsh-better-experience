# DSH Better Experience

DSH Better Experience：DSH的一款体验增强插件。它把需求澄清、计划审阅、代码与远程文件操作，以及多 Agent 协作和后台通知接到 DSH 的会话里。

## 子包及使用

下面的链接分别说明每个可安装包的依赖、上手步骤和使用边界。只想看内部共享库或构建产物数量，跳到[工作区结构、构建和测试](#工作区结构构建和测试)。

| 场景 | 子包 | 安装后从哪里开始 |
| --- | --- | --- |
| 一次装齐下列功能 | [Better Experience · 聚合套件](./packages/dsh-better-experience/README.md) | 打开「设置 → 体验增强套件」确认模块状态；从输入框右侧的 `P&G` 菜单切换 Plan、Grill、Boost 或执行督导。 |
| 澄清需求取舍，或逐段审阅待审计划 | [Better Plan · 澄清访谈与计划预览](./packages/dsh-better-plan/README.md) | 用 `/grill-me` 或 `P&G` 启动决策树澄清；在 `/plan` 待审卡片点「查看完整计划」可读代码块、公式和图表，并带批注返回继续规划。缺少匹配的 Better Sidebar 时计划预览回到原生，`/grill-me` 照常工作。 |
| 阅读或编辑工作区里的文档 | [Better View · 文档预览](./packages/dsh-better-view/README.md) | 在 Better Sidebar 打开 Markdown、Skill、Workflow、Rule 或本地 HTML，按文件类型查看、引用或批注。编辑由 Better Sidebar 提供；交互 HTML 只打开可信文件。 |
| 编写、编译与预览 LaTeX 论文 | [Better LaTeX · LaTeX 工作台](./packages/dsh-better-latex/README.md) | 在 Better Sidebar 打开「LaTeX 工作台」进行三栏编译、大纲导航与 SyncTeX PDF 预览，或直接打开 `.tex`/`.bib`/`.pdf` 使用智能补全、公式悬停和引用到对话。 |
| 查看 Git 状态，自己暂存、提交或管理分支 | [Better Git · 版本控制](./packages/dsh-better-git/README.md) | 在「源代码管理」侧栏查看差异和提交历史，管理暂存、分支及远端。它操作 Git 仓库，不是 Agent 的代码审查命令。 |
| 在 Agent 执行前留存现场，或请它审查改动 | [Better Toolkit · 执行辅助](./packages/dsh-better-toolkit/README.md) | `/checkpoint` 保存工作区快照，`/rewind` 恢复，`/review` 发起只读审查；还提供 `/remember`、`/init`、`/learn` 管理项目记忆，及 `/boost` 强化验证提示。 |
| 按全局、工作区或会话控制 Tools、MCP 与 Skills | [Better Tools Ctrl · 能力权限控制](./packages/dsh-better-tools-ctrl/README.md) | 在右侧边栏打开「工具控制」实时开关当前会话、工作区或全局默认的工具、MCP 与 Skill，或在「设置 → 工具控制」集中管理工作区配置与导入导出。 |
| 组织多 Agent 评审，或持续跟进执行 | [Better Automation · 自动化工作台](./packages/dsh-better-automation/README.md) | 在 Better Sidebar 打开「更好的自动化」查看主会话和子代理编排；用 `/debate` 发起群组探讨，用 `/supervise` 开启独立执行督导。自动推进 Bot 和定时巡检在「自动」页签分别配置。 |
| 在 DSH 里打开远程项目文件 | [Better SSH · 远程文件](./packages/dsh-better-ssh/README.md) | 在侧栏添加「远程文件」标签，使用原 SSH 插件管理主机和凭据。先为当前工作区和会话开放主机，再为文件访问授予目录；随后可浏览、预览、编辑和传输。 |
| DSH 在后台，不想错过提问或完成通知 | [Better Notice · 桌面通知](./packages/dsh-better-notice/README.md) | DSH 不在前台时，符合条件的事件会触发中文桌面通知；Windows 在支持时也会闪烁任务栏图标。 |
| 希望 Agent 默认按任务复杂度协作 | [Better Presets · 分级规划](./packages/dsh-better-presets/README.md) | 在会话预设选择器切换到「分级规划」。预设为 Agent 提供分诊、澄清、委派和独立验收规则，不是自动推进 Bot。 |

### 概要

- **Plan 管澄清与计划，View 看文件。** Better Plan 内置的 `/grill-me` 帮你在拟计划前问清取舍，侧栏视图负责预览和批注 DSH 的待审计划；View 打开的是工作区里的文档。
- **Git 管仓库，Toolkit 管 Agent 的执行现场。** Git 面板可以实际暂存或提交；Toolkit 的快照不写入当前分支的提交历史，`/rewind` 不改暂存区或 `HEAD`，但会改工作区文件。被 Git 忽略的文件不在常规快照内，重要内容另做备份。
- **Automation 管执行，Presets 规定协作方式。** 需要讨论线程、巡检或督导记录，用 Automation；需要会话默认按复杂度决定澄清、规划和委派方式，选「分级规划」预设。

## 安装

本地安装。套件要求 DSH `>=0.2.2-rc.5 <0.3.0-0`。
套件内嵌 10 个独立功能包，并从 npm 源解析 `dsh-better-sidebar`（侧栏）、`dsh-context`（上下文）等外部依赖。**本地归档不等于完全离线安装**：没有缓存的外部依赖仍须能从配置的源获取。若 DSH 提示需要重启，完全退出并重新打开桌面端，仅刷新网页不够。

## 工作区结构、构建和测试

`packages/` 包含聚合套件、10 个可单装功能包和内部共享库。使用 Node.js 20 或更新版本，在仓库根目录运行 `npm ci` 安装开发依赖。

- `npm test`：完整构建（包括 `dist/` 归档），运行各包回归，再执行自动门禁。
- `npm run test:unit`：使用现有产物跑回归，至多并行 4 个工作区，输出每包用时；可加 `-- --serial` 串行定位问题，或 `-- --filter git --filter automation` 只跑指定工作区。
- `npm run test:fast`：保留各包测试，但跳过 Git Host 的真实仓库用例；不能代替完整验收。
- `npm run check:source`：无需构建，检查增量 Lint、共享/Grill CheckJs、双语 locale 键和占位符，以及源码和配置中的可疑凭据与机器路径。隐私扫描仅覆盖常见模式，不替代发布前人工检查。
- `npm run check:gates`：在新构建后运行，额外检查各发布包归档和 Client 入口的体积预算，并验证门禁的失败场景。

## 许可证

[MIT](./LICENSE)
