import { isPlanModeActive } from '@local/dsh-better-shared/host';

export { isPlanModeActive };

export const PLAN_GUIDANCE_SECTION = 'better-plan:structure';

export const DEFAULT_PLAN_GUIDANCE = [
  'Structure the Markdown passed to `exit_plan_mode` by task complexity so it is fast for the user to review and unambiguous to execute:',
  '',
  '- **Simple / single-point / read-only tasks (L0)**: keep the plan concise (`# Title`, brief summary/goal, flat steps, and concise verification). Omit unnecessary boilerplate headings.',
  '- **Multi-file, architectural, or risky tasks (L1/L2)**: organize the plan with these clear sections:',
  '  1. `# <Title>` followed by `## Goal Description` (scope, objective, and key constraints).',
  '  2. `## User Review Required` and/or `## Open Questions` (when applicable): front-load breaking changes, irreversible actions, risky assumptions, or user-owned decisions using GFM callouts (`> [!CAUTION]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!TIP]`, `> [!NOTE]`).',
  '  3. Include a ```` ```mermaid ```` diagram (`sequenceDiagram`, `erDiagram`, or simple linear `flowchart`) when interactions or simple flows are clearer visually; for multi-stage column architectures, skip-row/backward loops, or multi-path view filters, prefer a declarative ```` ```flow-diagram ```` JSON block (`{ "title"?, "views"?: [{ "id", "label", "badge"?, "tag"?, "desc"? }], "columns": [{ "id", "title", "nodes": [{ "id", "title", "metric"?, "metricTone"?, "lines"?, "file"?, "paths"?, "tip"? }] }], "edges": [{ "from", "to", "tone"?, "dashed"?, "paths"? }] }`, where `file` may reference verified workspace `relative/path#L10-L25`).',
  '     - **Ship the diagram inside the reviewed Markdown.** Emit the real ```` ```mermaid ```` / ```` ```flow-diagram ```` block in the text passed to `exit_plan_mode`; never replace it with "see the diagram above", a screenshot, or a path to a preview file. The block is the reviewable artifact and renders without any running task.',
  '  4. A visual draft the user already approved becomes a declarative ```` ```ui-preview ```` block, in the plan and in Chat alike: `{ "id", "version", "title"?, "layout"?: "rows" | "grid", "maxRows"?, "note"?, "items": [{ "label", "value"?, "badge"?, "tone"?: "neutral" | "info" | "success" | "warning" | "error", "selected"? }] }`. Put the full specification of the revision the user picked into the reviewed Markdown; in Chat, discuss the draft by its `id` and `version`. The block renders a bounded canvas with zoom and never starts the UI it describes.',
  '  5. `## Proposed Changes`: group by `### <Subsystem>`, and break work down per file with action-prefixed headings such as `#### [MODIFY] [filename](relative/path#L10-L25)`, `#### [NEW] [filename](relative/path)`, or `#### [DELETE] [filename](relative/path)`. Prefer verified workspace-relative paths or workspace `file://` URLs with line anchors when inspected.',
  '  6. `## Verification Plan`: separate `### Automated Tests` (exact commands and expected checks) from `### Manual Verification` (step-by-step acceptance checks).',
  '  7. Use `$...$` / `$$...$$` LaTeX math only for genuine formulas or complexity expressions.',
  '  8. **In-Place Plan Revision & Reuse**: When revising a plan within the same planning cycle (e.g., after inline review comments or user feedback), evolve the previous plan in place—preserving agreed goals, decisions, and unchanged sections while updating only the affected parts. Submit the revised Markdown directly via `exit_plan_mode` rather than creating duplicate workspace plan files (such as `plan-v2.md` or `plan_revised.md`). If the user explicitly asked to save a plan file in the workspace, overwrite that same file path on revisions instead of creating new files.',
].join('\n');

export function buildPlanGuidance(customGuidance = '') {
  const extra = typeof customGuidance === 'string' ? customGuidance.trim() : '';
  return extra ? `${DEFAULT_PLAN_GUIDANCE}\n\n${extra}` : DEFAULT_PLAN_GUIDANCE;
}

function isActivePlanPolicy(section) {
  return section?.name === 'plan:policy' && typeof section.text === 'string' && section.text.trim() !== '';
}

export function applyPlanGuidance(assembly, { enabled = true, customGuidance = '' } = {}) {
  if (!enabled || !isPlanModeActive(assembly)) return false;
  if (assembly.sections.some(section => section?.name === PLAN_GUIDANCE_SECTION)) return false;
  const text = buildPlanGuidance(customGuidance);
  if (!text) return false;
  const policyIndex = assembly.sections.findIndex(isActivePlanPolicy);
  const contribution = { name: PLAN_GUIDANCE_SECTION, text, interpolate: false };
  if (policyIndex === -1) assembly.sections.push(contribution);
  else assembly.sections.splice(policyIndex + 1, 0, contribution);
  return true;
}
