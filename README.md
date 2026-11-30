# DSH Better Experience

DSH Better Experience 是一组面向 DeepSeek Harness（DSH）的增强插件。它把需求澄清、计划审阅、代码与远程文件操作，以及多 Agent 协作和后台通知接到 DSH 的会话里。**想一次启用整套功能，安装 Better Experience；只缺某项能力，安装对应的独立包。** 两种方式不必重复安装。

## 按使用场景选包

下面的链接分别说明每个可安装包的依赖、上手步骤和使用边界。只想看内部共享库或构建产物数量，跳到[工作区结构、构建和测试](#工作区结构构建和测试)。

| 场景 | 子包 | 安装后从哪里开始 |
| --- | --- | --- |
| 一次装齐下列功能 | [Better Experience · 聚合套件](./packages/dsh-better-experience/README.md) | 打开「设置 → 体验增强套件」确认模块状态；从输入框右侧的 `P&G` 菜单切换 Plan、Grill、Boost 或执行督导。 |
| 需求还没说清，先逐项确认设计取舍 | [Better Grill · 澄清访谈](./packages/dsh-better-grill/README.md) | 用 `/grill-me` 开始访谈，或用 `P&G` 同时开启访谈和计划模式。它负责澄清，不代替计划审批。 |
| 计划已起草，需要逐段审阅和反馈 | [Better Plan · 计划预览](./packages/dsh-better-plan/README.md) | 在 `/plan` 的待审卡片点「查看完整计划」，可读代码块、公式和图表，并带批注返回继续规划。缺少匹配的 Better Sidebar 时回到原生预览。 |
| 阅读或编辑工作区里的文档 | [Better View · 文档预览](./packages/dsh-better-view/README.md) | 在 Better Sidebar 打开 Markdown、Skill、Workflow、Rule 或本地 HTML，按文件类型查看、引用或批注。编辑由 Better Sidebar 提供；交互 HTML 只打开可信文件。 |
| 查看 Git 状态，自己暂存、提交或管理分支 | [Better Git · 版本控制](./packages/dsh-better-git/README.md) | 在「源代码管理」侧栏查看差异和提交历史，管理暂存、分支及远端。它操作 Git 仓库，不是 Agent 的代码审查命令。 |
| 在 Agent 执行前留存现场，或请它审查改动 | [Better Toolkit · 执行辅助](./packages/dsh-better-toolkit/README.md) | `/checkpoint` 保存工作区快照，`/rewind` 恢复，`/review` 发起只读审查；还提供 `/remember`、`/init`、`/learn` 管理项目记忆，及 `/boost` 强化验证提示。 |
| 组织多 Agent 评审，或持续跟进执行 | [Better Automation · 自动化工作台](./packages/dsh-better-automation/README.md) | 在 Better Sidebar 打开「更好的自动化」查看主会话和子代理编排；用 `/debate` 发起群组探讨，用 `/supervise` 开启独立执行督导。自动推进 Bot 和定时巡检在「自动」页签分别配置。 |
| 在 DSH 里打开远程项目文件 | [Better SSH · 远程文件](./packages/dsh-better-ssh/README.md) | 在侧栏添加「远程文件」标签，使用原 SSH 插件管理主机和凭据。先为当前工作区和会话开放主机，再为文件访问授予目录；随后可浏览、预览、编辑和传输。 |
| DSH 在后台，不想错过提问或完成通知 | [Better Notice · 桌面通知](./packages/dsh-better-notice/README.md) | DSH 不在前台时，符合条件的事件会触发中文桌面通知；Windows 在支持时也会闪烁任务栏图标。 |
| 希望 Agent 默认按任务复杂度协作 | [Better Presets · 分级规划](./packages/dsh-better-presets/README.md) | 在会话预设选择器切换到「分级规划」。预设为 Agent 提供分诊、澄清、委派和独立验收规则，不是自动推进 Bot。 |

### 容易混淆的入口

- **Grill 看需求，Plan 看计划，View 看文件。** Grill 帮你在拟计划前问清取舍；Plan 批注的是 DSH 的待审计划；View 打开的是工作区里的文档。
- **Git 管仓库，Toolkit 管 Agent 的执行现场。** Git 面板可以实际暂存或提交；Toolkit 的快照不写入当前分支的提交历史，`/rewind` 不改暂存区或 `HEAD`，但会改工作区文件。被 Git 忽略的文件不在常规快照内，重要内容另做备份。
- **Automation 管执行，Presets 规定协作方式。** 需要讨论线程、巡检或督导记录，用 Automation；需要会话默认按复杂度决定澄清、规划和委派方式，选「分级规划」预设。

## 安装

套件要求 DSH `>=0.2.2-rc.5 <0.3.0-0`，以[套件清单](./packages/dsh-better-experience/package.json)为准；独立包的版本与兼容范围以各自的包清单为准。安装和构建是两回事：已有 `.tgz` 可以直接装；没有归档才需要从源码构建。

### 安装整套功能

将 `dsh-better-experience-<版本>.tgz` 加入目标 Profile。下面是从本地归档首次安装的 CLI 示例（在仓库根目录运行，`desktop` 换成实际 Profile）：

```powershell
dsh --version
$meta = Get-Content -LiteralPath './packages/dsh-better-experience/package.json' -Raw | ConvertFrom-Json
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-$($meta.version).tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

套件内嵌 9 个独立功能包，并从 npm 源解析 `dsh-better-sidebar`（侧栏）、`dsh-capability-panel`（能力面板）、`dsh-context`（上下文）等外部依赖。**本地归档不等于完全离线安装**：没有缓存的外部依赖仍须能从配置的源获取。若 DSH 提示需要重启，完全退出并重新打开桌面端，仅刷新网页不够。

### 只安装一个功能

按上表选包，用对应的 `dsh-better-…-<版本>.tgz` 安装。文件名中的版本以对应子包清单为准。可复用上面的 CLI 命令，用独立包的实际归档路径替换 `$archive`；再按子包说明准备依赖。View 的文档接入、Plan 的增强预览和 Automation 的工作台使用 Better Sidebar；SSH 还需原 SSH 插件、可用主机及显式授权。**套件和独立包之间切换不会继承其他条目的 SSH 授权**，请在当前条目的「远程文件」中重新确认。

### 升级或修复已安装的套件

在仓库根目录可直接通过 `npm run build:install`（或构建后运行 `node scripts/install-dsh.mjs --profile desktop`）完成跨版本升级、同版本重编覆盖及半残目录修复：

- **占用预检**：安装前对已存在的套件目录执行同盘原子重命名探针；若目录被运行中的进程锁住，脚本会零改动中止并提示先关闭占用进程。
- **快照回滚与完整性核验**：若原套件完整，脚本会在内存中保存 Profile 清单并在临时目录备份已安装套件目录，不依赖 `dist/` 旧版 `.tgz`；安装后强制核验 `cordis.patch.yml`、`index.js`、`lib/index.js`、`lib/client.js` 等核心文件落盘，失败时自动从快照离线还原，并保护用户的 `cordis.patch.yml` 配置不变。
- **半残自愈**：若此前因外部中断留下了缺失 `cordis.patch.yml` 的半残目录，脚本会自动清理残骸并重新安装目标归档。

插件管理器或直接调用 `dsh plugin add` 不走此脚本的占用预检与快照回滚。替换已安装套件后，建议完全退出并重新打开 DSH 桌面端。归档的 SHA-256 可对照构建生成的 `dist/SHA256SUMS.txt`。

## 工作区结构、构建和测试

仓库包含 **11 个工作区包**：上表的 9 个独立功能包和 1 个聚合包，以及内部编译期共享库 [dsh-better-shared](./packages/dsh-better-shared/package.json)。共享库提供 Host、Client 和 Markdown 等复用代码，不单独发布，也不在 DSH 中安装。Better Sidebar、能力面板和上下文不是本工作区的子包。

准备 Node.js `>=20`、npm 和 `tar`；运行 Git 相关功能和测试时还需 `git`。在仓库根目录运行：

```powershell
npm ci
npm run build
```

构建会在 `dist/` 生成 **10 份 `.tgz`**（聚合包 1 份、独立包 9 份）和 `SHA256SUMS.txt`，归档版本取各包清单。构建不会安装到 DSH。

| 目标 | 命令 |
| --- | --- |
| 重新构建、打包，并运行全部工作区测试 | `npm test` |
| 直接测试已构建的产物 | `npm run test:unit` |
| 快速回归，跳过 Better Git 的 Host 集成测试 | `npm run test:fast`（先构建） |

Windows 下会跳过需要本地 Linux 和 Python 3 的 SSH 文件系统测试；本地测试不等于实测 SFTP 或桌面阅读器。

## 许可证

[MIT](./LICENSE)。
