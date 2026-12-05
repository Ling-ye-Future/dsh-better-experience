import z from '@deepseek-ai/schemastery';
import { readService, readVolatile } from '@local/dsh-better-shared/host';
import { buildHandoffExecutionPrompt, DebateEngine } from './debate-engine.js';
import { makeAutomationStartTool, startAutomation } from './automation-start.js';
import { DEBATE_TEMPLATES, getEffectiveRoles, RESEARCH_GUARDRAILS } from './roles-presets.js';
import { detectSidechatEvents, stripSidechatPrefix } from './session-bridge.js';
import { DEFAULT_SUPERVISOR_SETTINGS, readActiveContract, resolveStepAuditInterval } from './storage.js';
import { SupervisorEngine } from './supervisor-engine.js';
import { agentsDebateProjection } from './host-session-projection.js';
import { createHostRuntime } from './host-runtime.js';
import { registerHostCommands } from './host-commands.js';
import { registerHostRoutes } from './host-routes.js';

export const PROMPT_SECTION_NAME = 'agents-debate:supervision-contract';

export {
  buildHandoffExecutionPrompt,
  DebateEngine,
  DEBATE_TEMPLATES,
  detectSidechatEvents,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  stripSidechatPrefix,
  SupervisorEngine,
};

export const Config = z.object({
  enableDebate: z.boolean().default(true).volatile()
    .description('Enable /debate anti-misleading multi-agent group discussions.'),
  enableSupervisor: z.boolean().default(true).volatile()
    .description('Enable /supervise independent execution supervisor.'),
  showSuperviseCapsule: z.boolean().default(true).volatile()
    .description('Display the Supervise status capsule in the session composer toolbar.'),
  defaultStepAuditInterval: z.number().step(1).min(1).max(20).default(DEFAULT_SUPERVISOR_SETTINGS.stepAuditInterval).volatile()
    .description('Number of mutating/execution tool calls per incremental mid-turn supervisor check.'),
});

function readPluginConfig(rawConfig) {
  return {
    enableDebate: readVolatile(rawConfig?.enableDebate, true) !== false,
    enableSupervisor: readVolatile(rawConfig?.enableSupervisor, true) !== false,
    showSuperviseCapsule: readVolatile(rawConfig?.showSuperviseCapsule, true) !== false,
    defaultStepAuditInterval: resolveStepAuditInterval(readVolatile(rawConfig?.defaultStepAuditInterval)),
  };
}

export function apply(ctx, rawConfig, { globalDir } = {}) {
  const getCfg = () => readPluginConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  const runtime = createHostRuntime(ctx, {
    globalDir,
    readDefaultStepAuditInterval: () => getCfg().defaultStepAuditInterval,
  });
  const {
    sseHub,
    lineageTracker,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
    hasPendingHandoffsForSession,
    flushPendingHandoffsForSession,
    cancelPendingHandoff,
    buildSessionOrchestration,
    getSyncSessionOrchestration,
    hasClusterSubscribers,
    publishOrchestrationCluster,
    hasPendingColdDiscovery,
    scheduleClusterRefresh,
    clearClusterRefreshTimers,
    resolveDebateSnapshotAcrossCluster,
    listSessionsForOrchestration,
  } = runtime;

  const startWorkbenchAutomation = async (args, scope = ctx) => {
    if (!getCfg().enableDebate) throw new Error('debate-disabled');
    const started = await startAutomation(input => debateEngine.startDebate(input), args);
    if (!started.reused) void publishOrchestrationCluster(args.sessionId, [], scope).catch(() => {});
    return started;
  };
  ctx.inject(['tools', 'sessionProjections'], scope => {
    const tool = makeAutomationStartTool({
      start: args => startWorkbenchAutomation(args, scope),
      enabled: () => getCfg().enableDebate,
      planning: session => {
        const plan = scope.sessionProjections.snapshot(session, ['plan'])?.values?.plan;
        return Boolean(plan?.active || plan?.pending || debateEngine.getTurnGateState(session.header.id).planActive);
      },
    });
    scope.effect(() => scope.tools.register(tool.definition, tool.options), 'dsh-better-automation: start tool');
  });

  // 1. Global session event listener for Execution Supervisor, Auto-Advance Bot & Lineage Tracker.
  if (typeof ctx.on === 'function') {
    const offEvent = ctx.on('session/event', (session, event) => {
      const cfg = getCfg();
      const observed = lineageTracker.observe(session, event, readService(ctx, 'sessions'));
      if (
        session?.header?.origin !== 'subagent'
        && session?.header?.id
        && hasPendingHandoffsForSession(session.header.id)
      ) {
        void flushPendingHandoffsForSession(session.header.id).catch(() => {});
      }
      if (cfg.enableSupervisor) {
        void supervisorEngine.handleSessionEvent(session, event).catch(() => {});
      }
      if (cfg.enableDebate) {
        debateEngine.observeSessionEvent(session, event, {
          isPlanMode: () => {
            const projections = readService(ctx, 'sessionProjections');
            const snap = projections?.snapshot?.(session, ['plan']);
            return Boolean(snap?.values?.plan?.active);
          },
        });
      }
      if (observed.shouldPublish && observed.rootSessionId && hasClusterSubscribers(observed.rootSessionId)) {
        if (sseHub.hasSubscribers(observed.rootSessionId)) {
          const rootSync = getSyncSessionOrchestration(observed.rootSessionId);
          sseHub.publish(observed.rootSessionId, {
            type: 'orchestration/session',
            sessionOrchestration: rootSync,
          });
        }
        if (!observed.lightweight) {
          scheduleClusterRefresh(observed.rootSessionId);
        }
      }
    }, { global: true });

    if (typeof ctx.effect === 'function' && typeof offEvent === 'function') {
      ctx.effect(() => () => {
        offEvent();
        clearClusterRefreshTimers();
        debateEngine.disposeAll();
        supervisorEngine.disposeAll();
        lineageTracker.nodes.clear();
        sseHub.closeAll();
      }, 'dsh-agents-debate: session event listener');
    }
  }

  // 2. Session projection for smooth composer capsule rendering.
  ctx.inject(['sessionProjections'], (projScope) => {
    projScope.sessionProjections.register(agentsDebateProjection);
  });

  // 3. System prompt assembly hook: inject active Supervision Contract + WARN nudges.
  ctx.inject(['systemPrompt'], (promptScope) => {
    if (typeof promptScope?.on !== 'function') return;
    const dispose = promptScope.on('system-prompt/assemble', async (assembly, context, next) => {
      const session = context?.agent?.session;
      const sessionId = session?.header?.id;
      const cwd = session?.header?.cwd;

      if (
        getCfg().enableSupervisor
        && sessionId
        && supervisorEngine.isSessionSupervised(sessionId)
        && Array.isArray(assembly?.sections)
      ) {
        const contract = cwd ? await readActiveContract(cwd) : null;
        if (contract) {
          const warnings = supervisorEngine.consumePromptWarnings(sessionId);
          const text = supervisorEngine.buildSystemPromptSection(contract, warnings);
          if (text && !assembly.sections.some(s => s?.name === PROMPT_SECTION_NAME)) {
            assembly.sections.push({
              name: PROMPT_SECTION_NAME,
              text,
              interpolate: false,
            });
          }
        }
      }
      return next();
    });

    if (typeof promptScope.effect === 'function') {
      promptScope.effect(() => dispose, 'dsh-agents-debate: supervision system prompt');
    }
  });

  // 4. Slash commands (/debate & /supervise).
  registerHostCommands(ctx, {
    getCfg,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
  });

  registerHostRoutes(ctx, {
    getCfg,
    globalDir,
    sseHub,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
    flushPendingHandoffsForSession,
    cancelPendingHandoff,
    buildSessionOrchestration,
    publishOrchestrationCluster,
    hasPendingColdDiscovery,
    scheduleClusterRefresh,
    resolveDebateSnapshotAcrossCluster,
    listSessionsForOrchestration,
    startWorkbenchAutomation,
  });
}

export { PROJECTION_KEY, agentsDebateProjection } from './host-session-projection.js';
export { LiveSseHub } from './host-sse.js';
export { createHostRuntime } from './host-runtime.js';
export { RPC_PATH, STREAM_PATH } from './host-routes.js';
