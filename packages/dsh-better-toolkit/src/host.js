import z from '@deepseek-ai/schemastery';
import {
  applyBoostAssembly,
  boostProjectionDefinition,
  BOOST_PROJECTION_KEY,
  BOOST_SECTION_NAME,
  effectiveBoostActive,
  readEffectiveSessionBoost,
} from './boost.js';
import {
  createCheckpoint,
  diffCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
} from './checkpoints.js';
import {
  addRememberedRule,
  buildInitPrompt,
  buildLearnPrompt,
  readMemoryOverview,
  removeRememberedRule,
} from './memory.js';
import { buildReviewPrompt, collectReviewContext } from './review.js';

export {
  applyBoostAssembly,
  boostProjectionDefinition,
  BOOST_PROJECTION_KEY,
  BOOST_SECTION_NAME,
  effectiveBoostActive,
  createCheckpoint,
  diffCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
  addRememberedRule,
  buildInitPrompt,
  buildLearnPrompt,
  readMemoryOverview,
  removeRememberedRule,
  buildReviewPrompt,
  collectReviewContext,
};

export const Config = z.object({
  enableCheckpoints: z.boolean().default(true).volatile()
    .description('Enable non-invasive Git checkpoints (/checkpoint, /rewind, and pre-step auto snapshots).'),
  maxCheckpointsPerSession: z.number().min(5).max(100).default(25).volatile()
    .description('Maximum Git checkpoints retained per session.'),
  enableReview: z.boolean().default(true).volatile()
    .description('Enable Codex-style structured /review command and sidebar trigger.'),
  enableMemory: z.boolean().default(true).volatile()
    .description('Enable layered workspace memory (/remember, /learn, /init) and sidebar manager.'),
  enableBoost: z.boolean().default(true).volatile()
    .description('Enable /boost deep-reasoning mode and composer Boost capsule.'),
  showBoostCapsule: z.boolean().default(true).volatile()
    .description('Display the Boost capsule button in the session composer toolbar.'),
});

function readVolatile(value, fallback) {
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return resolved === undefined ? fallback : resolved;
}

function readToolkitConfig(rawConfig) {
  return {
    enableCheckpoints: readVolatile(rawConfig?.enableCheckpoints, true) !== false,
    maxCheckpointsPerSession: Number(readVolatile(rawConfig?.maxCheckpointsPerSession, 25)) || 25,
    enableReview: readVolatile(rawConfig?.enableReview, true) !== false,
    enableMemory: readVolatile(rawConfig?.enableMemory, true) !== false,
    enableBoost: readVolatile(rawConfig?.enableBoost, true) !== false,
    showBoostCapsule: readVolatile(rawConfig?.showBoostCapsule, true) !== false,
  };
}

async function buildSteerUserMessage(rawText, attachments = []) {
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
    // Fallback in standalone unit test environments.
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

async function readJsonBody(req, maxBytes = 32_768) {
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
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    // Uninjected Cordis service property throws; fall back to passive reflective lookup.
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name, false);
  } catch {
    // Service unavailable in this runtime.
  }
  return undefined;
}

async function resolveSessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return '';
  const liveCwd = readService(ctx, 'sessions')?.get?.(sessionId)?.header?.cwd;
  if (typeof liveCwd === 'string' && liveCwd) return liveCwd;
  try {
    const persistence = readService(ctx, 'sessionPersistence');
    const stat = await persistence?.stat?.(sessionId);
    if (typeof stat?.header?.cwd === 'string') return stat.header.cwd;
  } catch {
    // Persistence optional in test/minimal profiles.
  }
  return '';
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

function readBoostSnapshot(ctx, sessionId) {
  const session = readService(ctx, 'sessions')?.get?.(sessionId);
  const projections = readService(ctx, 'sessionProjections');
  if (!session || !projections) {
    return { active: false, pending: false };
  }
  const snap = projections.snapshot(session, [BOOST_PROJECTION_KEY]);
  return snap?.values?.[BOOST_PROJECTION_KEY] ?? { active: false, pending: false };
}

export function apply(ctx, rawConfig) {
  const getCfg = () => readToolkitConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  const lastAutoSeqBySession = new Map();

  ctx.inject(['sessionProjections'], (projScope) => {
    projScope.sessionProjections.register(boostProjectionDefinition);
  });

  ctx.inject(['systemPrompt', 'sessionProjections'], (promptScope) => {
    if (typeof promptScope?.on !== 'function') return;
    const dispose = promptScope.on('system-prompt/assemble', async (assembly, context, next) => {
      const cfg = getCfg();
      const session = context?.agent?.session;
      const sessionId = session?.header?.id;
      const cwd = session?.header?.cwd;

      if (cfg.enableCheckpoints && sessionId && cwd) {
        const seqKey = `${session.seq ?? '0'}`;
        if (lastAutoSeqBySession.get(sessionId) !== seqKey) {
          lastAutoSeqBySession.set(sessionId, seqKey);
          await Promise.race([
            createCheckpoint(cwd, sessionId, {
              kind: 'auto',
              label: `Auto snapshot (seq ${seqKey})`,
              maxCheckpoints: cfg.maxCheckpointsPerSession,
              dedupeIfUnchanged: true,
            }).catch(() => {}),
            new Promise(r => setTimeout(r, 2500)),
          ]);
        }
      }

      const runBoost = () => {
        if (!cfg.enableBoost) return;
        const boostActive = readEffectiveSessionBoost(promptScope.sessionProjections, session);
        applyBoostAssembly(assembly, { boostActive });
      };

      runBoost();
      const result = await next();
      runBoost();
      return result;
    });
    if (typeof promptScope.effect === 'function') {
      promptScope.effect(() => dispose, 'dsh-agent-toolkit: prompt & auto-checkpoint hook');
    }
  });

  ctx.inject(['commands'], (cmdScope) => {
    const disposers = [];
    const reg = (def) => {
      const off = cmdScope.commands.register(def);
      if (typeof off === 'function') disposers.push(off);
    };

    reg({
      name: 'boost',
      description: 'Enter or leave Boost (ultrathink) deep-reasoning & empirical verification mode',
      input: { hint: '[off|message]', attachments: true },
      handler: async ({ agent, rawInput, attachments = [] }) => {
        if (!getCfg().enableBoost) return { kind: 'error', text: 'Boost mode is disabled in plugin settings.' };
        const message = String(rawInput ?? '').trim();
        if (message === 'off' && attachments.length > 0) {
          return { kind: 'error', text: 'Attachments cannot accompany /boost off.' };
        }
        if (message === 'off') {
          return { kind: 'success', text: 'Boost mode off.' };
        }
        if ((message !== '' || attachments.length > 0) && typeof agent?.steer === 'function') {
          agent.steer(await buildSteerUserMessage(message, attachments));
        }
        return { kind: 'success', text: 'Boost deep-reasoning mode on. Use /boost off to leave.' };
      },
    });

    reg({
      name: 'checkpoint',
      description: 'Create a non-invasive workspace Git snapshot (includes untracked files without touching git index/log)',
      input: { hint: '[label]' },
      handler: async ({ agent, rawInput }) => {
        const cfg = getCfg();
        if (!cfg.enableCheckpoints) return { kind: 'error', text: 'Checkpoints are disabled in plugin settings.' };
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd;
        const res = await createCheckpoint(cwd, sessionId, {
          kind: 'manual',
          label: String(rawInput ?? '').trim() || 'Manual checkpoint',
          maxCheckpoints: cfg.maxCheckpointsPerSession,
          dedupeIfUnchanged: false,
        });
        if (!res.ok) return { kind: 'error', text: `Checkpoint failed: ${res.error}` };
        return {
          kind: 'success',
          text: `Checkpoint saved: ${res.checkpoint.id} (${res.checkpoint.fileCount} files).`,
        };
      },
    });

    reg({
      name: 'rewind',
      description: 'Restore workspace files to a previous checkpoint (automatically saves a safety backup first)',
      input: { hint: '[checkpoint-id|latest]' },
      handler: async ({ agent, rawInput }) => {
        const cfg = getCfg();
        if (!cfg.enableCheckpoints) return { kind: 'error', text: 'Checkpoints are disabled in plugin settings.' };
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd;
        const res = await restoreCheckpoint(cwd, sessionId, String(rawInput ?? '').trim() || 'latest', {
          maxCheckpoints: cfg.maxCheckpointsPerSession,
          safetyLabel: 'Auto backup before /rewind',
        });
        if (!res.ok) return { kind: 'error', text: `Rewind failed: ${res.error}` };
        const backupNote = res.safetyCheckpoint ? ` (safety backup: ${res.safetyCheckpoint.id})` : '';
        return {
          kind: 'success',
          text: `Restored workspace to checkpoint ${res.restored.id}${backupNote}.`,
        };
      },
    });

    reg({
      name: 'review',
      description: 'Run a Codex-style read-only structured code review (uncommitted | branch [base] | commit [ref])',
      input: { hint: '[uncommitted | branch [base] | commit [ref] | focus]' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableReview) return { kind: 'error', text: 'Review command is disabled in plugin settings.' };
        const cwd = agent?.session?.header?.cwd;
        const reviewCtx = await collectReviewContext(cwd, rawInput);
        if (!reviewCtx.ok) return { kind: 'error', text: `Cannot collect Git changes: ${reviewCtx.error}` };
        if (reviewCtx.empty) return { kind: 'success', text: `No changes found for ${reviewCtx.title}.` };
        if (typeof agent?.steer !== 'function') return { kind: 'error', text: 'Session agent cannot accept steered messages.' };
        agent.steer(await buildSteerUserMessage(buildReviewPrompt(reviewCtx)));
        return { kind: 'success', text: `Started structured code review (${reviewCtx.title}).` };
      },
    });

    reg({
      name: 'remember',
      description: 'Instantly save a persistent project rule to root AGENTS.md (zero LLM token cost)',
      input: { hint: '<rule or preference>' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableMemory) return { kind: 'error', text: 'Memory feature is disabled in plugin settings.' };
        const text = String(rawInput ?? '').trim();
        if (!text) return { kind: 'error', text: 'Usage: /remember <rule or preference to save in AGENTS.md>' };
        const res = await addRememberedRule(agent?.session?.header?.cwd, text);
        if (!res.ok) return { kind: 'error', text: `Failed to save rule: ${res.error}` };
        return {
          kind: 'success',
          text: res.duplicate ? `Rule already present in AGENTS.md: "${res.rule}"` : `Saved to AGENTS.md: "${res.rule}"`,
        };
      },
    });

    reg({
      name: 'learn',
      description: 'Distill reusable debugging lessons from this session into .agents/rules/ and index in AGENTS.md',
      input: { hint: '[optional topic]' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableMemory) return { kind: 'error', text: 'Memory feature is disabled in plugin settings.' };
        if (typeof agent?.steer !== 'function') return { kind: 'error', text: 'Session agent unavailable.' };
        agent.steer(await buildSteerUserMessage(buildLearnPrompt(String(rawInput ?? '').trim())));
        return { kind: 'success', text: 'Distilling session lessons into .agents/rules/…' };
      },
    });

    reg({
      name: 'init',
      description: 'Scan workspace structure and generate or refine a concise root AGENTS.md guide',
      input: { hint: '[optional focus]' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableMemory) return { kind: 'error', text: 'Memory feature is disabled in plugin settings.' };
        if (typeof agent?.steer !== 'function') return { kind: 'error', text: 'Session agent unavailable.' };
        const prompt = await buildInitPrompt(agent?.session?.header?.cwd, String(rawInput ?? '').trim());
        agent.steer(await buildSteerUserMessage(prompt));
        return { kind: 'success', text: 'Scanning workspace to initialize AGENTS.md…' };
      },
    });

    if (typeof cmdScope.effect === 'function') {
      cmdScope.effect(() => () => {
        for (const fn of disposers) fn();
      }, 'dsh-agent-toolkit: slash commands');
    }
  });

  ctx.inject(['webServer', 'sessions'], (webScope) => {
    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/agent-toolkit/api/rpc',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        try {
          const body = await readJsonBody(req);
          const { action, sessionId } = body;
          const cfg = getCfg();
          if (typeof sessionId !== 'string' || !sessionId) {
            return sendJson(res, 400, { ok: false, error: 'missing-session-id' });
          }

          if (action === 'boost-state') {
            return sendJson(res, 200, { ok: true, config: cfg, boost: readBoostSnapshot(webScope, sessionId) });
          }

          if (action === 'boost-toggle') {
            if (!cfg.enableBoost) return sendJson(res, 400, { ok: false, error: 'boost-disabled' });
            const agent = await resolveSessionAgent(webScope, sessionId);
            const cur = effectiveBoostActive(readBoostSnapshot(webScope, agent.session?.header?.id ?? sessionId));
            const desired = typeof body.active === 'boolean' ? body.active : !cur;
            const commands = readService(agent?.ctx, 'commands') ?? readService(webScope, 'commands');
            if (!commands?.execute) throw new Error('Commands runtime unavailable');
            if (cur !== desired) {
              await commands.execute(agent, desired ? '/boost' : '/boost off', [], AbortSignal.timeout(10_000));
            }
            return sendJson(res, 200, { ok: true, boost: readBoostSnapshot(webScope, sessionId) });
          }

          if (action === 'run-command') {
            const commandLine = String(body.commandLine ?? '').trim();
            if (!/^\/(?:review|learn|init|checkpoint|rewind|boost)\b/.test(commandLine)) {
              return sendJson(res, 400, { ok: false, error: 'unsupported-command' });
            }
            const agent = await resolveSessionAgent(webScope, sessionId);
            const commands = readService(agent?.ctx, 'commands') ?? readService(webScope, 'commands');
            if (!commands?.execute) throw new Error('Commands runtime unavailable');
            const outcome = await commands.execute(agent, commandLine, [], AbortSignal.timeout(15_000));
            return sendJson(res, 200, { ok: true, outcome });
          }

          const cwd = await resolveSessionCwd(webScope, sessionId);
          if (!cwd) return sendJson(res, 200, { ok: false, error: 'missing-workspace-cwd', config: cfg });

          if (action === 'overview') {
            const [ckpt, mem] = await Promise.all([
              cfg.enableCheckpoints ? listCheckpoints(cwd, sessionId) : { available: false, reason: 'disabled', checkpoints: [] },
              cfg.enableMemory ? readMemoryOverview(cwd) : { ok: false, preferences: [], rules: [] },
            ]);
            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              boost: readBoostSnapshot(webScope, sessionId),
              checkpoints: ckpt,
              memory: mem,
            });
          }

          if (action === 'checkpoint-create') {
            if (!cfg.enableCheckpoints) return sendJson(res, 400, { ok: false, error: 'checkpoints-disabled' });
            const out = await createCheckpoint(cwd, sessionId, {
              kind: 'manual',
              label: String(body.label ?? '').trim() || 'Manual checkpoint',
              maxCheckpoints: cfg.maxCheckpointsPerSession,
              dedupeIfUnchanged: false,
            });
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          if (action === 'checkpoint-diff') {
            const out = await diffCheckpoint(cwd, sessionId, body.target);
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          if (action === 'checkpoint-restore') {
            if (!cfg.enableCheckpoints) return sendJson(res, 400, { ok: false, error: 'checkpoints-disabled' });
            const out = await restoreCheckpoint(cwd, sessionId, body.target, {
              maxCheckpoints: cfg.maxCheckpointsPerSession,
              safetyLabel: String(body.safetyLabel || 'Auto backup before restore'),
            });
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          if (action === 'memory-add') {
            if (!cfg.enableMemory) return sendJson(res, 400, { ok: false, error: 'memory-disabled' });
            const out = await addRememberedRule(cwd, body.text);
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          if (action === 'memory-remove') {
            if (!cfg.enableMemory) return sendJson(res, 400, { ok: false, error: 'memory-disabled' });
            const out = await removeRememberedRule(cwd, body.index);
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          return sendJson(res, 400, { ok: false, error: 'unknown-action' });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => dispose, 'dsh-agent-toolkit: rpc route');
    }
  });
}
