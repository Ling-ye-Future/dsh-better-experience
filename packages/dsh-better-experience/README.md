# Better Experience · 聚合套件

用一份 DeepSeek Harness（DSH）安装包启用十一个增强插件和一个分级协作预设（共 12 款模块），并在设置中按分类查看模块状态与说明、在输入框通过极简高对比度状态圆点中枢管理会话模式。如果只需要某项能力，可改装对应的 `@local/dsh-better-*` 独立包。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。安装时需要能从配置的 npm 源解析未内嵌的运行依赖（如 `dsh-better-sidebar`、`dsh-capability-panel`、`dsh-context` 及 Markdown/归档解析库）；其余 9 个 `@local/dsh-better-*` 模块均已完整内嵌在归档包内。

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-0.2.11.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

## 第一次使用

1. 在目标 profile 中打开 DSH 设置，进入「体验增强套件」，确认 4 大分类共 `12/12 已生效`（可通过 `showSettingsOverview` 控制是否展示总览面板）。
2. 打开新会话，使用输入框右侧的 `[P&G | ▾]` 组合胶囊（可通过 `showComposerHub` 实时启停，关闭后自动让出给独立胶囊）：点击 `P&G` 一键同开/同关计划与访谈模式；点击 `▾` 展开「会话模式」切换单开 `Plan`、`Grill`、`Boost` 与 `督导`，或点击「查看审计详情 →」/「打开更好的自动化」直达侧栏面板。

## 包含内容

| 分类 | 模块 |
| --- | --- |
| 规划与澄清 | Better Grill（`/grill-me`）、Better Plan、Better Presets（分级规划协作预设） |
| 自动化与工具 | Better Automation（全链路编排画布、自动推进/巡检、`/debate` 协作与 `/supervise` 督导）、Better Toolkit（快照/审查/记忆/Boost）、Capability Panel |
| 文档与工作区 | Better Sidebar、Better View、Better Git、Better SSH |
| 上下文与通知 | Context、Better Notice |

## 与独立插件共存

套件与全部 `@local/dsh-better-*` 独立包均内置双向防重挂载守卫（同时兼容旧包名 `@local/dsh-git-scm`、`dsh-notice`、`@local/dsh-grill-me` 等），并共享输入框胶囊中枢实时让出协议。建议卸载已被聚合套件覆盖的独立包以保持 profile 精简。

## 许可证

[MIT](./LICENSE)。
