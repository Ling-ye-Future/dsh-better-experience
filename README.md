# DSH Better Experience

DSH Better Experience 是面向 DeepSeek Harness（DSH）的**全量自包含增强插件工作区**，覆盖需求澄清访谈、计划预览与行级批注、富文档与交互式 HTML 预览、按轮 Git 快照与代码审查、多 Agent 防误导科研探讨与实验督导、可视化 Git 面板、远程 SSH 浏览、后台通知及分级协作预设。想一步到位启用整套能力就装聚合套件；只需单项能力就装对应独立包。

## 选哪个包（`packages/*` 全量 10 包对照）

| 你需要什么 | 子包说明与归档文件 |
| --- | --- |
| **一次安装整套 12 项增强功能（推荐）** | [Better Experience](./packages/dsh-better-experience/README.md) · `dsh-better-experience-<版本>.tgz` |
| 先决策树澄清需求，再一键联动计划模式 | [Better Grill](./packages/dsh-better-grill/README.md) · `dsh-better-grill-<版本>.tgz` |
| Git 快照与 `/rewind` 恢复、`/review` 审查、项目记忆和 Boost | [Better Toolkit](./packages/dsh-better-toolkit/README.md) · `dsh-better-toolkit-<版本>.tgz` |
| 更好的自动化（全链路编排画布、自动推进/巡检、多 Agent 协作与督导） | [Better Automation](./packages/dsh-better-automation/README.md) · `dsh-better-automation-<版本>.tgz` |
| 在侧栏预览、批注和编辑 Markdown / Skill / Workflow / HTML | [Better View](./packages/dsh-better-view/README.md) · `dsh-better-view-<版本>.tgz` |
| 将原生计划卡片升级为右栏 Antigravity 风格富文档与行级批注 | [Better Plan](./packages/dsh-better-plan/README.md) · `dsh-better-plan-<版本>.tgz` |
| 在桌面端侧栏浏览、跳转与预览远程 SSH 工作区文件 | [Better SSH](./packages/dsh-better-ssh/README.md) · `dsh-better-ssh-<版本>.tgz` |
| 右栏可视化 Git 变更审阅、分支管理、历史图谱与提交 | [Better Git](./packages/dsh-better-git/README.md) · `dsh-better-git-<版本>.tgz` |
| DSH 处于后台时闪烁任务栏图标并弹出中文系统通知 | [Better Notice](./packages/dsh-better-notice/README.md) · `dsh-better-notice-<版本>.tgz` |
| L0/L1/L2 分级分诊、澄清、委派与独立验收 Agent 协作预设 | [Better Presets](./packages/dsh-better-presets/README.md) · `dsh-better-presets-<版本>.tgz` |

聚合套件已内嵌上述全部 9 个工作区子包，并自动声明 npm 上的 `dsh-better-sidebar`、`dsh-capability-panel` 与 `dsh-context`，无需重复安装独立包。

## 从本地归档安装（或一键构建直装）

套件版本以[包清单](./packages/dsh-better-experience/package.json)为准（DSH 兼容范围 `>=0.2.2-rc.5 <0.3.0-0`）。在仓库根目录可构建并安装到 `desktop` Profile，或安装已构建的归档：

```powershell
npm run build:install
# 或只安装已构建的归档；多个 Profile 可用逗号分隔
node scripts/install-dsh.mjs --profile desktop
```

脚本验证目标归档后原地安装，不会先卸载，也不会迁移 SSH 授权或改写 Profile 的 `cordis.patch.yml`。升级需保留当前安装所引用的旧归档；该归档必须可读，且不能与新归档是同一个文件。新安装失败时，脚本会检查原安装是否仍在；若已改变，会尝试用旧归档恢复并核对结果，但命令仍返回失败。不符合预检条件时，脚本停止，不改动该 Profile。

也可在仓库根目录用 DSH CLI 手动安装（不使用仓库脚本的回退检查）：

```powershell
dsh --version
$meta = Get-Content -LiteralPath './packages/dsh-better-experience/package.json' -Raw | ConvertFrom-Json
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-$($meta.version).tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add --force "$archive"
```

将 `desktop` 替换为目标 Profile。安装独立子包时，参考上表链接，按子包清单版本选取归档。可用 `Get-FileHash -Algorithm SHA256` 与 `dist/SHA256SUMS.txt` 校验归档完整性。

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
