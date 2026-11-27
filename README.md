# DSH Better Experience · 使用体验增强套件

本仓库采用 Monorepo 多包结构，为 DeepSeek Harness（DSH `>=0.2.2-rc.5`）提供三款独立增强插件以及收口全部 11 款核心体验能力的聚合组合包：

## 包含插件架构

| 包名 | 类型 | 说明 |
| --- | --- | --- |
| `@local/dsh-grill-me` | **独立插件** | 将 Antigravity `/grill-me` 决策树单题澄清机制带入 DSH，并在输入框右下角提供 `[⚡ P&G \| Plan \| Grill]` 一键双开胶囊开关，计划获批自动联动退出。 |
| `@local/dsh-agent-toolkit` | **全新独立插件** | 集中移植无侵入按轮代码快照与 `/rewind` 时光机回滚、Codex 风格 `/review` 只读分级代码审查、分层项目记忆（`/init`、`/remember`、`/learn`）以及 `/boost` 深度推演胶囊与侧栏工具箱。 |
| `@local/dsh-better-view` | **独立插件** | 基于 `dsh-better-sidebar` 的 Antigravity 风格文档与交互式 HTML 预览器，覆盖 Markdown、Workflow、Skill、Rule 及交互式 HTML 架构图，支持自适应缩放、Mermaid/KaTeX、批注及「预览 ↔ 编辑」双模切换。 |
| `@local/dsh-better-experience` | **聚合主插件** | 内嵌本地插件并声明 npm 依赖，统一挂载全部 11 款插件及套件状态面板，自带防重挂载守卫。 |

## 构建与测试

```powershell
npm install
npm test
```

执行完成后，`dist/` 目录下将生成四份独立可安装的 `.tgz` 归档及 `SHA256SUMS.txt`：
- `dist/dsh-grill-me-0.1.1.tgz`
- `dist/dsh-better-view-0.1.2.tgz`
- `dist/dsh-agent-toolkit-0.1.0.tgz`
- `dist/dsh-better-experience-0.1.3.tgz`

## 安装示例

```powershell
# 单独安装新增功能插件
dsh plugin --profile desktop add "./dist/dsh-grill-me-0.1.1.tgz"
dsh plugin --profile desktop add "./dist/dsh-better-view-0.1.2.tgz"
dsh plugin --profile desktop add "./dist/dsh-agent-toolkit-0.1.0.tgz"

# 或在任意环境一键安装全量体验增强套件（自动兼容已有独立插件，不重复挂载）
dsh plugin --profile desktop add "./dist/dsh-better-experience-0.1.3.tgz"
```
