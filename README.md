# DSH Better Experience · 使用体验增强套件

本仓库采用 Monorepo 多包结构，为 DeepSeek Harness（DSH `>=0.2.2-rc.5`）提供两款全新独立插件以及收口全部 10 款核心体验能力的聚合组合包：

## 包含插件架构

| 包名 | 类型 | 说明 |
| --- | --- | --- |
| `@local/dsh-grill-me` | **全新独立插件** | 将 Antigravity `/grill-me` 决策树单题澄清机制带入 DSH，并在输入框右下角提供 `[⚡ Plan+Grill \| Plan \| Grill]` 一键双开胶囊开关，计划获批自动联动退出。 |
| `@local/dsh-better-view` | **全新独立插件** | 基于 `dsh-better-sidebar` 的 Antigravity 风格文档预览器，覆盖通用 Markdown、Workflow（`.agent(s)/workflows/*.md` 含 `// turbo`）、Skill（`SKILL.md`）、Rule（`AGENTS.md` / `GEMINI.md` / `rules/*.md`），支持 Carousel 轮播、按需 Mermaid/KaTeX、行号跳转、划选引用/逐块批注及「预览 ↔ 编辑」双模切换。 |
| `@local/dsh-better-experience` | **聚合主插件** | 内嵌本地插件 `vendor/*.tgz` 并声明 npm 依赖，统一挂载：`dsh-better-sidebar`、`@local/dsh-better-plan`、`@local/dsh-better-ssh`、`@local/dsh-git-scm`、`dsh-capability-panel`、`dsh-notice`、`dsh-preset-collaboration-prompt`、`dsh-context` 以及上述两款新插件，自带防重挂载守卫与设置页套件概览。 |

## 构建与测试

```powershell
npm install
npm test
```

执行完成后，`dist/` 目录下将生成三份独立可安装的 `.tgz` 归档及 `SHA256SUMS.txt`：
- `dist/dsh-grill-me-0.1.0.tgz`
- `dist/dsh-better-view-0.1.0.tgz`
- `dist/dsh-better-experience-0.1.0.tgz`

## 安装示例

```powershell
# 单独安装两款新功能插件（适用于已装好其余 8 款插件的现有 desktop profile）
dsh plugin --profile desktop add "./dist/dsh-grill-me-0.1.0.tgz"
dsh plugin --profile desktop add "./dist/dsh-better-view-0.1.0.tgz"

# 或在任意环境一键安装全量体验增强套件（自动兼容已有独立插件，不重复挂载）
dsh plugin --profile desktop add "./dist/dsh-better-experience-0.1.0.tgz"
```
