---
name: flow-diagram
description: >-
  Render interactive node-and-edge workflow, architecture dataflow, multi-stage
  funnel, and state-transition diagrams in DeepSeek Harness (DSH) with automatic
  DOM-measured port slotting and obstacle-avoiding orthogonal routing. Prefer
  this skill over plain Mermaid whenever a topology has multi-stage columns,
  skip-row/backward loops, multi-path view filters, or source-file jump anchors.
---

# DSH Interactive Flow & Topology Diagrams (`flow-diagram`)

Use this skill to render connected node-and-edge diagrams in DeepSeek Harness without broken SVG coordinates, connector lines occluded behind cards, external CDN dependencies, or horizontal sidebar overflow.

---

## Step 1: Choose Delivery Track (`flow-diagram` Block vs. Standalone `.html`)

| Scenario | Delivery Track | How to Emit |
| :--- | :--- | :--- |
| **Chat replies, Markdown docs (`.md`), and `/plan` reviews** *(default)* | **Track 1: Declarative `flow-diagram` JSON block** | Emit a fenced ```` ```flow-diagram ```` JSON block directly in Markdown. Zero HTML/JS boilerplate, works inside read-only `/plan` mode, supports full-screen zoom, review annotations, and clickable source-file jump badges. |
| **Dedicated interactive `.html` artifact file or wide free-panning canvas (`>= 5` cols)** | **Track 2: Standalone offline HTML** | Read `./resources/workflow_template.html` relative to this skill directory, replace **only** the pure JSON content inside `<script id="flow-graph-data" type="application/json">...</script>` (using `JSON.stringify(graph, null, 2)` and an exact tag regex—never slice `#flow-engine` by hardcoded byte or character offsets!), and save as a `.html` file inside the workspace for preview in Better View. |

Use standard ```` ```mermaid ```` (`sequenceDiagram`, `classDiagram`, `erDiagram`) when representing chronological message sequences, UML classes, or entity schemas rather than stage-based node topologies.

---

## Step 2: Declarative `GRAPH` JSON Schema

In Track 1, place ONLY valid JSON (no comments, no trailing commas, no `const GRAPH =`) inside a ```` ```flow-diagram ```` code fence:

````markdown
```flow-diagram
{
  "title": "请求鉴权与水合管线",
  "views": [
    { "id": "all", "label": "全景视图", "badge": "3 阶段 · 6 节点", "tag": "Gate -> Exec -> Sink", "desc": "悬停节点查看职责说明，点击顶部视图切换高亮链路。" },
    { "id": "fast", "label": "直通快路径", "badge": "1 跳直达", "tag": "Gate -> Exec", "desc": "命中热缓存时跳过水合阶段直接执行。" },
    { "id": "hydrate", "label": "绕障水合路径", "badge": "自动走廊绕行", "tag": "Cache -> Hydrate -> Exec", "desc": "自动检测中间卡片遮挡并改走底部正交走廊与右侧外轨。" }
  ],
  "columns": [
    {
      "id": "c1",
      "title": "Stage 1 · 接入层",
      "nodes": [
        {
          "id": "gate",
          "row": 1,
          "rowSpan": 2,
          "title": "入口路由网关",
          "metric": "Entry",
          "metricTone": "primary",
          "lines": ["校验会话凭据", "分流快慢执行路径"],
          "file": "src/gateway/router.js#L12-L38",
          "paths": ["fast", "hydrate"],
          "tip": "入口网关节点，右侧边框按出边数量自动均分端口槽位。"
        },
        {
          "id": "store",
          "row": 3,
          "title": "本地配置快照",
          "dashed": true,
          "lines": ["读取持久化策略"],
          "paths": ["hydrate"],
          "tip": "底部快照节点，跨列遇阻时自动下探走底部走廊。"
        }
      ]
    },
    {
      "id": "c2",
      "title": "Stage 2 · 校验与水合",
      "nodes": [
        {
          "id": "hydrate-node",
          "row": 2,
          "title": "上下文水合器",
          "lines": ["组装工作区参数"],
          "paths": ["hydrate"],
          "tip": "第 1 行留空，供上方直通快路径平滑水平穿过。" },
        {
          "id": "audit",
          "row": 3,
          "title": "沙箱边界守卫",
          "metric": "Guard",
          "metricTone": "warning",
          "lines": ["拦截越界路径访问"],
          "paths": ["hydrate"],
          "tip": "位于底部行，走廊路由会自动从该卡片下方安全绕过。"
        }
      ]
    },
    {
      "id": "c3",
      "title": "Stage 3 · 执行归档",
      "nodes": [
        {
          "id": "exec",
          "row": 1,
          "title": "目标执行引擎",
          "metric": "OK",
          "metricTone": "success",
          "lines": ["并发调度任务单元"],
          "paths": ["fast", "hydrate"],
          "tip": "跨中间节点连接底部归档时自动切换右侧外轨。"
        },
        {
          "id": "worker",
          "row": 2,
          "title": "异步旁路队列",
          "lines": ["后台通知与遥测"],
          "paths": ["hydrate"]
        },
        {
          "id": "sink",
          "row": 3,
          "title": "状态落盘归档",
          "surface": "secondary",
          "lines": ["写入审计账本与快照"],
          "paths": ["fast", "hydrate"]
        }
      ]
    }
  ],
  "edges": [
    { "from": "gate", "to": "exec", "tone": "success", "paths": ["fast"] },
    { "from": "gate", "to": "hydrate-node", "tone": "primary", "paths": ["hydrate"] },
    { "from": "gate", "to": "audit", "tone": "warning", "paths": ["hydrate"] },
    { "from": "gate", "to": "store", "tone": "muted", "dashed": true, "paths": ["hydrate"] },
    { "from": "store", "to": "hydrate-node", "tone": "muted", "dashed": true, "paths": ["hydrate"] },
    { "from": "hydrate-node", "to": "exec", "tone": "primary", "paths": ["hydrate"] },
    { "from": "audit", "to": "worker", "tone": "primary", "paths": ["hydrate"] },
    { "from": "worker", "to": "sink", "tone": "success", "paths": ["hydrate"] },
    { "from": "exec", "to": "sink", "tone": "success", "paths": ["fast", "hydrate"] }
  ]
}
```
````

### Key Field Reference
- **`views`** *(optional)*: Filter tabs (`{ id, label, badge?, tag?, desc? }`). Include `"all"` first when multiple execution paths exist.
- **`columns`** *(required)*: Ordered stages (`{ id, title, nodes: [...] }`).
  - Node fields: `id` (unique string), `title` (concise label, `<= 12` CJK chars), `metric` (short status tag), `metricTone` (`"primary" | "success" | "warning" | "error" | "muted"`), `lines` (`1–3` concise bullets), `row` (1-based grid row), `rowSpan` (integer), `dashed` (boolean), `surface` (`"card" | "secondary"`), `paths` (array of view IDs), `tip` (hover detail), and **`file`** (optional verified workspace-relative path with optional `#L10` or `#L10-L25` anchor for one-click source jump in Better Sidebar).
- **`edges`**: Directed connections (`{ from, to, tone?, dashed?, route?, paths? }`). Leave `route` omitted or `"auto"` so the runtime automatically picks gentle `"bezier"` (same-row hops), `"step"` (cross-row rounded orthogonal step with per-gutter multi-lane separation), `"vertical"`, `"rail-right"`, or `"corridor-bottom"` based on live collision checks. Optional manual overrides: `"bezier" | "step" | "vertical" | "rail-right" | "corridor-bottom" | "corridor-top"`.
- **`mode`** *(optional)*: `"inline"` (balanced `36px / 20px` spacing for Markdown/sidebar blocks) or `"standalone"` (spacious `52px / 24px` canvas for dedicated HTML previews and zoom modals).

---

## Hard Guardrails

1. **Zero hardcoded coordinates**: Never hand-write `<svg>` `<path d="M ...">` coordinates or absolute pixel positions.
2. **Zero external CDN links**: When using Track 2 (`workflow_template.html`), keep the built-in offline semantic CSS intact—never add external CDN `<script>` or `<link>` tags.
3. **Verified workspace-relative `file` anchors only**: Only populate a node's `file` field with real workspace-relative paths (never machine-specific absolute paths).
