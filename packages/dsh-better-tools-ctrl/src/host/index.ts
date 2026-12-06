import z from '@deepseek-ai/schemastery';
import { type HostServicesLike } from './types.js';
import { resolveDefaultRulesPath, RulesStore } from './store.js';
import { CapabilityEnforcer } from './enforcer.js';
import { registerControlRoutes } from './routes.js';

/**
 * Cordis Config schema exported at module scope for DeepSeek Harness 0.2.x compatibility.
 * Actual Global / Workspace / Session rules live in `$DSH_HOME/dsh-better-tools-ctrl/rules.json`.
 */
export const Config = z.object({});

/**
 * Use lazy non-strict service lookup (`ctx.get(..., false)`) so startup order
 * and HMR transitions never block plugin mounting.
 */
export const inject: string[] = [];

export function apply(ctx: HostServicesLike): void {
  const dshHome = ctx.get('dshHomePath', false);
  const rulesPath = resolveDefaultRulesPath(dshHome);
  const store = new RulesStore(rulesPath);
  const enforcer = new CapabilityEnforcer(ctx, store);

  enforcer.install();
  registerControlRoutes(ctx, store, enforcer);
}

export {
  normalizeWorkspaceKey,
  workspaceDisplayName,
} from '../shared/path.js';
export {
  buildToolTaxonomyGroups,
  classifyTool,
  parseMcpToolName,
  PURPOSE_ORDER,
} from '../core/classifier.js';
export {
  applyBatchMutation,
  applyRuleMutation,
  cloneBucket,
  computeEffectiveDisabledSets,
  countBucketOverrides,
  emptyBucket,
  emptyRulesDocument,
  isBucketEmpty,
  resetScopeBucket,
  resolveMcpServer,
  resolveMcpTool,
  resolveSkill,
  resolveTool,
} from '../core/resolver.js';
export {
  MAX_STORED_SESSIONS,
  parseAndNormalizeRulesDocument,
  resolveDefaultRulesPath,
  RulesStore,
  STORAGE_DIR_NAME,
} from './store.js';
export { CapabilityEnforcer } from './enforcer.js';
export {
  API_PREFIX,
  createControlRouteHandler,
  HttpError,
  registerControlRoutes,
} from './routes.js';
