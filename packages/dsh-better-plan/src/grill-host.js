import {
  buildLlmUserMessage,
  checkAdmission,
  createCommandToggleProjection,
  effectiveProjectionActive,
  executeSessionCommand,
  isPlanModeActive,
  readEffectiveProjection,
  readJsonBody,
  readService,
  resolveSessionAgent,
  sendJson,
} from '@local/dsh-better-shared/host';
import { buildGrillPolicySection, hasGrillPolicyMarker } from './grill-policy.js';

export { effectiveProjectionActive };

export const GRILL_PROJECTION_KEY = 'grill';
export const GRILL_SECTION_NAME = 'grill-me:policy';

const EMPTY_VIEW = Object.freeze({ active: false, pending: false });
const VALID_TARGETS = new Set(['both', 'plan', 'grill']);

/**
 * @param {() => boolean} [shouldAutoExitWithPlan]
 */
export function createGrillProjectionDefinition(shouldAutoExitWithPlan = () => true) {
  return createCommandToggleProjection({
    key: GRILL_PROJECTION_KEY,
    commandName: 'grill-me',
    parseWanted: args => String(args ?? '').trim() !== 'off',
    extraApply(state, event) {
      if (event.type !== 'plan/mode' || event.data?.active !== false || !shouldAutoExitWithPlan()) {
        return state;
      }
      if (!state.active && state.wanted === null) return state;
      return { ...state, active: false, wanted: null };
    },
  });
}

export const grillProjectionDefinition = createGrillProjectionDefinition(() => true);

/**
 * @param {any} section
 */
function isPlanPolicySection(section) {
  return section?.name === 'plan:policy' && typeof section.text === 'string' && section.text.trim() !== '';
}

/**
 * @param {any} assembly
 * @param {{ grillActive?: boolean, enableGrill?: boolean, customGuidance?: string }} [options]
 */
export function applyGrillAssembly(assembly, { grillActive = false, enableGrill = true, customGuidance = '' } = {}) {
  if (!enableGrill || !grillActive || !Array.isArray(assembly?.sections)) return false;
  const exists = assembly.sections.some(s => s?.name === GRILL_SECTION_NAME || hasGrillPolicyMarker(s?.text));
  if (exists) return false;
  const planActive = isPlanModeActive(assembly);
  const text = buildGrillPolicySection({ customGuidance, planActive });
  const contribution = { name: GRILL_SECTION_NAME, text, interpolate: false };
  const planIdx = assembly.sections.findIndex(isPlanPolicySection);
  if (planIdx === -1) assembly.sections.unshift(contribution);
  else assembly.sections.splice(planIdx + 1, 0, contribution);
  return true;
}

/**
 * @param {any} ctx
 * @param {string} sessionId
 */
function readModeSnapshot(ctx, sessionId) {
  const sessions = readService(ctx, 'sessions');
  const projections = readService(ctx, 'sessionProjections');
  const session = sessions?.get?.(sessionId);
  if (!session || !projections) {
    return { plan: { ...EMPTY_VIEW }, grill: { ...EMPTY_VIEW } };
  }
  const snap = projections.snapshot(session, ['plan', GRILL_PROJECTION_KEY]);
  return {
    plan: snap?.values?.plan ?? { ...EMPTY_VIEW },
    grill: snap?.values?.[GRILL_PROJECTION_KEY] ?? { ...EMPTY_VIEW },
  };
}

/**
 * @param {any} webScope
 * @param {any} req
 * @param {any} res
 */
function rejectIfUnauthorizedOrWrongMethod(webScope, req, res) {
  const rejection = checkAdmission(readService(webScope, 'connection'), req);
  if (rejection !== undefined) {
    sendJson(res, rejection, { ok: false, error: 'unauthorized' });
    return true;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    return true;
  }
  return false;
}

/**
 * @param {string} target
 * @param {unknown} active
 * @param {boolean} curPlan
 * @param {boolean} curGrill
 */
function resolveDesiredState(target, active, curPlan, curGrill) {
  if (typeof active === 'boolean') return active;
  if (target === 'both') return !(curPlan && curGrill);
  return target === 'plan' ? !curPlan : !curGrill;
}

/**
 * @param {any} webScope
 * @param {any} agent
 * @param {string} target
 * @param {boolean} curPlan
 * @param {boolean} desired
 */
async function executePlanStep(webScope, agent, target, curPlan, desired) {
  if ((target !== 'both' && target !== 'plan') || curPlan === desired) {
    return { ok: true, planUnsupported: false };
  }
  const outcome = await executeSessionCommand(webScope, agent, desired ? '/plan' : '/plan off');
  if (outcome !== undefined) return { ok: true, planUnsupported: false };
  if (target === 'both' && desired) return { ok: true, planUnsupported: true };
  return { ok: false, planUnsupported: true };
}

/**
 * @param {any} webScope
 * @param {any} agent
 * @param {string} sessionId
 * @param {string} target
 * @param {boolean} desired
 */
async function executeGrillStep(webScope, agent, sessionId, target, desired) {
  if (target !== 'both' && target !== 'grill') return;
  const afterPlan = readModeSnapshot(webScope, sessionId);
  if (effectiveProjectionActive(afterPlan.grill) === desired) return;
  const outcome = await executeSessionCommand(webScope, agent, desired ? '/grill-me' : '/grill-me off');
  if (outcome === undefined) throw new Error('Unknown command: /grill-me');
}

/**
 * @param {any} webScope
 * @param {() => { enableGrill: boolean, autoExitWithPlan: boolean, showComposerCapsule: boolean }} getCfg
 */
function createStateHandler(webScope, getCfg) {
  /** @param {any} req @param {any} res */
  return async (req, res) => {
    if (rejectIfUnauthorizedOrWrongMethod(webScope, req, res)) return;
    try {
      const { sessionId } = await readJsonBody(req, 16_384);
      if (typeof sessionId !== 'string' || !sessionId) {
        return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
      }
      return sendJson(res, 200, { ok: true, config: getCfg(), ...readModeSnapshot(webScope, sessionId) });
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * @param {{ sessionId?: unknown, target?: unknown, active?: unknown }} body
 * @param {() => boolean} isGrillEnabled
 */
function validateTogglePayload(body, isGrillEnabled) {
  if (typeof body?.sessionId !== 'string' || !body.sessionId) {
    return { status: 400, payload: { ok: false, error: 'missing-session-id' } };
  }
  if (typeof body.target !== 'string' || !VALID_TARGETS.has(body.target)) {
    return { status: 400, payload: { ok: false, error: 'invalid-target' } };
  }
  if (body.target !== 'plan' && !isGrillEnabled() && body.active !== false) {
    return { status: 409, payload: { ok: false, code: 'grill-disabled', error: 'Grill-Me mode is disabled in settings.' } };
  }
  return null;
}

/**
 * @param {any} webScope
 * @param {string} sessionId
 * @param {string} target
 * @param {unknown} active
 */
async function performToggle(webScope, sessionId, target, active) {
  const agent = await resolveSessionAgent(webScope, sessionId);
  if (!agent) {
    return {
      status: 404,
      payload: { ok: false, error: 'agent-not-found' },
    };
  }
  const liveId = agent.session?.header?.id ?? sessionId;
  const current = readModeSnapshot(webScope, liveId);
  const curPlan = effectiveProjectionActive(current.plan);
  const curGrill = effectiveProjectionActive(current.grill);
  const desired = resolveDesiredState(target, active, curPlan, curGrill);

  const planStep = await executePlanStep(webScope, agent, target, curPlan, desired);
  if (!planStep.ok) {
    return {
      status: 422,
      payload: { ok: false, code: 'plan-unsupported', error: 'Current agent preset does not support /plan' },
    };
  }
  await executeGrillStep(webScope, agent, liveId, target, desired);
  return {
    status: 200,
    payload: {
      ok: true,
      ...(planStep.planUnsupported ? { planUnsupported: true } : {}),
      ...readModeSnapshot(webScope, liveId),
    },
  };
}

/**
 * @param {any} webScope
 * @param {() => boolean} isGrillEnabled
 */
function createToggleHandler(webScope, isGrillEnabled) {
  /** @param {any} req @param {any} res */
  return async (req, res) => {
    if (rejectIfUnauthorizedOrWrongMethod(webScope, req, res)) return;
    try {
      const body = await readJsonBody(req, 16_384);
      const invalid = validateTogglePayload(body, isGrillEnabled);
      if (invalid) return sendJson(res, invalid.status, invalid.payload);
      const result = await performToggle(webScope, body.sessionId, body.target, body.active);
      return sendJson(res, result.status, result.payload);
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * @param {() => boolean} isGrillEnabled
 */
function createGrillCommandHandler(isGrillEnabled) {
  /** @param {{ agent: any, rawInput?: unknown, attachments?: any[] }} params */
  return async ({ agent, rawInput, attachments = [] }) => {
    const message = String(rawInput ?? '').trim();
    if (message === 'off' && attachments.length > 0) {
      return { kind: 'error', text: 'Attachments cannot accompany /grill-me off.' };
    }
    if (message === 'off') {
      return { kind: 'success', text: 'Grill-Me mode off.' };
    }
    if (!isGrillEnabled()) {
      return { kind: 'error', text: 'Grill-Me mode is disabled in Better Plan settings (enableGrill: false).' };
    }
    if ((message !== '' || attachments.length > 0) && typeof agent?.steer === 'function') {
      const userMsg = await buildLlmUserMessage(message, attachments);
      agent.steer(userMsg);
    }
    return { kind: 'success', text: 'Grill-Me mode on. Use /grill-me off to leave.' };
  };
}

/**
 * Read active Grill projection state safely from promptScope or session.
 * @param {any} scope
 * @param {any} context
 */
export function isGrillProjectionActive(scope, context) {
  const projections = readService(scope, 'sessionProjections');
  const session = context?.agent?.session;
  return readEffectiveProjection(projections, session, GRILL_PROJECTION_KEY);
}

/**
 * Register Grill projection, /grill-me command, and HTTP routes on Host.
 * @param {any} ctx
 * @param {{
 *   isGrillEnabled: () => boolean,
 *   shouldAutoExitWithPlan: () => boolean,
 *   getCfg: () => { enableGrill: boolean, autoExitWithPlan: boolean, showComposerCapsule: boolean },
 * }} readers
 */
export function registerGrillHostServices(ctx, { isGrillEnabled, shouldAutoExitWithPlan, getCfg }) {
  const runtimeProjection = createGrillProjectionDefinition(shouldAutoExitWithPlan);

  ctx.inject(['sessionProjections'], (/** @type {any} */ projScope) => {
    if (typeof projScope?.sessionProjections?.register !== 'function') return;
    projScope.sessionProjections.register(runtimeProjection);
  });

  ctx.inject(['commands'], (/** @type {any} */ cmdScope) => {
    if (typeof cmdScope?.commands?.register !== 'function') return;
    const unregister = cmdScope.commands.register({
      name: 'grill-me',
      description: 'Enter or leave Grill-Me decision-tree interview mode',
      input: { hint: '[off|message]', attachments: true },
      handler: createGrillCommandHandler(isGrillEnabled),
    });
    if (typeof cmdScope.effect === 'function' && typeof unregister === 'function') {
      cmdScope.effect(() => unregister, 'better-plan: /grill-me command');
    }
  });

  ctx.inject(['webServer', 'connection', 'sessions'], (/** @type {any} */ webScope) => {
    if (typeof webScope?.webServer?.register !== 'function') return;
    const disposeState = webScope.webServer.register({
      kind: 'exact',
      path: '/grill-me/api/state',
      handler: createStateHandler(webScope, getCfg),
    });
    const disposeToggle = webScope.webServer.register({
      kind: 'exact',
      path: '/grill-me/api/toggle',
      handler: createToggleHandler(webScope, isGrillEnabled),
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeState?.();
        disposeToggle?.();
      }, 'better-plan: grill http routes');
    }
  });
}
