# Better Automation · 更好的自动化

在 DeepSeek Harness（DSH）中查看 Agent 的工作编排，组织多 Agent 探讨，或为当前会话启用自动推进、定时巡检与独立督导。不需要这些运行机制、只想调整 Agent 的协作规则时，选 [Better Presets（源码仓库）](../dsh-better-presets/README.md)。

## 依赖与安装

按[包清单](./package.json)版本安装 `dsh-better-automation-<版本>.tgz`。「更好的自动化」侧栏工作台依赖 Better Sidebar；`/debate` 和 `/supervise` 可从会话输入框调用。聚合套件已内嵌本包。添加归档和重启方法见[仓库安装指南（源码仓库）](../../README.md#安装)。

## 第一次使用

挑一个有明确边界的评审议题，在会话发起探讨：

```text
/debate 评审重构方案的接口边界与回归测试策略
```

先由席位分别给出独立意见，再进入群组讨论。到「协作」查看发言和小结；决定把结论交给主会话执行后，再点「移交主对话」或发送 `/debate handoff`。移交会生成执行监督契约并开启督导，不等于批准待审计划。

| 页签 | 用途 |
| --- | --- |
| 编排 | 查看工作流、子代理之间的拓扑、节点详情及事件。 |
| 协作 | 在「自由分工」和「预设阵容」间选择，查看讨论线程、小结与移交结果。 |
| 自动 | 分别配置自动推进 Bot 和定时巡检；前者在会话回合结束后检查是否继续，后者按设定间隔巡检。 |
| 督导 | 查看守护状态、巡检记录和验证台账，需要时带告警回群组复盘。 |

## 命令与使用边界

| 入口 | 行为 |
| --- | --- |
| `/debate <议题>`、`/debate status` | 启动群组探讨，或查询当前会话最近一场探讨。 |
| `/debate handoff`、`/debate reopen [说明]` | 将结论移交执行，或带当前变更和审计证据回原线程复盘。 |
| `/supervise`、`/supervise on`、`/supervise <监督目标>` | 开启当前会话执行督导；可提供具体监督目标。 |
| `/supervise audit`、`/supervise off` | 立即执行一次巡检，或关闭当前会话督导。 |

- 自动推进不会替你回答提问或批准计划。需要人决策时回到主会话确认。
- 右上角「角色与模型预设」可显式设置席位的 Provider 和 Model；未指定的席位跟随主会话模型。独立安装可用 `showSuperviseCapsule` 隐藏输入框开关；在套件中也可从会话模式菜单进入。
- 增量督导间隔为 1–20 次改动或执行类工具调用。先读有效的 `supervisorDefaults.stepAuditInterval`，未设时读插件 `defaultStepAuditInterval`，默认 4；保存角色或开关督导不会把默认值写成全局覆盖。
- 讨论纪要、契约和审计记录写入工作区的 `.agents/debate/`；它们与会话聊天记录不是同一处。

## 开发与验证

从仓库根目录安装依赖后，在本包目录运行 `npm run build` 和 `npm test`。界面验收分别核对讨论移交、Bot 遇审批停止推进、定时巡检和督导记录。

## 许可证

[MIT](./LICENSE)。
