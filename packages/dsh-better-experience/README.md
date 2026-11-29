# Better Experience · 聚合套件

用一份 DeepSeek Harness（DSH）安装包启用十一个增强插件和一个分级协作预设（共 12 款模块），并在设置中查看模块状态、在输入框通过紧凑中枢管理会话模式。如果只需要某项能力，可改装对应的 `@local/dsh-better-*` 独立包。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。安装时需要能从配置的 npm 源解析未内嵌的运行依赖（如 `dsh-better-sidebar`、`dsh-capability-panel`、`dsh-context` 及 Markdown/归档解析库）；其余 9 个 `@local/dsh-better-*` 模块均已完整内嵌在归档包内。

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-0.2.10.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

## 第一次使用

1. 在目标 profile 中打开 DSH 设置，进入「体验增强套件」，确认 `12/12 已生效`。
2. 打开新会话，使用输入框右侧的 `[⚡ P&G | ▾]` 组合胶囊：点击 `⚡ P&G` 一键同开/同关计划与访谈模式；点击 `▾` 展开「会话模式」切换单开 `Plan`、`Grill`、`Boost` 与 `督导`，或直接点击「打开群聊与督导」唤起侧栏面板。

## 包含内容

| 场景 | 模块 |
| --- | --- |
| 需求澄清与规划 | Better Grill（`/grill-me`）、Better Plan、Better Presets（分级规划协作预设） |
| 自动化编排与协作督导 | Better Automation（全链路编排画布、自动推进/巡检、`/debate` 协作与 `/supervise` 督导） |
| 侧栏与文档 | Better Sidebar、Better View |
| 开发与远程工作区 | Better Toolkit（快照/审查/记忆/Boost）、Better Git、Better SSH |
| 会话管理与通知 | Capability Panel、Context、Better Notice |

## 与独立插件共存

套件与全部 `@local/dsh-better-*` 独立包均内置双向防重挂载守卫（同时兼容旧包名 `@local/dsh-git-scm`、`dsh-notice`、`@local/dsh-grill-me` 等），并共享输入框胶囊中枢让出协议。建议卸载已被聚合套件覆盖的独立包以保持 profile 精简。

## 许可证

[MIT](./LICENSE)。
