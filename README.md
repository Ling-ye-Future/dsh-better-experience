# DSH Better Experience

DSH Better Experience 是面向 DeepSeek Harness（DSH）的**全量自包含增强插件工作区**，覆盖需求澄清访谈、计划预览与行级批注、富文档与交互式 HTML 预览、按轮 Git 快照与代码审查、多 Agent 防误导科研探讨与实验督导、可视化 Git 面板、远程 SSH 浏览、后台通知及分级协作预设。想一步到位启用整套能力就装聚合套件；只需单项能力就装对应独立包。

## 选哪个包（`packages/*` 全量 10 包对照）

| 你需要什么 | 子包说明与归档文件 |
| --- | --- |
| **一次安装整套 12 项增强功能（推荐）** | [Better Experience](./packages/dsh-better-experience/README.md) · `dsh-better-experience-0.2.11.tgz` |
| 先决策树澄清需求，再一键联动计划模式 | [Better Grill](./packages/dsh-better-grill/README.md) · `dsh-better-grill-0.2.1.tgz` |
| Git 快照与 `/rewind` 恢复、`/review` 审查、项目记忆和 Boost | [Better Toolkit](./packages/dsh-better-toolkit/README.md) · `dsh-better-toolkit-0.2.1.tgz` |
| 更好的自动化（全链路编排画布、自动推进/巡检、多 Agent 协作与督导） | [Better Automation](./packages/dsh-better-automation/README.md) · `dsh-better-automation-0.2.11.tgz` |
| 在侧栏预览、批注和编辑 Markdown / Skill / Workflow / HTML | [Better View](./packages/dsh-better-view/README.md) · `dsh-better-view-0.1.3.tgz` |
| 将原生计划卡片升级为右栏 Antigravity 风格富文档与行级批注 | [Better Plan](./packages/dsh-better-plan/README.md) · `dsh-better-plan-0.1.15.tgz` |
| 在桌面端侧栏浏览、跳转与预览远程 SSH 工作区文件 | [Better SSH](./packages/dsh-better-ssh/README.md) · `dsh-better-ssh-0.6.4.tgz` |
| 右栏可视化 Git 变更审阅、分支管理、历史图谱与提交 | [Better Git](./packages/dsh-better-git/README.md) · `dsh-better-git-0.4.7.tgz` |
| DSH 处于后台时闪烁任务栏图标并弹出中文系统通知 | [Better Notice](./packages/dsh-better-notice/README.md) · `dsh-better-notice-0.1.1.tgz` |
| L0/L1/L2 分级分诊、澄清、委派与独立验收 Agent 协作预设 | [Better Presets](./packages/dsh-better-presets/README.md) · `dsh-better-presets-1.0.1.tgz` |

聚合套件已内嵌上述全部 9 个工作区子包，并自动声明 npm 上的 `dsh-better-sidebar`、`dsh-capability-panel` 与 `dsh-context`，无需重复安装独立包。

## 从本地归档安装（或一键构建直装）

当前套件版本为 `0.2.11`（DSH 兼容范围 `>=0.2.2-rc.5 <0.3.0-0`）。可直接运行仓库内置直装命令自动构建并安装到本机 `desktop` Profile（自动无损保留已有 SSH 授权等配置）：

```powershell
npm run build:install
# 或仅将已构建归档安装至指定 Profile：
node scripts/install-dsh.mjs --profile desktop
```

也可手动使用 `dsh` CLI 安装 `dist/` 目录下的归档：

```powershell
dsh --version
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-0.2.11.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add --force "$archive"
```

`desktop` 为示例 profile，请替换为实际使用的名称；安装独立子包时替换 `Resolve-Path` 中的文件名即可。可用 `Get-FileHash -Algorithm SHA256` 与 `dist/SHA256SUMS.txt` 校验归档完整性。

安装聚合包后，打开新会话可看到输入框右侧极简克制的 `[P&G | ▾]` 组合胶囊（点击 `▾` 可切换 `Plan`、`Grill`、`Boost` 与 `执行督导`，并配备高明度信号指示灯），并在 **设置 → 体验增强套件** 中按分组查看 `12/12` 模块状态。

## 从源码自包含构建与测试

本仓库所有子包源码均已完整收敛于 `packages/dsh-better-*`，不依赖任何外部本机目录。准备 Node.js `>=20`、npm 与 `tar` 后，在仓库根目录执行：

```powershell
npm install
npm run build
```

`npm run build` 会依次编译各子包、内嵌暂存全部工作区模块、构建聚合套件并在 `dist/` 输出上表全部 **10 份** `.tgz` 归档及 `SHA256SUMS.txt`。

- 运行完整构建与全部 10 包单测/集成测试：`npm test`
- 跳过 `dsh-better-git` 真 Git 进程耗时集成测试的快速回归：`npm run test:fast`

## 许可证

本仓库使用 [MIT 许可证](./LICENSE)。
