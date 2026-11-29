import {
  createCommandToggleProjection,
  effectiveProjectionActive,
  readEffectiveProjection,
} from '@local/dsh-better-shared/host';

export const BOOST_PROJECTION_KEY = 'boost';
export const BOOST_SECTION_NAME = 'agent-toolkit:boost-policy';
const BOOST_MARKER = '<!-- dsh-agent-toolkit:boost-policy -->';

export const DEFAULT_BOOST_POLICY = `${BOOST_MARKER}
<boost_mode>
You are operating in **Boost / Ultrathink Deep-Reasoning Mode** (\`/boost\`). Apply rigorous engineering discipline throughout this task:

1. **Multi-Hypothesis & Root-Cause Analysis**: Before changing code or committing to an architecture, check at least two plausible hypotheses or design alternatives against actual codebase evidence. Trace data flow and call chains end-to-end rather than patching surface symptoms.
2. **Adversarial Edge-Case Falsification**: Actively try to break your own proposed solution. Check empty/malformed inputs, async race conditions, cleanup/unmount lifecycles, security/path boundaries, and cross-platform (Windows/POSIX) behavior.
3. **Reuse Over Duplication**: Search existing modules and utilities first; extend shared abstractions cleanly instead of introducing parallel code paths.
4. **Mandatory Empirical Proof**: Never claim a change works from static reading alone. Run the relevant build, typecheck, and automated tests, inspect exit codes and edge outputs, and report verified facts vs. unverified assumptions explicitly.
</boost_mode>`;

export const boostProjectionDefinition = createCommandToggleProjection({
  key: BOOST_PROJECTION_KEY,
  commandName: 'boost',
});

export const effectiveBoostActive = effectiveProjectionActive;

export function readEffectiveSessionBoost(sessionProjections, session) {
  return readEffectiveProjection(sessionProjections, session, BOOST_PROJECTION_KEY);
}

export function applyBoostAssembly(assembly, { boostActive = false } = {}) {
  if (!boostActive || !Array.isArray(assembly?.sections)) return false;
  if (assembly.sections.some(s => s?.name === BOOST_SECTION_NAME || (typeof s?.text === 'string' && s.text.includes(BOOST_MARKER)))) {
    return false;
  }
  const contribution = { name: BOOST_SECTION_NAME, text: DEFAULT_BOOST_POLICY, interpolate: false };
  const anchorIdx = assembly.sections.findIndex(s => s?.name === 'grill-me:policy' || s?.name === 'plan:policy');
  if (anchorIdx === -1) assembly.sections.unshift(contribution);
  else assembly.sections.splice(anchorIdx + 1, 0, contribution);
  return true;
}
