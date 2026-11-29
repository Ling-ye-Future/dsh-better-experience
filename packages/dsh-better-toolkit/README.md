# Better Toolkit

在 DeepSeek Harness（DSH）会话中保存或恢复 Git 工作区快照、发起代码审查、记录项目经验，或用 Boost 提示 Agent 做更深入的验证。

## 安装

包清单声明的 DSH 版本范围为 `>=0.2.2-rc.5 <0.3.0-0`。快照和审查需要可用的 Git，并从 Git 工作区启动会话。侧栏工具箱依赖 `dsh-better-sidebar`，斜杠命令可直接在会话中使用。

已取得本地 `.tgz` 时，可在 PowerShell 中执行：

```powershell
$archive = (Resolve-Path -LiteralPath "./dist/dsh-better-toolkit-0.2.0.tgz" -ErrorAction Stop).Path
dsh plugin --profile desktop add "$archive"
```

示例从仓库根目录运行，要求 `dsh` 在 PATH 中。归档不在 `dist/` 时使用实际文件路径，`desktop` 替换为你的目标 profile。

## 第一次使用

在有未提交变更的 Git 工作区中打开 DSH 会话，发送：

```text
/review uncommitted
```

插件会收集工作区变更，把它交给 Agent 做只读结构化审查。没有发现对应变更时，命令会给出提示，不启动审查。

## 命令一览

| 用途 | 命令 |
| --- | --- |
| 保存工作区快照 | `/checkpoint [标签]`；启用该功能时，插件也可在 Agent 执行前自动保存快照。 |
| 恢复工作区 | `/rewind [快照 ID]`；不带参数时恢复当前会话最近的快照。 |
| 审查代码 | `/review uncommitted`、`/review branch [基准]`、`/review commit [引用]`，对应未提交变更、分支或提交。 |
| 保存项目规则 | `/remember <规则或偏好>` 直接记入项目的 `AGENTS.md`。 |
| 整理项目记忆 | `/init [关注点]` 请 Agent 创建或更新 `AGENTS.md`；`/learn [主题]` 请 Agent 将会话经验整理到 `.agents/rules/`，并更新索引。 |
| 开关 Boost | 使用 `/boost` 和 `/boost off`，或使用输入框的 `Boost` 开关。它增加验证和反例检查指引，不会切换模型。 |

## 恢复前须知

快照保存工作区内容，包括未被 Git 忽略的未跟踪文件，不改写原有暂存区或分支历史。`/rewind` 改变工作区前会先检查写入路径和冲突，再保存保护快照；遇到冲突的忽略文件、链接目录或无法可靠检查的路径时会拒绝恢复。若写入已开始但未完成，提示会给出保护快照 ID；请先检查现有文件，不要假定已自动回滚。被 Git 忽略的文件不在常规快照范围内，重要改动请另外备份。

## 许可证

[MIT](./LICENSE)。
