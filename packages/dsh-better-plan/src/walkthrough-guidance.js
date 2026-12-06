import { isPlanModeActive } from '@local/dsh-better-shared/host';

export const WALKTHROUGH_SECTION_NAME = 'better-plan:walkthrough';
const WALKTHROUGH_MARKER = '<!-- dsh-better-plan:walkthrough-guidance -->';

export const DEFAULT_WALKTHROUGH_GUIDANCE = `${WALKTHROUGH_MARKER}
<walkthrough_guidance>
When you finish a **substantive work turn** (confirmed file or other supported durable changes; command-only checks do not qualify), conclude with a concise, factual **Work Summary (Walkthrough)** directly in your final response:
- **Changes Made**: Summarize key changes with verified workspace-relative file links (e.g., \`[filename](relative/path#L10-L25)\`) and action tags (\`[NEW]\` / \`[MODIFY]\` / \`[DELETE]\`) where helpful.
- **Verification**: Report the exact commands/tests actually run and their observed outcomes. Never claim unexecuted checks passed.
- **Remaining Risks / Next Steps**: Note any unverified edge cases or follow-up actions if applicable.

Skip this walkthrough structure for simple Q&A, explanations, or pure read-only lookups with no workspace changes.
</walkthrough_guidance>`;

/**
 * Inject walkthrough guidance when enabled and not currently in Plan Mode.
 * @param {any} assembly
 * @param {{ enabled?: boolean }} [options]
 */
export function applyWalkthroughGuidance(assembly, { enabled = true } = {}) {
  if (!enabled || !Array.isArray(assembly?.sections) || isPlanModeActive(assembly)) return false;
  const exists = assembly.sections.some(
    s => s?.name === WALKTHROUGH_SECTION_NAME || (typeof s?.text === 'string' && s.text.includes(WALKTHROUGH_MARKER)),
  );
  if (exists) return false;
  assembly.sections.push({
    name: WALKTHROUGH_SECTION_NAME,
    text: DEFAULT_WALKTHROUGH_GUIDANCE,
    interpolate: false,
  });
  return true;
}

/**
 * Build a steering prompt for `/walkthrough [focus]` using objective trail facts.
 * @param {string} focus
 * @param {any} [latestTrail]
 */
export function buildManualWalkthroughPrompt(focus, latestTrail) {
  const parts = [
    'Produce a clear, factual Markdown **Walkthrough (Work Trajectory Summary Report)** for the completed work in this session.',
    'Include: `# <Title>`, `## Changes Made` (with verified workspace-relative file links), `## Verification Results` (exact commands and observed results), and `## Follow-ups / Risks` (if any).',
  ];
  if (latestTrail) {
    const fileLines = (latestTrail.files ?? []).map((/** @type {any} */ f) => `- [${f.action}] ${f.path}`);
    const cmdLines = (latestTrail.commands ?? []).map((/** @type {any} */ c) => `- ${c.ok === null ? 'UNVERIFIED' : c.ok === false ? 'FAILED' : 'OK'}: ${c.command}`);
    if (fileLines.length > 0) parts.push('', 'Observed file changes in latest turn:', ...fileLines);
    if (cmdLines.length > 0) parts.push('', 'Observed commands in latest turn:', ...cmdLines);
  }
  const trimmed = String(focus ?? '').trim();
  if (trimmed && trimmed.toLowerCase() !== 'refresh') {
    parts.push('', `User focus: ${trimmed}`);
  }
  return parts.join('\n');
}
