# Better Experience · 聚合套件

用一份 DeepSeek Harness（DSH）安装包启用十一个增强插件和一个协作预设（共 12 款模块），并在设置中查看哪些模块已生效。如果只需要 Grill-Me、Agent Toolkit、Agents Debate 或 Better View，可改装对应独立包。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。安装时需要能从配置的 npm 源解析未内嵌的运行依赖，例如 Better Sidebar、Capability Panel 和 Context。归档已内嵌其余插件包及协作预设来源，不是完全离线安装包。

已取得本地 `.tgz` 时，可在 PowerShell 中执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-0.1.6.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

示例从仓库根目录运行，要求 `dsh` 在 PATH 中。归档不在 `dist/` 时使用实际文件路径，`desktop` 替换为你的目标 profile。

## 第一次使用

1. 在目标 profile 中打开 DSH 设置，进入「体验增强套件」。
2. 查看 12 款模块的状态：`套件` 表示由聚合包挂载，`独立` 表示检测到启用的独立条目，`停用` 表示未检测到启用的条目。
3. 打开新会话，确认输入框出现紧凑的 `[⚡ P&G | ▾]` 组合胶囊：直接点击 `⚡ P&G` 可一键同开/同关计划与访谈模式；点击 `▾` 可展开独立切换 `Plan`、`Grill`、`Boost` 与 `实验督导`，开启 `Boost` 或 `督导` 时对应状态徽章会自动外露。

## 包含内容

| 场景 | 模块 |
| --- | --- |
| 需求澄清与规划 | Grill-Me、Better Plan、协作预设 |
| 科研探讨与实验督导 | Agents Debate（`/debate` 群组探讨、`/supervise` 独立督导） |
| 侧栏与文档 | Better Sidebar、Better View |
| 开发与远程工作区 | Agent Toolkit、Git SCM、Better SSH |
| 会话管理 | Capability Panel、Context、Notice |

设置中的状态面板与统一输入框模式中枢属于聚合套件本身，不是额外安装的独立插件。

## 与独立插件共存

套件的挂载检查会跳过在它之前已启用的同名独立条目；协作预设按预设标识匹配。输入框统一胶囊中枢激活时，新版 Grill-Me、Agent Toolkit 和 Agents Debate 的独立胶囊会自动让出避免重复渲染。已有独立插件时，安装后先检查模块状态与实际功能，建议卸载已被套件覆盖的冗余独立包。

## 许可证

[MIT](./LICENSE)。
