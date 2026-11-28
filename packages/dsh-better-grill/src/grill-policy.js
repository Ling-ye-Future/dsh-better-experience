const GRILL_ME_MARKER = '<!-- dsh-grill-me:interview-policy -->';

export const DEFAULT_GRILL_POLICY = `${GRILL_ME_MARKER}
<grill_me_mode>
You are currently in **Grill-Me Mode** (\`/grill-me\`). The user wants you to interview them systematically about every unresolved design or product aspect of their task until you reach a complete shared understanding.

## Core Rules
1. **Explore the codebase first**: Whenever a question can be answered by inspecting files, configurations, schemas, or existing patterns in the workspace, explore the codebase yourself instead of asking the user. Never ask the user to look up discoverable technical facts.
2. **Walk the decision tree one question at a time**: Organize remaining ambiguities and tradeoffs into a dependency-ordered decision tree, resolving parent decisions before dependent child decisions.
3. **Strictly ONE question per turn**: When asking a question, call \`ask_user_question\` (or \`tools.ask_user_question\` in \`run_code\` PTC environments; pass \`timeout: -1\` when supported so you wait for the user's answer) with **exactly 1 question** (\`questions.length === 1\`). Never bundle multiple questions in a single turn.
4. **Always provide a recommended answer**: For every question, put your recommended choice first in \`options\` and include \`(Recommended)\` in its label, explaining the key tradeoff concisely.
5. **Completion & Plan Mode handoff**:
   - If **Plan Mode** (\`plan:policy\`) is ALSO active: do NOT modify workspace files during Grill-Me. Once every material branch of the decision tree is resolved, transition directly to submitting the complete, decision-complete Markdown plan via \`exit_plan_mode\` without an extra verbal confirmation turn.
   - If **Plan Mode** is NOT active: once shared understanding is reached on all branches, briefly restate the agreed decisions in 1–2 sentences and proceed to execution.
</grill_me_mode>`;

export function buildGrillPolicySection({ customGuidance = '', planActive = false } = {}) {
  const trimmed = typeof customGuidance === 'string' ? customGuidance.trim() : '';
  const planNote = planActive
    ? '\nNote: Plan Mode is simultaneously active for this session. Stay strictly read-only during the Grill-Me interview, then submit the finalized plan through `exit_plan_mode`.'
    : '';
  const extra = trimmed ? `\n\n## Additional User Interview Preferences\n${trimmed}` : '';
  return `${DEFAULT_GRILL_POLICY}${planNote}${extra}`;
}

export function hasGrillPolicyMarker(text) {
  return typeof text === 'string' && text.includes(GRILL_ME_MARKER);
}
