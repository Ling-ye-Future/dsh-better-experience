# Better Experience · 体验增强套件

一次安装 DeepSeek Harness（DSH）的规划、协作、工作区与通知增强功能。套件提供设置总览和统一的会话模式入口；如果只需要某项能力，安装单独的功能包即可。

## 依赖与安装

选用 `dsh-better-experience-<版本>.tgz`，版本以本包清单为准。清单声明 DSH `>=0.2.2-rc.5 <0.3.0-0`，不是对整个范围的验收结论。初装、升级与修复的方法见[仓库安装指南（源码仓库）](../../README.md#安装)。

归档内嵌本仓库的 10 个独立包。Better Sidebar 和 Context 是从配置的 npm 源解析的 2 个外部模块；其他未缓存的 npm 依赖也须能从该源获取。拿到套件归档不等于可以完全离线安装。

## 第一次使用

1. 打开「设置 → 体验增强套件」，查看各模块的生效状态。这里统计下表的 12 个模块，不代表所有功能都已获得运行所需的权限。可以用 `showSettingsOverview` 隐藏总览。
2. 在会话输入框右侧点击 `P&G`：同时开关计划与访谈。展开相邻菜单可分别切换 Plan、Grill、Boost、督导，或进入自动化工作台。`showComposerHub` 可隐藏此入口，不会卸载对应模块。

| 分类 | 模块及用途 |
| --- | --- |
| 规划与澄清 | [Plan](../dsh-better-plan/README.md) 集成 `/grill-me` 决策树澄清访谈与待审计划的侧栏预览/批注；[Presets](../dsh-better-presets/README.md) 提供「分级规划」会话预设。 |
| 自动化与工具 | [Automation](../dsh-better-automation/README.md) 管理探讨、巡检和督导；[Toolkit](../dsh-better-toolkit/README.md) 提供快照、只读审查和 Boost；[Tools Ctrl](../dsh-better-tools-ctrl/README.md) 提供全局/工作区/会话三层 Tools、MCP 与 Skill 权限控制。 |
| 文档与工作区 | Better Sidebar 提供侧栏；[View](../dsh-better-view/README.md) 预览工作区文档；[LaTeX](../dsh-better-latex/README.md) 提供三栏 LaTeX 编译、编辑与 SyncTeX PDF 预览；[Git](../dsh-better-git/README.md) 操作 Git 仓库；[SSH](../dsh-better-ssh/README.md) 访问授权的远端文件。 |
| 上下文与通知 | Context 增强上下文体验；[Notice](../dsh-better-notice/README.md) 发送后台桌面通知。 |

## 使用边界

- 同一 Profile 不必重复安装套件和独立包。挂载守卫用于防止重复注册，不负责卸载独立包或迁移其设置。SSH 只使用当前生效条目的授权；切换后在「远程文件」重新确认工作区、会话和目录权限。
- `P&G` 只是切换模式，计划仍需在 DSH 原生卡片审批。「分级规划」是在会话预设选择器单独选择的预设，不是打开套件就改变所有会话。

## 开发与验证

从仓库根目录运行 `npm ci`、`npm run build`，获得独立归档和聚合归档；运行根目录 `npm test` 还能检查内嵌包清单和打包。套件的[包清单（源码仓库）](./package.json)列出外部依赖及每个内嵌包的版本。

模块表中的相对链接是源码仓库导航；独立的套件归档不包含这些同级目录。

## 许可证

[MIT](./LICENSE)。
