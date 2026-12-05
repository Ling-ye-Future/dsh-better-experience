# Better Tools Ctrl · 工具、MCP 与 Skill 三层权限控制

`@local/dsh-better-tools-ctrl` 为 DeepSeek Harness（DSH）提供 **Global → Workspace → Session（+ Subagent 级联）** 三层能力权限控制，统一管理内置/扩展工具、MCP Server 及子工具、以及 Skills。

## 核心功能

- **统一三层三态继承（`inherit` / `allow` / `deny`）**：
  - 在 **全局（Global）** 设基线策略，在 **工作区（Workspace）** 按规范化目录路径覆写，在 **会话（Session）** 内实时调整。
  - 下层既可以收紧上层权限，也可以显式重新开启上层禁用的能力，并支持一键重置回继承态。
  - **Subagent 自动级联**：子代理会话自动继承父会话的解析策略，同时允许在子代理层单独覆写。
- **两级工具分类 + 搜索与批量操作**：
  - **一级分组**：DSH 自带内置工具（`@deepseek-ai/dsh-tool-*`）统一归入「DSH 内置工具」一个大类；第三方扩展仍按归属插件名各自成组，无法识别归属的落入「第三方 / 其他插件工具」。
  - **二级分组**：只保留三个粗类——文件与检索、执行与终端、协作与规划；某个一级分组下只有一类时不再显示二级标题，工具行直接平铺。
  - **分组默认折叠**：工具与 MCP 的分类默认收起，只显示分组标题、计数与批量按钮；搜索或切换「仅覆写 / 仅禁用」时命中的分组自动展开，清空后回到折叠，手动点开的分组会保留自己的状态。
  - 支持关键词检索、状态筛选（全部 / 仅覆写 / 仅禁用）以及分组级全开、全关与重置。
- **MCP Server + 子工具两级控制**：
  - 支持对整个 MCP Server 统一开关，也支持展开后对单个 `mcp__<server>__<tool>` 子工具做同层更精细的覆写。
- **Skill 静默与硬拦截**：
  - 禁用的工具与 MCP 工具会从 `system-prompt/assemble` 剔除，并通过 `tools.restrict({ deny })` 与 `tools.guard` 双重硬拦截。
  - 禁用的 Skill 会通过作用域影分身设为 `{ modelInvocable: false, userInvocable: true }` 并拦截模型主动调用，同时保留用户手动 `/skill` 触发。
- **`dsh-better-sidebar` 优先桥接 + 设置页**：
  - 检测到 `dsh-better-sidebar` 时优先注册为单一侧栏标签页，未安装时自动回退到 DSH 原生右侧边栏。
  - 在「设置 → 工具控制」提供全局与工作区管理及 JSON 导入/导出。
- **无侵入集中持久化**：
  - 规则以原子写入方式保存在 `$DSH_HOME/dsh-better-tools-ctrl/rules.json`，不污染业务仓库目录。

## 安装与使用

- 作为 `@local/dsh-better-experience` 聚合套件内嵌子包自动生效；也可单独安装 `dist/dsh-better-tools-ctrl-<版本>.tgz`。
- 在右侧边栏打开「工具控制」管理当前会话 / 当前工作区 / 全局默认策略，或在「设置 → 工具控制」统一管理各工作区规则与导入导出配置。

## 开发与验证

在仓库根目录执行：

```bash
npm run build:tools-ctrl
node scripts/run-tests.mjs --filter tools-ctrl
```

## 许可证

[MIT](./LICENSE)
