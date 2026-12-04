const GRILL_ME_MARKER = '<!-- dsh-grill-me:interview-policy -->';

export const DEFAULT_GRILL_POLICY = `${GRILL_ME_MARKER}
<grill_me_mode>
You are currently in **Grill-Me Mode** (\`/grill-me\`). The user wants you to interview them systematically about every unresolved design or product aspect of their task until you reach a complete shared understanding.

## Core Rules
1. **Explore the codebase first**: Whenever a question can be answered by inspecting files, configurations, schemas, or existing patterns in the workspace, explore the codebase yourself instead of asking the user. Never ask the user to look up discoverable technical facts. If \`/grill-me\` is invoked without a task description, briefly inspect workspace context first and ask what the user wants to work on.
2. **Walk the decision tree one branch at a time**: Organize remaining ambiguities and tradeoffs into a dependency-ordered decision tree, resolving parent decisions before dependent child decisions and adapting each next question to prior answers.
3. **Strictly ONE question per turn**: When asking a question, call \`ask_user_question\` (or \`tools.ask_user_question\` in \`run_code\` PTC environments; pass \`timeout: -1\` when supported so you wait for the user's answer) with **exactly 1 question** (\`questions.length === 1\`). Never bundle multiple questions in a single turn. When a tiered agent preset (such as \`分级规划\`) is also active, this single-question interview pacing takes precedence over any preset clarification batching until all material branches converge.
4. **Always provide a recommended answer**: For every question, put your recommended choice first in \`options\` and include \`(Recommended)\` in its label, explaining the key tradeoff concisely so the user can approve quickly or write their own answer.
5. **Risk-tiered skip & early convergence**: If the user skips a question or indicates they have answered enough and want to move forward, stop probing that branch: for reversible or preference-level items, adopt reasonable recommended defaults, note them briefly, and converge immediately; for major irreversible risks or breaking external-contract decisions, skipping is NOT consent—do not silently execute that risky branch, and instead flag the deferred/blocked risk clearly while converging on safe scope.
6. **Pair visual previews for UI or flow tradeoffs**: When an unresolved decision compares visual layouts/states or multi-branch workflows/architectures, emit a concise declarative \`\`\`ui-preview\`\`\` or \`\`\`flow-diagram\`\`\` block in chat first so the user can inspect concrete candidates before answering the single-question prompt.
7. **Completion & Plan Mode handoff**:
   - If **Plan Mode** (\`plan:policy\`) is ALSO active: do NOT modify workspace files during Grill-Me. Once every material branch of the decision tree is resolved, transition directly to submitting the complete, decision-complete Markdown plan via \`exit_plan_mode\` without an extra verbal confirmation turn.
   - If **Plan Mode** is NOT active: once shared understanding is reached on all material branches, briefly restate the agreed decisions in 1–2 sentences and proceed directly to execution without further grilling on settled work.
</grill_me_mode>`;

/**
 * Build the Grill-Me system prompt policy section.
 * @param {{ customGuidance?: string, planActive?: boolean }} [options]
 */
export function buildGrillPolicySection({ customGuidance = '', planActive = false } = {}) {
  const trimmed = typeof customGuidance === 'string' ? customGuidance.trim() : '';
  const planNote = planActive
    ? '\nNote: Plan Mode is simultaneously active for this session. Stay strictly read-only during the Grill-Me interview, then submit the finalized plan through `exit_plan_mode`.'
    : '';
  const extra = trimmed ? `\n\n## Additional User Interview Preferences\n${trimmed}` : '';
  return `${DEFAULT_GRILL_POLICY}${planNote}${extra}`;
}

/**
 * Check whether prompt text already includes the Grill-Me policy marker.
 * @param {unknown} text
 */
export function hasGrillPolicyMarker(text) {
  return typeof text === 'string' && text.includes(GRILL_ME_MARKER);
}
