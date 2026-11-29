# Better Grill

在 DeepSeek Harness（DSH）中先查清事实，再逐项澄清会影响方案的决定。Better Grill 可以单独使用，也可以和 DSH 的计划模式一起开启。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。在支持计划模式的 DSH 会话中使用；组合控件位于 Web 会话的输入框。

已取得本地 `.tgz` 时，可在 PowerShell 中执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-grill-0.2.1.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

示例从仓库根目录运行，要求 `dsh` 在 PATH 中。归档不在 `dist/` 时使用实际文件路径，`desktop` 替换为你的目标 profile。

## 第一次使用

输入框右侧展示紧凑极简的 `[P&G | ▾]` 组合胶囊（可通过 `showComposerCapsule` 配置隐藏）：

| 开关 | 用途 |
| --- | --- |
| `P&G` | 同时切换计划模式和 Grill-Me。适合需要先澄清再提交计划的任务。 |
| `▾ → Plan` | 只切换 DSH 计划模式（单开时自动外露 `Plan` 状态圆点徽章）。 |
| `▾ → Grill` | 只切换 Grill-Me（单开时自动外露 `Grill` 状态圆点徽章）。适合先梳理取舍，不急于起草计划。 |

在新会话点击 `P&G`，再发出需求。Grill-Me 会提示 Agent 先查可核实的事实，沿决策树一次澄清一个关键问题，并把推荐项放在前面。只想使用访谈时，在输入框发送 `/grill-me`，也可在命令后直接附上需求。

### 退出与限制

- 发送 `/grill-me off` 手动退出访谈；关闭命令不接受附件。
- 默认开启 `autoExitWithPlan = true`：两种模式同时开启时，计划获批或 `/plan off` 使计划模式退出后，Grill-Me 也随之自动关闭；若在设置中将 `autoExitWithPlan` 设为 `false`，计划模式退出后仍会保持 Grill-Me 激活。
- Grill-Me 引导提问和澄清，不代替 DSH 的计划审批。

## 许可证

[MIT](./LICENSE)。
