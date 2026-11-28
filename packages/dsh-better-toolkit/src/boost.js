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

const stateSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid boost projection state');
    const running = val.running === null || val.running === undefined
      ? null
      : (typeof val.running === 'object'
        && typeof val.running.commandId === 'string'
        && typeof val.running.wanted === 'boolean'
        ? { commandId: val.running.commandId, wanted: val.running.wanted }
        : (() => { throw new TypeError('Invalid boost running state'); })());
    if (typeof val.active !== 'boolean') throw new TypeError('Invalid boost.active');
    if (val.wanted !== null && typeof val.wanted !== 'boolean') throw new TypeError('Invalid boost.wanted');
    if (typeof val.inStep !== 'boolean') throw new TypeError('Invalid boost.inStep');
    return {
      active: val.active,
      wanted: val.wanted,
      running,
      inStep: val.inStep,
    };
  },
};

const viewSchema = {
  parse(val) {
    if (!val || typeof val !== 'object' || typeof val.active !== 'boolean' || typeof val.pending !== 'boolean') {
      throw new TypeError('Invalid boost projection view');
    }
    return { active: val.active, pending: val.pending };
  },
};

export const boostProjectionDefinition = {
  key: BOOST_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema,
  init: () => ({
    active: false,
    wanted: null,
    running: null,
    inStep: false,
  }),
  apply(state, event) {
    if (!event || typeof event.type !== 'string') return state;

    if (event.type === 'step/start') {
      const nextActive = state.wanted !== null ? state.wanted : state.active;
      if (state.inStep && nextActive === state.active && state.wanted === null) return state;
      return {
        ...state,
        inStep: true,
        active: nextActive,
        wanted: null,
      };
    }

    if (event.type === 'step/end') {
      return state.inStep ? { ...state, inStep: false } : state;
    }

    if (event.type === 'command/run' && event.data?.name === 'boost') {
      if (typeof event.data.commandId !== 'string') return state;
      const wanted = String(event.data.args ?? '').trim() !== 'off';
      return {
        ...state,
        running: { commandId: event.data.commandId, wanted },
      };
    }

    if (event.type === 'command/done' && state.running && event.data?.commandId === state.running.commandId) {
      if (event.data.kind !== 'success') {
        return { ...state, running: null };
      }
      const target = state.running.wanted;
      if (!state.inStep) {
        return {
          ...state,
          active: target,
          wanted: null,
          running: null,
        };
      }
      return {
        ...state,
        wanted: target === state.active ? null : target,
        running: null,
      };
    }

    return state;
  },
  wire: {
    viewSchema,
    view(state) {
      const wanted = state.running?.wanted ?? state.wanted;
      return {
        active: state.active,
        pending: wanted !== null && wanted !== state.active,
      };
    },
  },
};

export function effectiveBoostActive(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(view.pending ? !view.active : view.active);
}

export function readEffectiveSessionBoost(sessionProjections, session) {
  if (!sessionProjections || !session) return false;
  const state = sessionProjections.stateOf?.(session, BOOST_PROJECTION_KEY);
  if (!state) return false;
  const wanted = state.running?.wanted ?? state.wanted;
  return wanted !== null ? wanted : Boolean(state.active);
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
