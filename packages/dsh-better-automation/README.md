# Better Automation · 更好的自动化

在 DeepSeek Harness（DSH）会话中提供全链路交互式 Workflow 编排画布、自动推进 Bot 与定时巡检、防误导多智能体协作会话，以及独立执行督导与角色预设工作台。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。侧栏「更好的自动化」工作台依赖 `dsh-better-sidebar`；`/debate` 与 `/supervise` 斜杠命令可直接在会话中使用。若已安装 `dsh-better-experience`（`>=0.2.0`），无需重复安装本独立包。

已取得本地 `.tgz` 时，可在 PowerShell 中执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-automation-0.2.7.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

示例从仓库根目录运行，要求 `dsh` 在 PATH 中。归档不在 `dist/` 时使用实际文件路径，`desktop` 替换为你的目标 profile。

## 第一次使用

在代码或研究工作区中打开 DSH 会话，发送：

```text
/debate 评审当前模块重构方案的接口边界、性能影响与回归测试策略
```

插件会先在物理隔离条件下完成首轮全员独立盲审立论，随后进入混合调度群组交锋，并在右侧 `Better Sidebar` 的「群聊与督导」面板实时展示发言流、代码证据核验标签与收敛结论。研讨收敛后点击「生成契约并移交主会话」（或发送 `/debate handoff`），即可激活后台独立督导并唤醒主 Agent 按契约执行任务。

## 命令一览

| 用途 | 命令 |
| --- | --- |
| 启动群组探讨 | `/debate <议题>` 启动首轮物理盲审 + 混合流式群聊探讨（默认代码架构评审阵容，可在侧栏切换故障会诊或科研模板）。 |
| 查看探讨进度 | `/debate status` 查看当前会话最近一次探讨的状态与交锋步数。 |
| 转契约移交执行 | `/debate handoff` 将研讨结论转为《执行监督契约》，开启督导并移交主会话执行。 |
| 结果回流二轮会诊 | `/debate reopen [说明]` 携带最新 Git Diff、审计记录与运行日志拉回原群组归因复盘。 |
| 开启或关闭执行督导 | `/supervise [on \| <监督目标>]` 开启独立督导；`/supervise off` 关闭当前会话督导。 |
| 立即执行红线巡检 | `/supervise audit` 对当前工作区变更与最近运行日志立即执行一次督导审计。 |

## 使用须知

- **配额可控模型绑定**：未在「角色与模型绑定」子页显式指定 `Provider / Model` 的席位严格跟随主会话当前模型，不会自动跨渠道消耗额外配额。
- **输入框胶囊显隐**：独立安装时输入框右侧默认显示 `督导` 状态胶囊；安装聚合套件时自动并入套件的 `[⚡ P&G | ▾]` 组合胶囊，也可通过 `showSuperviseCapsule` 配置项单独隐藏胶囊而不影响 `/supervise` 功能。
- **工作区产物目录**：讨论纪要、生效监督契约、审计流水与实验台账保存在工作区的 `.agents/debate/` 目录下。

## 许可证

[MIT](./LICENSE)。
