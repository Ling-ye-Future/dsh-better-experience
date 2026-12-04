import z from '@deepseek-ai/schemastery';
import { readVolatile } from '@local/dsh-better-shared/host';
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

export {
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
  applyGrillAssembly,
  createGrillProjectionDefinition,
  effectiveProjectionActive,
  grillProjectionDefinition,
};

export const Config = z.object({
  planGuidance: z.boolean().default(true).volatile()
    .description('Inject complexity-tiered Antigravity-style plan structure guidance while Plan Mode is active.'),
  customGuidance: z.string().max(4000).default('').volatile()
    .description('Optional extra plan-structure instructions appended while Plan Mode is active.'),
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
  return {
    isPlanGuidanceEnabled: () => readBool(rawConfig?.planGuidance, true),
    getPlanCustomGuidance: () => readStr(rawConfig?.customGuidance),
    isGrillEnabled,
    shouldAutoExitWithPlan,
    getGrillCustomGuidance: () => readStr(rawConfig?.customGrillPrompt),
    getGrillCfg: () => ({
      enableGrill: isGrillEnabled(),
      autoExitWithPlan: shouldAutoExitWithPlan(),
      showComposerCapsule: readBool(rawConfig?.showComposerCapsule, true),
    }),
  };
}

function applyPromptSections(scope, assembly, context, readers) {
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
}

function registerPromptAssembly(ctx, readers) {
  ctx.inject(['systemPrompt'], (scope) => {
    if (typeof scope?.on !== 'function') return;
    const dispose = scope.on('system-prompt/assemble', (assembly, context, next) => {
      const runApply = () => applyPromptSections(scope, assembly, context, readers);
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
    if (typeof scope.effect === 'function') {
      scope.effect(() => dispose, 'better-plan: plan structure and grill interview policy');
    }
  });
}

export function apply(ctx, rawConfig) {
  if (typeof ctx?.inject !== 'function') return;
  const readers = createConfigReaders(rawConfig);
  registerGrillHostServices(ctx, {
    isGrillEnabled: readers.isGrillEnabled,
    shouldAutoExitWithPlan: readers.shouldAutoExitWithPlan,
    getCfg: readers.getGrillCfg,
  });
  registerPromptAssembly(ctx, readers);
}
