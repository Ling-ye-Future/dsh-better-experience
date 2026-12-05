import z from '@deepseek-ai/schemastery';
import { readService, readVolatile } from '@local/dsh-better-shared/host';
import {
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
  applyGrillAssembly,
  createGrillProjectionDefinition,
  effectiveProjectionActive,
  grillProjectionDefinition,
  isGrillProjectionActive,
  registerGrillHostServices,
} from './grill-host.js';
import { applyPlanGuidance } from './plan-guidance.js';
import { createPlanStore, formatWalkthroughMarkdown, isSessionDeletedOrArchived, normalizeSafeSessionId, resolvePlanStoreDir } from './plan-store.js';
import { createTrailSseHub, registerPlanTrailRoutes } from './plan-trail-routes.js';
import { WALKTHROUGH_SECTION_NAME, applyWalkthroughGuidance, buildManualWalkthroughPrompt } from './walkthrough-guidance.js';
import { appendPlanRevision, closeActivePlanCycle, createWorkTrailTracker, extractMarkdownTitle, isSubstantiveTurn } from './work-trail.js';

export {
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
  WALKTHROUGH_SECTION_NAME,
  appendPlanRevision,
  applyGrillAssembly,
  applyWalkthroughGuidance,
  buildManualWalkthroughPrompt,
  closeActivePlanCycle,
  createGrillProjectionDefinition,
  createPlanStore,
  createTrailSseHub,
  createWorkTrailTracker,
  effectiveProjectionActive,
  extractMarkdownTitle,
  formatWalkthroughMarkdown,
  grillProjectionDefinition,
  isSessionDeletedOrArchived,
  isSubstantiveTurn,
  normalizeSafeSessionId,
  resolvePlanStoreDir,
};

export const Config = z.object({
  planGuidance: z.boolean().default(true).volatile()
    .description('Inject complexity-tiered Antigravity-style plan structure guidance while Plan Mode is active.'),
  customGuidance: z.string().max(4000).default('').volatile()
    .description('Optional extra plan-structure instructions appended while Plan Mode is active.'),
  reusePlanView: z.boolean().default(true).volatile()
    .description('Reuse the active plan preview in place across revisions with an inline v1/v2 version switcher.'),
  enableWalkthrough: z.boolean().default(true).volatile()
    .description('Automatically capture substantive turn work trajectories (Walkthrough), inject summary guidance, and enable /walkthrough.'),
  autoOpenWalkthrough: z.boolean().default(true).volatile()
    .description('Automatically open and focus the Walkthrough sidebar tab when a substantive turn finishes.'),
  enableGrill: z.boolean().default(true).volatile()
    .description('Enable /grill-me decision-tree interview mode and composer P&G capsule controls.'),
  autoExitWithPlan: z.boolean().default(true).volatile()
    .description('Automatically exit Grill-Me mode when Plan Mode exits (e.g. after plan approval).'),
  showComposerCapsule: z.boolean().default(true).volatile()
    .description('Display the P&G collaboration capsule in the session composer toolbar.'),
  customGrillPrompt: z.string().max(2000).default('').volatile()
    .description('Optional additional instructions appended while Grill-Me mode is active.'),
});

function createConfigReaders(rawConfig) {
  const readBool = (ref, fallback) => readVolatile(ref, fallback) !== false;
  const readStr = (ref) => {
    const value = readVolatile(ref, '');
    return typeof value === 'string' ? value : '';
  };
  const isGrillEnabled = () => readBool(rawConfig?.enableGrill, true);
  const shouldAutoExitWithPlan = () => readBool(rawConfig?.autoExitWithPlan, true);
  const isWalkthroughEnabled = () => readBool(rawConfig?.enableWalkthrough, true);
  const shouldAutoOpenWalkthrough = () => readBool(rawConfig?.autoOpenWalkthrough, true);
  const isPlanReuseEnabled = () => readBool(rawConfig?.reusePlanView, true);
  return {
    isPlanGuidanceEnabled: () => readBool(rawConfig?.planGuidance, true),
    getPlanCustomGuidance: () => readStr(rawConfig?.customGuidance),
    isWalkthroughEnabled,
    shouldAutoOpenWalkthrough,
    isPlanReuseEnabled,
    isGrillEnabled,
    shouldAutoExitWithPlan,
    getGrillCustomGuidance: () => readStr(rawConfig?.customGrillPrompt),
    getGrillCfg: () => ({
      enableGrill: isGrillEnabled(),
      autoExitWithPlan: shouldAutoExitWithPlan(),
      showComposerCapsule: readBool(rawConfig?.showComposerCapsule, true),
    }),
    getTrailCfg: () => ({
      enableWalkthrough: isWalkthroughEnabled(),
      autoOpenWalkthrough: shouldAutoOpenWalkthrough(),
      reusePlanView: isPlanReuseEnabled(),
    }),
  };
}

function applyPromptSections(scope, assembly, context, readers, includeWalkthrough) {
  // Insert better-plan:structure first, then grill-me:policy right after plan:policy,
  // producing deterministic order: plan:policy -> grill-me:policy -> better-plan:structure.
  applyPlanGuidance(assembly, {
    enabled: readers.isPlanGuidanceEnabled(),
    customGuidance: readers.getPlanCustomGuidance(),
  });
  applyGrillAssembly(assembly, {
    enableGrill: readers.isGrillEnabled(),
    grillActive: isGrillProjectionActive(scope, context),
    customGuidance: readers.getGrillCustomGuidance(),
  });
  if (includeWalkthrough) {
    applyWalkthroughGuidance(assembly, {
      enabled: readers.isWalkthroughEnabled(),
    });
  }
}

function registerPromptAssembly(ctx, readers) {
  ctx.inject(['systemPrompt'], (scope) => {
    if (typeof scope?.on !== 'function') return;
    const dispose = scope.on('system-prompt/assemble', (assembly, context, next) => {
      applyPromptSections(scope, assembly, context, readers, false);
      const runPost = () => applyPromptSections(scope, assembly, context, readers, true);
      const result = next();
      if (result && typeof result.then === 'function') {
        return result.then((value) => {
          runPost();
          return value;
        });
      }
      runPost();
      return result;
    });
    if (typeof scope.effect === 'function') {
      scope.effect(() => dispose, 'better-plan: plan structure, grill interview, and walkthrough policy');
    }
  });
}

function extractDeletedSessionId(arg) {
  if (typeof arg === 'string') return arg;
  return String(arg?.header?.id ?? arg?.sessionId ?? arg?.id ?? '');
}

function registerSessionLifecycleHooks(ctx, store, tracker) {
  if (typeof ctx?.on !== 'function') return;
  const disposers = [];
  const offEvent = ctx.on('session/event', (session, event) => {
    void tracker.observeSessionEvent(session, event).catch(() => undefined);
  }, { global: true });
  if (typeof offEvent === 'function') disposers.push(offEvent);

  for (const evName of ['session/delete', 'session/archive', 'session/remove']) {
    const off = ctx.on(evName, (payload) => {
      const sid = extractDeletedSessionId(payload);
      if (sid) void tracker.forgetSession(sid).catch(() => undefined);
    }, { global: true });
    if (typeof off === 'function') disposers.push(off);
  }

  // Deferred startup GC to remove stale files from sessions archived/deleted while offline.
  const timer = setTimeout(() => {
    void store.pruneArchivedOrDeleted(ctx).catch(() => undefined);
  }, 5000);
  if (typeof timer?.unref === 'function') timer.unref();
  disposers.push(() => clearTimeout(timer));

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers.splice(0)) dispose();
    }, 'better-plan: work-trail lifecycle and archive cleanup');
  }
}

export function apply(ctx, rawConfig) {
  if (typeof ctx?.inject !== 'function') return;
  const readers = createConfigReaders(rawConfig);
  const store = createPlanStore({ storeDir: rawConfig?.__storeDirForTests });
  /** @type {ReturnType<typeof createTrailSseHub> | null} */
  let sseHub = null;
  const tracker = createWorkTrailTracker({
    store,
    isWalkthroughEnabled: readers.isWalkthroughEnabled,
    isPlanMode(session) {
      const projections = readService(ctx, 'sessionProjections');
      const snap = projections?.snapshot?.(session, ['plan']);
      return Boolean(snap?.values?.plan?.active);
    },
    onPlanRevision({ sessionId, cycleId, revision, planCycles }) {
      sseHub?.publish({
        type: 'plan/revision',
        sessionId,
        cycleId,
        revision,
        planCycles,
        config: readers.getTrailCfg(),
      });
    },
    onWalkthroughCreated({ sessionId, entry, walkthroughs }) {
      sseHub?.publish({
        type: 'walkthrough/created',
        sessionId,
        entry,
        walkthroughs,
        config: readers.getTrailCfg(),
      });
    },
  });

  registerGrillHostServices(ctx, {
    isGrillEnabled: readers.isGrillEnabled,
    shouldAutoExitWithPlan: readers.shouldAutoExitWithPlan,
    getCfg: readers.getGrillCfg,
  });
  sseHub = registerPlanTrailRoutes(ctx, {
    store,
    tracker,
    getTrailCfg: readers.getTrailCfg,
  });
  registerSessionLifecycleHooks(ctx, store, tracker);
  registerPromptAssembly(ctx, readers);
}
