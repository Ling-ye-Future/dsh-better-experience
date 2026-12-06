import z from '@deepseek-ai/schemastery';
import {
  buildLlmUserMessage,
  checkAdmission,
  executeSessionCommand,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionAgent,
  resolveSessionCwd,
  sendJson,
} from '@local/dsh-better-shared/host';
import { createSseHub } from '@local/dsh-better-shared/sse';
import {
  getCachedCatalogSnapshot,
  listAvailableCatalog,
  normalizeModelRoute,
  streamRoleLlm,
} from '@local/dsh-better-shared/model-router';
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
  applyAgentsDocument,
  applyLearnedRule,
  buildDirectInitMessages,
  buildDirectLearnMessages,
  buildInitPrompt,
  buildLearnPrompt,
  collectInitWorkspaceContext,
  collectLearnSessionContext,
  extractSuggestedRuleMeta,
  readMemoryOverview,
  removeRememberedRule,
} from './memory.js';
import { buildDirectReviewMessages, buildReviewPrompt, collectReviewContext } from './review.js';
import { normalizeToolkitSettings, readToolkitSettings, saveToolkitSettings } from './settings.js';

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
  applyAgentsDocument,
  applyLearnedRule,
  buildDirectInitMessages,
  buildDirectLearnMessages,
  buildInitPrompt,
  buildLearnPrompt,
  collectInitWorkspaceContext,
  collectLearnSessionContext,
  extractSuggestedRuleMeta,
  readMemoryOverview,
  removeRememberedRule,
  buildDirectReviewMessages,
  buildReviewPrompt,
  collectReviewContext,
  normalizeToolkitSettings,
  readToolkitSettings,
  saveToolkitSettings,
};

const MAX_TRACKED_SESSIONS = 256;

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

function setBoundedMap(map, key, value, maxEntries = MAX_TRACKED_SESSIONS, onEvict) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    const evicted = map.get(oldest);
    map.delete(oldest);
    if (typeof onEvict === 'function') {
      try { onEvict(evicted, oldest); } catch {}
    }
  }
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
  const inFlightAutoBySession = new Map();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      lastAutoSeqBySession.clear();
      for (const entry of inFlightAutoBySession.values()) {
        try { entry.controller.abort(); } catch {}
      }
      inFlightAutoBySession.clear();
    }, 'dsh-agent-toolkit: clear session sequence cache');
  }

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
          const existingFlight = inFlightAutoBySession.get(sessionId);
          if (existingFlight && existingFlight.seqKey === seqKey) {
            await existingFlight.promise;
          } else {
            if (existingFlight) {
              try { existingFlight.controller.abort(); } catch {}
            }
            const controller = new AbortController();
            const timeoutHandle = setTimeout(() => controller.abort(), 2500);
            timeoutHandle.unref?.();
            const promise = createCheckpoint(cwd, sessionId, {
              kind: 'auto',
              label: `Auto snapshot (seq ${seqKey})`,
              maxCheckpoints: cfg.maxCheckpointsPerSession,
              dedupeIfUnchanged: true,
              signal: controller.signal,
            }).then((res) => {
              if (res?.ok) {
                setBoundedMap(lastAutoSeqBySession, sessionId, seqKey);
              }
            }).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              try {
                const logger = readService(promptScope, 'logger') ?? readService(ctx, 'logger');
                logger?.warn?.(`[dsh-agent-toolkit] auto-checkpoint failed for ${sessionId}: ${msg}`);
              } catch {
                // Logging must never disrupt prompt assembly.
              }
            }).finally(() => {
              clearTimeout(timeoutHandle);
              if (inFlightAutoBySession.get(sessionId)?.promise === promise) {
                inFlightAutoBySession.delete(sessionId);
              }
            });
            inFlightAutoBySession.set(sessionId, { seqKey, controller, promise });
            await promise;
          }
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
          agent.steer(await buildLlmUserMessage(message, attachments));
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
        agent.steer(await buildLlmUserMessage(buildReviewPrompt(reviewCtx)));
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
        agent.steer(await buildLlmUserMessage(buildLearnPrompt(String(rawInput ?? '').trim())));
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
        agent.steer(await buildLlmUserMessage(prompt));
        return { kind: 'success', text: 'Scanning workspace to initialize AGENTS.md…' };
      },
    });

    if (typeof cmdScope.effect === 'function') {
      cmdScope.effect(() => () => {
        for (const fn of disposers) fn();
      }, 'dsh-agent-toolkit: slash commands');
    }
  });

  ctx.inject(['webServer', 'connection', 'sessions'], (webScope) => {
    const rawGlobalDir = readVolatile(rawConfig?.globalDir, '');
    const globalDir = typeof rawGlobalDir === 'string' && rawGlobalDir.trim()
      ? rawGlobalDir.trim()
      : undefined;
    const settingsOpts = globalDir ? { globalDir } : {};

    const runsById = new Map();
    const sseHub = createSseHub({ heartbeatMs: 15_000, maxClients: 128 });
    let runSeq = 0;

    const serializeRunMeta = (run) => {
      if (!run) return null;
      return {
        id: run.id,
        sessionId: run.sessionId,
        kind: run.kind,
        mode: run.mode || '',
        title: run.title || '',
        status: run.status,
        route: run.route,
        error: run.error || '',
        suggestedMeta: run.suggestedMeta || null,
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
      };
    };

    const serializeRun = (run) => {
      if (!run) return null;
      return {
        ...serializeRunMeta(run),
        text: run.text,
      };
    };

    const publishRunEvent = (sessionId, run, { delta } = {}) => {
      if (!sseHub.hasSubscribers(sessionId)) return;
      const payload = typeof delta === 'string'
        ? { type: 'toolkit/run', run: serializeRunMeta(run), delta }
        : { type: 'toolkit/run', run: serializeRun(run) };
      sseHub.publishFrame(sessionId, `data: ${JSON.stringify(payload)}\n\n`);
    };

    const startDirectLlmRun = ({
      sessionId,
      kind,
      mode = '',
      title = '',
      route,
      system,
      userText,
      fallbackTopic = '',
      maxTokens = 4096,
    }) => {
      const id = `tkrun_${Date.now()}_${++runSeq}`;
      const controller = new AbortController();
      const now = new Date().toISOString();
      const run = {
        id,
        sessionId,
        kind,
        mode,
        title,
        status: 'running',
        route,
        text: '',
        error: '',
        suggestedMeta: null,
        startedAt: now,
        updatedAt: now,
        updatedMs: Date.now(),
        controller,
      };
      setBoundedMap(runsById, id, run, 40, (evicted) => {
        try { evicted?.controller?.abort?.(); } catch {}
      });
      publishRunEvent(sessionId, run);

      let lastPushAt = 0;
      let pushedText = '';
      void streamRoleLlm(webScope, {
        route,
        system,
        userText,
        maxTokens,
        signal: controller.signal,
        sessionId,
        purpose: `agent-toolkit:${kind}${mode ? `:${mode}` : ''}`,
        onDelta: (assembled) => {
          run.text = assembled;
          const tNow = Date.now();
          run.updatedAt = new Date(tNow).toISOString();
          run.updatedMs = tNow;
          if (tNow - lastPushAt >= 70) {
            lastPushAt = tNow;
            if (assembled.startsWith(pushedText)) {
              const delta = assembled.slice(pushedText.length);
              pushedText = assembled;
              if (delta) publishRunEvent(sessionId, run, { delta });
            } else {
              pushedText = assembled;
              publishRunEvent(sessionId, run);
            }
          }
        },
      }).then((result) => {
        if (controller.signal.aborted) {
          run.status = 'cancelled';
        } else {
          run.text = result.text || run.text;
          run.status = 'done';
          if (kind === 'memory' && mode === 'learn') {
            run.suggestedMeta = extractSuggestedRuleMeta(run.text, fallbackTopic);
          }
        }
        const tNow = Date.now();
        run.updatedAt = new Date(tNow).toISOString();
        run.updatedMs = tNow;
        publishRunEvent(sessionId, run);
      }).catch((err) => {
        run.status = controller.signal.aborted ? 'cancelled' : 'error';
        run.error = controller.signal.aborted ? '' : (err instanceof Error ? err.message : String(err));
        const tNow = Date.now();
        run.updatedAt = new Date(tNow).toISOString();
        run.updatedMs = tNow;
        publishRunEvent(sessionId, run);
      });

      return serializeRun(run);
    };

    const disposeStream = webScope.webServer.register({
      kind: 'exact',
      path: '/agent-toolkit/api/stream',
      handler: (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        const urlObj = new URL(req.url || '/agent-toolkit/api/stream', 'http://localhost');
        const sessionId = String(urlObj.searchParams.get('sessionId') || '').trim();
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing-session-id' });

        // Catch up lazy-connecting clients with any active or just-settled runs for this session.
        const initialFrames = ['event: connected\ndata: {"ok":true}\n\n'];
        const nowMs = Date.now();
        for (const run of runsById.values()) {
          if (run.sessionId !== sessionId) continue;
          if (run.status === 'running' || (nowMs - (run.updatedMs || 0)) <= 5000) {
            initialFrames.push(`data: ${JSON.stringify({ type: 'toolkit/run', run: serializeRun(run) })}\n\n`);
          }
        }
        sseHub.attach(req, res, { sessionId, initialFrames });
        return undefined;
      },
    });

    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/agent-toolkit/api/rpc',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        try {
          const body = await readJsonBody(req, 262_144);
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
            if (cur !== desired) {
              await executeSessionCommand(webScope, agent, desired ? '/boost' : '/boost off');
            }
            return sendJson(res, 200, { ok: true, boost: readBoostSnapshot(webScope, sessionId) });
          }

          if (action === 'catalog-list') {
            const catalog = await listAvailableCatalog(webScope, sessionId, {
              forceRefresh: Boolean(body.forceRefresh),
            });
            return sendJson(res, 200, { ok: true, catalog });
          }

          if (action === 'model-settings-save') {
            const patch = {};
            if (Object.prototype.hasOwnProperty.call(body, 'reviewModel')) patch.reviewModel = body.reviewModel;
            if (Object.prototype.hasOwnProperty.call(body, 'memoryModel')) patch.memoryModel = body.memoryModel;
            const modelSettings = await saveToolkitSettings(patch, settingsOpts);
            return sendJson(res, 200, { ok: true, modelSettings });
          }

          if (action === 'run-cancel') {
            const runId = String(body.runId ?? '').trim();
            const run = runsById.get(runId);
            if (!run) {
              return sendJson(res, 404, { ok: false, error: 'run-not-found' });
            }
            if (run.sessionId !== sessionId) {
              return sendJson(res, 403, { ok: false, error: 'forbidden-session-run' });
            }
            if (run.status === 'running') {
              run.controller.abort();
              run.status = 'cancelled';
              const tNow = Date.now();
              run.updatedAt = new Date(tNow).toISOString();
              run.updatedMs = tNow;
              publishRunEvent(run.sessionId, run);
            }
            return sendJson(res, 200, { ok: true, run: serializeRun(run) });
          }

          if (action === 'run-status') {
            const runId = String(body.runId ?? '').trim();
            if (runId) {
              const run = runsById.get(runId);
              if (!run) {
                return sendJson(res, 404, { ok: false, error: 'run-not-found' });
              }
              if (run.sessionId !== sessionId) {
                return sendJson(res, 403, { ok: false, error: 'forbidden-session-run' });
              }
              return sendJson(res, 200, { ok: true, run: serializeRun(run) });
            }
            const runs = [...runsById.values()]
              .filter(r => r.sessionId === sessionId)
              .map(serializeRun);
            return sendJson(res, 200, { ok: true, runs });
          }

          if (action === 'run-command') {
            const commandLine = String(body.commandLine ?? '').trim();
            if (!/^\/(?:review|learn|init|checkpoint|rewind|boost)\b/.test(commandLine)) {
              return sendJson(res, 400, { ok: false, error: 'unsupported-command' });
            }
            const agent = await resolveSessionAgent(webScope, sessionId);
            const outcome = await executeSessionCommand(webScope, agent, commandLine, 15_000);
            return sendJson(res, 200, { ok: true, outcome });
          }

          const cwd = await resolveSessionCwd(webScope, sessionId);
          if (!cwd) return sendJson(res, 200, { ok: false, error: 'missing-workspace-cwd', config: cfg });

          if (action === 'overview') {
            const [ckpt, mem, modelSettings] = await Promise.all([
              cfg.enableCheckpoints ? listCheckpoints(cwd, sessionId) : { available: false, reason: 'disabled', checkpoints: [] },
              cfg.enableMemory ? readMemoryOverview(cwd) : { ok: false, preferences: [], rules: [] },
              readToolkitSettings(settingsOpts),
            ]);
            const catalog = getCachedCatalogSnapshot(webScope, sessionId);
            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              boost: readBoostSnapshot(webScope, sessionId),
              checkpoints: ckpt,
              memory: mem,
              modelSettings,
              catalog,
            });
          }

          if (action === 'review-run') {
            if (!cfg.enableReview) return sendJson(res, 400, { ok: false, error: 'review-disabled' });
            const savedSettings = await readToolkitSettings(settingsOpts);
            const route = normalizeModelRoute(body.route) || savedSettings.reviewModel;
            if (!route) return sendJson(res, 400, { ok: false, error: 'missing-custom-model' });
            const parts = [String(body.scope || 'uncommitted').trim()];
            if (parts[0] !== 'uncommitted' && body.target) parts.push(String(body.target).trim());
            if (body.focus) parts.push(String(body.focus).trim());
            const reviewCtx = await collectReviewContext(cwd, parts.join(' '));
            if (!reviewCtx.ok) return sendJson(res, 400, { ok: false, error: reviewCtx.error });
            if (reviewCtx.empty) {
              return sendJson(res, 200, { ok: true, empty: true, title: reviewCtx.title });
            }
            const { system, userText } = buildDirectReviewMessages(reviewCtx);
            const run = startDirectLlmRun({
              sessionId,
              kind: 'review',
              title: reviewCtx.title,
              route,
              system,
              userText,
              maxTokens: 4096,
            });
            return sendJson(res, 200, { ok: true, run });
          }

          if (action === 'memory-run') {
            if (!cfg.enableMemory) return sendJson(res, 400, { ok: false, error: 'memory-disabled' });
            const mode = body.mode === 'learn' ? 'learn' : 'init';
            const savedSettings = await readToolkitSettings(settingsOpts);
            const route = normalizeModelRoute(body.route) || savedSettings.memoryModel;
            if (!route) return sendJson(res, 400, { ok: false, error: 'missing-custom-model' });

            if (mode === 'init') {
              const wsCtx = await collectInitWorkspaceContext(cwd, body.hint || '');
              if (!wsCtx.ok) return sendJson(res, 400, { ok: false, error: wsCtx.error });
              const { system, userText } = buildDirectInitMessages(wsCtx);
              const run = startDirectLlmRun({
                sessionId,
                kind: 'memory',
                mode: 'init',
                title: 'AGENTS.md',
                route,
                system,
                userText,
                maxTokens: 3072,
              });
              return sendJson(res, 200, { ok: true, run });
            }

            const liveSession = readService(webScope, 'sessions')?.get?.(sessionId);
            const events = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : [];
            const topic = String(body.topic ?? '').trim();
            const learnCtx = collectLearnSessionContext(events, topic);
            const { system, userText } = buildDirectLearnMessages(learnCtx);
            const run = startDirectLlmRun({
              sessionId,
              kind: 'memory',
              mode: 'learn',
              title: topic || '.agents/rules/',
              route,
              system,
              userText,
              fallbackTopic: topic,
              maxTokens: 3072,
            });
            return sendJson(res, 200, { ok: true, run });
          }

          if (action === 'memory-apply') {
            if (!cfg.enableMemory) return sendJson(res, 400, { ok: false, error: 'memory-disabled' });
            const mode = body.mode === 'learn' ? 'learn' : 'init';
            const out = mode === 'init'
              ? await applyAgentsDocument(cwd, body.content)
              : await applyLearnedRule(cwd, {
                  fileName: body.fileName,
                  content: body.content,
                  title: body.title,
                  summary: body.summary,
                });
            return sendJson(res, out.ok ? 200 : 400, out);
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
            const out = await removeRememberedRule(cwd, { text: body.text, index: body.index });
            return sendJson(res, out.ok ? 200 : 400, out);
          }

          return sendJson(res, 400, { ok: false, error: 'unknown-action' });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        for (const run of runsById.values()) {
          if (run.status === 'running') run.controller.abort();
        }
        runsById.clear();
        sseHub.closeAll();
        disposeStream?.();
        dispose?.();
      }, 'dsh-agent-toolkit: rpc & stream routes');
    }
  });
}
