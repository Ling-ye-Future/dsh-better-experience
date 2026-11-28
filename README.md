# DSH Better Experience

DSH Better Experience 为 DeepSeek Harness（DSH）提供需求澄清、计划协作、代码审查、科研多角色防误导探讨与实验督导、文档预览等增强功能。只缺一项就装对应插件；想同时使用增强侧栏、Git、SSH、通知和协作预设，就装聚合套件。它需要在 DSH 中运行，不是独立应用。

## 选哪个包

| 你需要什么 | 安装包 |
| --- | --- |
| 一次安装整套增强功能 | [Better Experience](./packages/dsh-better-experience/README.md) · `dsh-better-experience-0.1.6.tgz` |
| 先澄清需求，再进入计划与审批 | [Grill-Me](./packages/dsh-grill-me/README.md) · `dsh-grill-me-0.1.2.tgz` |
| Git 快照与恢复、代码审查、项目记忆和 Boost | [Agent Toolkit](./packages/dsh-agent-toolkit/README.md) · `dsh-agent-toolkit-0.1.2.tgz` |
| 多 Agent 防误导科研探讨与实验独立督导 | [Agents Debate](./packages/dsh-agents-debate/README.md) · `dsh-agents-debate-0.1.0.tgz` |
| 在 DSH 侧栏预览、批注和编辑文档 | [Better View](./packages/dsh-better-view/README.md) · `dsh-better-view-0.1.2.tgz` |

聚合套件已包含这四个独立插件，无需再装一遍。单独安装时，Better View、Agent Toolkit 和 Agents Debate 的侧栏界面依赖 Better Sidebar。

## 从本地归档安装

当前套件版本为 `0.1.6`。五个包的清单都声明 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。以下 PowerShell 示例假设 `dsh` 在 PATH 中，并且你已取得聚合归档，文件位于仓库根目录下的 `dist/`：

```powershell
dsh --version
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-experience-0.1.6.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

`desktop` 是示例 profile，请替换为实际使用的名称。装独立包或从其他目录取得归档时，替换 `Resolve-Path` 中的路径；安装命令使用解析后的绝对路径。若归档附有 `SHA256SUMS.txt`，可用 `Get-FileHash -Algorithm SHA256` 计算文件哈希，再与清单中的同名记录比对。当前仓库未配置公开下载入口；没有归档时，先向包的提供者索取，或确认下节的构建条件是否齐备。

安装聚合包后，在目标 profile 中打开新会话，确认输入框右侧出现紧凑的 `[⚡ P&G | ▾]` 组合胶囊（点击 `▾` 可独立切换 `Plan`、`Grill`、`Boost` 与 `实验督导`），并到设置中的「体验增强套件」查看 12 款模块状态。单独安装其他插件时，按对应子包文档检查首次使用的入口。

## 从源码构建与测试

准备 Node.js `>=20`、npm 和 `tar`。完整构建还需要仓库之外的 Better Plan、Better SSH 预构建归档，Git SCM、Notice、协作预设的源码目录，以及协作预设的补丁文件。[依赖暂存脚本](./scripts/stage-vendors.mjs) 使用机器专用路径；部分依赖需从 npm 解析，打包脚本也有 Windows 专用回退。只有克隆仓库时，通常无法直接完成聚合打包。

确认外部输入就绪后，在仓库根目录执行：

```powershell
npm ci
npm run build
```

`npm ci` 按锁文件安装依赖；`npm run build` 构建各插件、暂存聚合依赖并重建 `dist/`，输出上表五份归档和 `SHA256SUMS.txt`。需要在构建后运行单元测试时，用 `npm test` 代替 `npm run build`；它会先重新构建和打包。

## 许可证

本仓库使用 [MIT 许可证](./LICENSE)。
