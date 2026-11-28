# Better Presets · 分级协作预设

为 DeepSeek Harness（DSH）提供 L0/L1/L2 分级需求分诊、决策树澄清、计划审批、自包含任务书委派与独立验收的官方 PTC Agent 预设（`@local/dsh-better-presets`）。

## 安装

若已安装 `@local/dsh-better-experience`（`>=0.2.0`），无需单独安装。单独安装时在仓库根目录执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-presets-1.0.0.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

安装后在 DSH 会话预设选择器中切换至「分级规划」（`collaboration-prompt`）即可生效。

## 许可证

[MIT](./LICENSE)。
