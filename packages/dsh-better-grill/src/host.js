import z from '@deepseek-ai/schemastery';
import { buildGrillPolicySection, hasGrillPolicyMarker } from './grill-policy.js';
import { isPlanModeActive } from './plan-detect.js';

export const GRILL_PROJECTION_KEY = 'grill';
export const GRILL_SECTION_NAME = 'grill-me:policy';

export const Config = z.object({
  autoExitWithPlan: z.boolean().default(true).volatile()
    .description('Automatically exit Grill-Me mode when Plan Mode exits (e.g. after plan approval).'),
  showComposerCapsule: z.boolean().default(true).volatile()
    .description('Display the P&G collaboration capsule in the session composer toolbar.'),
  customGrillPrompt: z.string().max(2000).default('').volatile()
    .description('Optional additional instructions appended while Grill-Me mode is active.'),
});

function readVolatile(value, fallback) {
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return resolved === undefined ? fallback : resolved;
}

function readService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined) return direct;
  } catch {
    // Uninjected Cordis property access throws; fall back to optional ctx.get.
  }
  try {
    return ctx?.get?.(name, false);
  } catch {
    return undefined;
  }
}

const stateSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid grill projection state');
    const running = val.running === null || val.running === undefined
      ? null
      : (typeof val.running === 'object'
        && typeof val.running.commandId === 'string'
        && typeof val.running.wanted === 'boolean'
        ? { commandId: val.running.commandId, wanted: val.running.wanted }
        : (() => { throw new TypeError('Invalid grill running state'); })());
    if (typeof val.active !== 'boolean') throw new TypeError('Invalid grill.active');
    if (val.wanted !== null && typeof val.wanted !== 'boolean') throw new TypeError('Invalid grill.wanted');
    if (typeof val.inStep !== 'boolean') throw new TypeError('Invalid grill.inStep');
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
      throw new TypeError('Invalid grill projection view');
    }
    return { active: val.active, pending: val.pending };
  },
};

export const grillProjectionDefinition = {
  key: GRILL_PROJECTION_KEY,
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
      if (!state.inStep) return state;
      return { ...state, inStep: false };
    }

    if (event.type === 'command/run' && event.data?.name === 'grill-me') {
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

    // Linked lifecycle: when Plan Mode exits (e.g. after exit_plan_mode approval or /plan off),
    // automatically clear Grill-Me so implementation steps proceed without further grilling.
    if (event.type === 'plan/mode' && event.data?.active === false) {
      if (!state.active && state.wanted === null) return state;
      return {
        ...state,
        active: false,
        wanted: null,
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

export function effectiveProjectionActive(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(view.pending ? !view.active : view.active);
}

function readEffectiveSessionGrill(sessionProjections, session) {
  if (!sessionProjections || !session) return false;
  const state = sessionProjections.stateOf?.(session, GRILL_PROJECTION_KEY);
  if (!state) return false;
  const wanted = state.running?.wanted ?? state.wanted;
  return wanted !== null ? wanted : Boolean(state.active);
}

export function applyGrillAssembly(assembly, { grillActive = false, customGuidance = '' } = {}) {
  if (!grillActive || !Array.isArray(assembly?.sections)) return false;
  if (assembly.sections.some(section => section?.name === GRILL_SECTION_NAME || hasGrillPolicyMarker(section?.text))) {
    return false;
  }
  const planActive = isPlanModeActive(assembly);
  const text = buildGrillPolicySection({ customGuidance, planActive });
  const contribution = { name: GRILL_SECTION_NAME, text, interpolate: false };
  const planIdx = assembly.sections.findIndex(s => s?.name === 'plan:policy' && typeof s.text === 'string' && s.text.trim() !== '');
  if (planIdx === -1) assembly.sections.unshift(contribution);
  else assembly.sections.splice(planIdx + 1, 0, contribution);
  return true;
}

async function buildSteerUserMessage(rawText, attachments) {
  const content = [
    ...(Array.isArray(attachments) ? attachments : []),
    ...(rawText ? [{ type: 'text', text: rawText }] : []),
  ];
  try {
    const llmMod = await import('@deepseek-ai/dsh-llm');
    if (typeof llmMod.createUserMessage === 'function') {
      return llmMod.createUserMessage({ content, source: { kind: 'user' } });
    }
  } catch {
    // Fallback for lightweight unit-test environments without @deepseek-ai/dsh-llm installed.
  }
  return {
    role: 'user',
    content,
    source: { kind: 'user' },
  };
}

function checkAdmission(connection, req) {
  if (!connection) return undefined;
  if (typeof connection.admit === 'function') {
    const outcome = connection.admit(req);
    if (outcome && typeof outcome === 'object' && typeof outcome.rejection === 'number') {
      return outcome.rejection;
    }
    return undefined;
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req);
  }
  return undefined;
}

async function readJsonBody(req, maxBytes = 16_384) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > maxBytes) throw new Error('Request payload too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function resolveSessionAgent(ctx, sessionId) {
  const typert = readService(ctx, 'typert');
  if (typeof typert?.lookups?.resolve === 'function') {
    return typert.lookups.resolve('agent', sessionId);
  }
  const direct = readService(ctx, 'agents')?.get?.(sessionId);
  if (direct) return direct;
  throw new Error(`Unable to resolve live agent for session "${sessionId}"`);
}

function readModeSnapshot(ctx, sessionId) {
  const sessions = readService(ctx, 'sessions');
  const projections = readService(ctx, 'sessionProjections');
  const session = sessions?.get?.(sessionId);
  if (!session || !projections) {
    return {
      plan: { active: false, pending: false },
      grill: { active: false, pending: false },
    };
  }
  const snap = projections.snapshot(session, ['plan', GRILL_PROJECTION_KEY]);
  return {
    plan: snap?.values?.plan ?? { active: false, pending: false },
    grill: snap?.values?.[GRILL_PROJECTION_KEY] ?? { active: false, pending: false },
  };
}

export function apply(ctx, rawConfig) {
  const customRef = rawConfig?.customGrillPrompt;
  const getCustomGuidance = () => {
    const val = readVolatile(customRef, '');
    return typeof val === 'string' ? val : '';
  };
  const getCfg = () => ({
    autoExitWithPlan: readVolatile(rawConfig?.autoExitWithPlan, true) !== false,
    showComposerCapsule: readVolatile(rawConfig?.showComposerCapsule, true) !== false,
  });

  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['sessionProjections'], (projScope) => {
    projScope.sessionProjections.register(grillProjectionDefinition);
  });

  ctx.inject(['systemPrompt', 'sessionProjections'], (promptScope) => {
    if (typeof promptScope?.on !== 'function') return;
    const dispose = promptScope.on('system-prompt/assemble', (assembly, context, next) => {
      const session = context?.agent?.session;
      const runApply = () => {
        const grillActive = readEffectiveSessionGrill(promptScope.sessionProjections, session);
        applyGrillAssembly(assembly, {
          grillActive,
          customGuidance: getCustomGuidance(),
        });
      };
      runApply();
      const result = next();
      if (result && typeof result.then === 'function') {
        return result.then((value) => {
          runApply();
          return value;
        });
      }
      runApply();
      return result;
    });
    if (typeof promptScope.effect === 'function') {
      promptScope.effect(() => dispose, 'dsh-grill-me: system prompt interview policy');
    }
  });

  ctx.inject(['commands'], (cmdScope) => {
    const unregister = cmdScope.commands.register({
      name: 'grill-me',
      description: 'Enter or leave Grill-Me decision-tree interview mode',
      input: {
        hint: '[off|message]',
        attachments: true,
      },
      handler: async ({ agent, rawInput, attachments = [] }) => {
        const message = String(rawInput ?? '').trim();
        if (message === 'off' && attachments.length > 0) {
          return {
            kind: 'error',
            text: 'Attachments cannot accompany /grill-me off.',
          };
        }
        if (message === 'off') {
          return {
            kind: 'success',
            text: 'Grill-Me mode off.',
          };
        }
        if ((message !== '' || attachments.length > 0) && typeof agent?.steer === 'function') {
          const userMsg = await buildSteerUserMessage(message, attachments);
          agent.steer(userMsg);
        }
        return {
          kind: 'success',
          text: 'Grill-Me mode on. Use /grill-me off to leave.',
        };
      },
    });
    if (typeof cmdScope.effect === 'function' && typeof unregister === 'function') {
      cmdScope.effect(() => unregister, 'dsh-grill-me: /grill-me command');
    }
  });

  ctx.inject(['webServer', 'sessions'], (webScope) => {
    const disposeState = webScope.webServer.register({
      kind: 'exact',
      path: '/grill-me/api/state',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        try {
          const { sessionId } = await readJsonBody(req);
          if (typeof sessionId !== 'string' || !sessionId) {
            return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
          }
          return sendJson(res, 200, { ok: true, config: getCfg(), ...readModeSnapshot(webScope, sessionId) });
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    const disposeToggle = webScope.webServer.register({
      kind: 'exact',
      path: '/grill-me/api/toggle',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        try {
          const { sessionId, target, active } = await readJsonBody(req);
          if (typeof sessionId !== 'string' || !sessionId) {
            return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
          }
          if (!['both', 'plan', 'grill'].includes(target)) {
            return sendJson(res, 400, { ok: false, error: 'invalid-target' });
          }
          const agent = await resolveSessionAgent(webScope, sessionId);
          const current = readModeSnapshot(webScope, agent.session?.header?.id ?? sessionId);
          const curPlan = effectiveProjectionActive(current.plan);
          const curGrill = effectiveProjectionActive(current.grill);
          const desired = typeof active === 'boolean'
            ? active
            : (target === 'both' ? !(curPlan && curGrill) : target === 'plan' ? !curPlan : !curGrill);

          const commands = readService(agent?.ctx, 'commands') ?? readService(webScope, 'commands');
          if (!commands || typeof commands.execute !== 'function') {
            throw new Error('Commands runtime is unavailable');
          }
          const signal = AbortSignal.timeout(10_000);
          if ((target === 'both' || target === 'plan') && curPlan !== desired) {
            await commands.execute(agent, desired ? '/plan' : '/plan off', [], signal);
          }
          const afterPlan = readModeSnapshot(webScope, sessionId);
          const grillNow = effectiveProjectionActive(afterPlan.grill);
          if ((target === 'both' || target === 'grill') && grillNow !== desired) {
            await commands.execute(agent, desired ? '/grill-me' : '/grill-me off', [], signal);
          }
          return sendJson(res, 200, { ok: true, ...readModeSnapshot(webScope, sessionId) });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeState?.();
        disposeToggle?.();
      }, 'dsh-grill-me: http routes');
    }
  });
}
