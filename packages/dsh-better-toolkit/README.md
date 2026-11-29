# Better Toolkit · Agent 执行辅助

在 DeepSeek Harness（DSH）会话里保存执行现场、给改动做只读审查、把经验写进项目，或用 Boost 提醒 Agent 做更充分的验证。需要实际暂存或提交代码时，用 [Better Git（源码仓库）](../dsh-better-git/README.md)。

## 依赖与安装

按[包清单](./package.json)版本安装 `dsh-better-toolkit-<版本>.tgz`。命令从会话输入框使用；侧栏工具箱依赖 Better Sidebar。快照和审查需要 Git，并应从 Git 工作区启动会话。聚合套件已内嵌本模块。添加归档和重启方法见[仓库安装指南（源码仓库）](../../README.md#安装)。

## 第一次使用

在有未提交变更的 Git 工作区中，先尝试不改文件的审查：

```text
/review uncommitted
```

有改动时，Agent 会收到结构化审查输入；没有对应变更时，命令提示并退出。准备做一项改动时，可先用 `/checkpoint 修改前` 留存现场。

| 用途 | 入口 |
| --- | --- |
| 保存快照 | `/checkpoint [标签]`；也可在设置中启用 Agent 执行前自动快照。 |
| 恢复工作区 | `/rewind [快照 ID]`；省略 ID 时优先选择本会话最近的非保护快照。 |
| 只读审查 | `/review uncommitted`、`/review branch [基准]`、`/review commit [引用]`。 |
| 保存规则 | `/remember <规则或偏好>` 把内容写入项目的 `AGENTS.md`。 |
| 整理记忆 | `/init [关注点]` 请 Agent 创建或更新 `AGENTS.md`；`/learn [主题]` 请 Agent 整理 `.agents/rules/` 并更新索引。 |
| 开关 Boost | `/boost`、`/boost off`，或输入框的 Boost 开关。它增加验证和反例检查指引，不切换模型。 |

## 恢复前须知

- 快照包含未被 Git 忽略的未跟踪文件，不写入当前分支的提交历史；恢复不会改真实暂存区或切换 `HEAD`。重要的忽略文件需要另外备份。
- `/rewind` 会写工作区。路径不安全、快照不完整或存在无法安全处理的冲突时，先拒绝恢复；检查通过才创建保护快照并开始写入。
- 写到一半失败时会报告部分完成及保护快照 ID。先检查现场，再决定怎么恢复，不要假定工作区已自动回滚。

## 开发与验证

从仓库根目录安装依赖后，在本包目录运行 `npm run build`、`npm test`。需要验收恢复时，请用可丢弃的小型 Git 仓库，不要直接在重要工作区试跑。

## 许可证

[MIT](./LICENSE)。
