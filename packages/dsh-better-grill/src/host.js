import z from '@deepseek-ai/schemastery';
import {
  buildLlmUserMessage,
  checkAdmission,
  createCommandToggleProjection,
  effectiveProjectionActive,
  executeSessionCommand,
  readEffectiveProjection,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionAgent,
  sendJson,
} from '@local/dsh-better-shared/host';
import { buildGrillPolicySection, hasGrillPolicyMarker } from './grill-policy.js';
import { isPlanModeActive } from './plan-detect.js';

export { effectiveProjectionActive };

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

export function createGrillProjectionDefinition(shouldAutoExitWithPlan = () => true) {
  return createCommandToggleProjection({
    key: GRILL_PROJECTION_KEY,
    commandName: 'grill-me',
    parseWanted: args => String(args ?? '').trim() !== 'off',
    extraApply(state, event) {
      // Linked lifecycle: when Plan Mode exits (e.g. after exit_plan_mode approval or /plan off)
      // and autoExitWithPlan is enabled, clear Grill-Me so implementation proceeds directly.
      if (event.type === 'plan/mode' && event.data?.active === false && shouldAutoExitWithPlan()) {
        if (!state.active && state.wanted === null) return state;
        return {
          ...state,
          active: false,
          wanted: null,
        };
      }
      return state;
    },
  });
}

export const grillProjectionDefinition = createGrillProjectionDefinition(() => true);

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
  const shouldAutoExitWithPlan = () => readVolatile(rawConfig?.autoExitWithPlan, true) !== false;
  const getCfg = () => ({
    autoExitWithPlan: shouldAutoExitWithPlan(),
    showComposerCapsule: readVolatile(rawConfig?.showComposerCapsule, true) !== false,
  });

  if (typeof ctx?.inject !== 'function') return;

  const runtimeProjection = createGrillProjectionDefinition(shouldAutoExitWithPlan);

  ctx.inject(['sessionProjections'], (projScope) => {
    projScope.sessionProjections.register(runtimeProjection);
  });

  ctx.inject(['systemPrompt', 'sessionProjections'], (promptScope) => {
    if (typeof promptScope?.on !== 'function') return;
    const dispose = promptScope.on('system-prompt/assemble', (assembly, context, next) => {
      const session = context?.agent?.session;
      const runApply = () => {
        const grillActive = readEffectiveProjection(promptScope.sessionProjections, session, GRILL_PROJECTION_KEY);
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
          const userMsg = await buildLlmUserMessage(message, attachments);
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

  ctx.inject(['webServer', 'connection', 'sessions'], (webScope) => {
    const disposeState = webScope.webServer.register({
      kind: 'exact',
      path: '/grill-me/api/state',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        try {
          const { sessionId } = await readJsonBody(req, 16_384);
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
          const { sessionId, target, active } = await readJsonBody(req, 16_384);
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

          let planUnsupported = false;
          if ((target === 'both' || target === 'plan') && curPlan !== desired) {
            const planOutcome = await executeSessionCommand(webScope, agent, desired ? '/plan' : '/plan off');
            if (planOutcome === undefined) {
              if (target === 'both' && desired) {
                planUnsupported = true;
              } else {
                return sendJson(res, 422, {
                  ok: false,
                  code: 'plan-unsupported',
                  error: 'Current agent preset does not support /plan',
                });
              }
            }
          }
          const afterPlan = readModeSnapshot(webScope, sessionId);
          const grillNow = effectiveProjectionActive(afterPlan.grill);
          if ((target === 'both' || target === 'grill') && grillNow !== desired) {
            const grillOutcome = await executeSessionCommand(webScope, agent, desired ? '/grill-me' : '/grill-me off');
            if (grillOutcome === undefined) {
              throw new Error('Unknown command: /grill-me');
            }
          }
          return sendJson(res, 200, {
            ok: true,
            ...(planUnsupported ? { planUnsupported: true } : {}),
            ...readModeSnapshot(webScope, sessionId),
          });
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
