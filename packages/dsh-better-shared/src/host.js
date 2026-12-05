import { realpath } from 'node:fs/promises';

export function readVolatile(value, fallback) {
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return resolved === undefined ? fallback : resolved;
}

export function readService(ctx, name) {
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

export function resolveOwnEntryId(ctx, packageName) {
  try {
    const fiberEntry = ctx?.fiber?.entry;
    const directId = fiberEntry?.options?.id;
    if (
      typeof directId === 'string'
      && directId.length > 0
      && (!packageName || fiberEntry?.options?.name === packageName)
    ) {
      return directId;
    }
  } catch {
    // Ignore reflective fiber errors on mock or proxied contexts.
  }
  let fallback;
  try {
    const loader = readService(ctx, 'loader');
    for (const entry of loader?.entries?.() ?? []) {
      const id = entry?.options?.id;
      if (typeof id !== 'string' || !id) continue;
      if (packageName && entry?.options?.name !== packageName) continue;
      try {
        if (ctx?.fiber && entry.fiber === ctx.fiber) return id;
      } catch {
        // Ignore fiber read error on partial mocks.
      }
      if (entry.disabled !== true && entry?.options?.disabled !== true && !fallback) {
        fallback = id;
      }
    }
  } catch {
    // Ignore reflective loader errors.
  }
  return fallback;
}

function isRejectionStatus(value) {
  return Number.isInteger(value) && value >= 400 && value < 600;
}

export function checkAdmission(connection, req) {
  try {
    const admit = connection?.admit;
    if (admit !== undefined) {
      if (typeof admit !== 'function') return 503;
      const result = admit.call(connection, req);
      if (!result || typeof result !== 'object' || Array.isArray(result)) return 503;
      if ('rejection' in result) return isRejectionStatus(result.rejection) ? result.rejection : 503;
      const peer = result.peer;
      return peer && typeof peer === 'object' && !Array.isArray(peer) ? undefined : 503;
    }
    if (typeof connection?.requestRejection === 'function') {
      const status = connection.requestRejection(req);
      return status === undefined || isRejectionStatus(status) ? status : 503;
    }
  } catch {
    // Admission must not degrade to open access if the Host service fails.
  }
  return 503;
}

export async function readJsonBody(req, maxBytes = 65_536) {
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

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function resolveSessionCwd(ctx, sessionId, { real = false } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  const sessions = readService(ctx, 'sessions');
  const live = sessions?.get?.(sessionId);
  const directCwd = live?.header?.cwd ?? live?.cwd ?? live?.workspace?.cwd;
  if (typeof directCwd === 'string' && directCwd.trim()) {
    return real ? realpath(directCwd.trim()).catch(() => directCwd.trim()) : directCwd.trim();
  }
  const persistence = readService(ctx, 'sessionPersistence');
  if (typeof persistence?.stat === 'function') {
    try {
      const meta = await persistence.stat(sessionId);
      const persistedCwd = meta?.header?.cwd ?? meta?.cwd;
      if (typeof persistedCwd === 'string' && persistedCwd.trim()) {
        return real ? realpath(persistedCwd.trim()).catch(() => persistedCwd.trim()) : persistedCwd.trim();
      }
    } catch {
      // Session may be ephemeral or not persisted yet.
    }
  }
  return undefined;
}

export async function resolveSessionAgent(ctx, sessionId) {
  const direct = readService(ctx, 'agents')?.get?.(sessionId);
  if (direct) return direct;
  const typert = readService(ctx, 'typert');
  const agentLookup = typert?.lookups?.get?.('agent');
  if (typeof agentLookup?.resolve === 'function') {
    const resolved = await agentLookup.resolve(sessionId);
    if (resolved) return resolved;
  }
  if (typeof typert?.lookups?.resolve === 'function') {
    const legacyResolved = await typert.lookups.resolve('agent', sessionId);
    if (legacyResolved) return legacyResolved;
  }
  throw new Error(`Unable to resolve live agent for session "${sessionId}"`);
}

export async function executeSessionCommand(ctx, agent, commandLine, timeoutMs = 10_000) {
  const commands = readService(agent?.ctx, 'commands') ?? readService(ctx, 'commands');
  if (!commands || typeof commands.execute !== 'function') {
    throw new Error('Commands runtime is unavailable');
  }
  const outcome = await commands.execute(agent, commandLine, [], AbortSignal.timeout(timeoutMs));
  const result = outcome?.result ?? outcome;
  if (result?.kind === 'error') {
    throw new Error(result.text || `Command rejected: ${commandLine}`);
  }
  return outcome;
}

export async function buildLlmUserMessage(rawText, attachments = []) {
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
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content,
    source: { kind: 'user' },
  };
}

const PTC_ASK_QUESTION_RE = /\b(?:ask_user_question|ask_question)\s*\(/;
const PTC_EXIT_PLAN_RE = /\bexit_plan_mode\s*\(/;

/**
 * Parse tool-call arguments from a DSH `tool/call` event across both DSH 0.2.x
 * serialized `data.arguments` JSON strings and object `data.args` / `data.input` shapes.
 * @param {any} event
 * @returns {Record<string, any>}
 */
export function parseToolCallArgs(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return {};
  for (const candidate of [data.arguments, data.args, data.input]) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate;
    }
    if (typeof candidate === 'string' && candidate.trim()) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        // Ignore malformed or partial JSON strings.
      }
    }
  }
  return {};
}

/**
 * Detect interactive gate tool invocations both when called directly (`tool/call`)
 * and when invoked inside PTC `run_code` (`await tools.ask_user_question(...)`).
 * Returns `'ask_user_question' | 'exit_plan_mode' | null`.
 */
export function detectGateToolInEvent(event) {
  if (!event || event.type !== 'tool/call') return null;
  const toolName = String(event.data?.name ?? event.data?.toolName ?? '');
  if (toolName === 'ask_user_question' || toolName === 'ask_question') {
    return 'ask_user_question';
  }
  if (toolName === 'exit_plan_mode') {
    return 'exit_plan_mode';
  }
  if (toolName === 'run_code') {
    const args = parseToolCallArgs(event);
    const code = String(args.code ?? '');
    if (PTC_ASK_QUESTION_RE.test(code)) return 'ask_user_question';
    if (PTC_EXIT_PLAN_RE.test(code)) return 'exit_plan_mode';
  }
  return null;
}

export function isPlanModeActive(assembly) {
  if (!Array.isArray(assembly?.sections)) return false;
  return assembly.sections.some(
    section => section?.name === 'plan:policy' && typeof section.text === 'string' && section.text.trim() !== '',
  );
}

export function effectiveProjectionActive(view) {
  if (!view || typeof view !== 'object') return false;
  return Boolean(view.pending ? !view.active : view.active);
}

export function readEffectiveProjection(sessionProjections, session, key) {
  if (!sessionProjections || !session || !key) return false;
  const state = sessionProjections.stateOf?.(session, key);
  if (!state) return false;
  const wanted = state.running?.wanted ?? state.wanted;
  return wanted !== null && wanted !== undefined ? Boolean(wanted) : Boolean(state.active);
}

export function createCommandToggleProjection({
  key,
  commandName,
  parseWanted = args => String(args ?? '').trim() !== 'off',
  extraApply,
}) {
  const stateSchema = {
    parse(val) {
      if (!val || typeof val !== 'object') throw new TypeError(`Invalid ${key} projection state`);
      const running = val.running === null || val.running === undefined
        ? null
        : (typeof val.running === 'object'
          && typeof val.running.commandId === 'string'
          && typeof val.running.wanted === 'boolean'
          ? { commandId: val.running.commandId, wanted: val.running.wanted }
          : (() => { throw new TypeError(`Invalid ${key} running state`); })());
      if (typeof val.active !== 'boolean') throw new TypeError(`Invalid ${key}.active`);
      if (val.wanted !== null && typeof val.wanted !== 'boolean') throw new TypeError(`Invalid ${key}.wanted`);
      if (typeof val.inStep !== 'boolean') throw new TypeError(`Invalid ${key}.inStep`);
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
        throw new TypeError(`Invalid ${key} projection view`);
      }
      return { active: val.active, pending: val.pending };
    },
  };

  return {
    key,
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

      if (commandName && event.type === 'command/run' && event.data?.name === commandName) {
        if (typeof event.data.commandId !== 'string') return state;
        const wanted = Boolean(parseWanted(event.data.args));
        return {
          ...state,
          running: { commandId: event.data.commandId, wanted },
        };
      }

      if (commandName && event.type === 'command/done' && state.running && event.data?.commandId === state.running.commandId) {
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

      if (typeof extraApply === 'function') {
        return extraApply(state, event);
      }
      return state;
    },
    wire: {
      viewSchema,
      view(state) {
        const wanted = state.running?.wanted ?? state.wanted;
        return {
          active: state.active,
          pending: wanted !== null && wanted !== undefined && wanted !== state.active,
        };
      },
    },
  };
}
