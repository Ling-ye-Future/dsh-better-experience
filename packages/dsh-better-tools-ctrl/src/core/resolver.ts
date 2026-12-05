import {
  type BatchRuleItem,
  type CapabilityKind,
  type OriginLevel,
  type ResolvedItemState,
  type RulesDocument,
  type RuleValue,
  type ScopeLevel,
  type ScopeRuleBucket,
  type ScopeTarget,
  type TriState,
} from '../shared/types.js';
import { normalizeWorkspaceKey } from '../shared/path.js';

export function emptyBucket(): ScopeRuleBucket {
  return {
    tools: {},
    mcpServers: {},
    mcpTools: {},
    skills: {},
  };
}

export function emptyRulesDocument(now = new Date().toISOString()): RulesDocument {
  return {
    version: 1,
    updatedAt: now,
    global: emptyBucket(),
    workspaces: {},
    sessions: {},
  };
}

export function cloneBucket(bucket?: ScopeRuleBucket): ScopeRuleBucket {
  if (!bucket) return emptyBucket();
  return {
    tools: { ...bucket.tools },
    mcpServers: { ...bucket.mcpServers },
    mcpTools: { ...bucket.mcpTools },
    skills: { ...bucket.skills },
  };
}

export function countBucketOverrides(bucket?: ScopeRuleBucket): number {
  if (!bucket) return 0;
  return (
    Object.keys(bucket.tools).length +
    Object.keys(bucket.mcpServers).length +
    Object.keys(bucket.mcpTools).length +
    Object.keys(bucket.skills).length
  );
}

export function isBucketEmpty(bucket?: ScopeRuleBucket): boolean {
  return countBucketOverrides(bucket) === 0;
}

interface TierEntry {
  origin: OriginLevel;
  scopeId?: string;
  bucket?: ScopeRuleBucket;
  isCurrent: boolean;
}

function buildTierChain(doc: RulesDocument, target: ScopeTarget): TierEntry[] {
  const chain: TierEntry[] = [];

  chain.push({
    origin: 'global',
    bucket: doc.global,
    isCurrent: target.scope === 'global',
  });

  if (target.scope === 'workspace' || target.scope === 'session') {
    const wsKey = target.workspaceKey ? normalizeWorkspaceKey(target.workspaceKey) : '';
    if (wsKey) {
      chain.push({
        origin: 'workspace',
        scopeId: wsKey,
        bucket: doc.workspaces[wsKey],
        isCurrent: target.scope === 'workspace',
      });
    }
  }

  if (target.scope === 'session') {
    const parents = target.parentSessionIds ?? [];
    for (const parentId of parents) {
      if (!parentId || parentId === target.sessionId) continue;
      chain.push({
        origin: 'parent-session',
        scopeId: parentId,
        bucket: doc.sessions[parentId],
        isCurrent: false,
      });
    }

    if (target.sessionId) {
      chain.push({
        origin: 'session',
        scopeId: target.sessionId,
        bucket: doc.sessions[target.sessionId],
        isCurrent: true,
      });
    }
  }

  return chain;
}

function readBucketField(
  bucket: ScopeRuleBucket | undefined,
  field: keyof ScopeRuleBucket,
  name: string,
): RuleValue | undefined {
  if (!bucket) return undefined;
  const val = bucket[field][name];
  return val === 'allow' || val === 'deny' ? val : undefined;
}

function resolveSimpleCapability(
  doc: RulesDocument,
  target: ScopeTarget,
  field: 'tools' | 'mcpServers' | 'skills',
  name: string,
): ResolvedItemState {
  const chain = buildTierChain(doc, target);
  const currentTier = chain.find((t) => t.isCurrent);
  const localRule = readBucketField(currentTier?.bucket, field, name);
  const localState: TriState = localRule ?? 'inherit';

  for (let i = chain.length - 1; i >= 0; i--) {
    const tier = chain[i]!;
    const rule = readBucketField(tier.bucket, field, name);
    if (rule !== undefined) {
      return {
        effective: rule === 'allow',
        localState,
        origin: tier.origin,
        ...(tier.scopeId !== undefined ? { originScopeId: tier.scopeId } : {}),
      };
    }
  }

  return {
    effective: true,
    localState,
    origin: 'default',
  };
}

export function resolveTool(
  doc: RulesDocument,
  target: ScopeTarget,
  toolName: string,
): ResolvedItemState {
  return resolveSimpleCapability(doc, target, 'tools', toolName);
}

export function resolveSkill(
  doc: RulesDocument,
  target: ScopeTarget,
  skillName: string,
): ResolvedItemState {
  return resolveSimpleCapability(doc, target, 'skills', skillName);
}

export function resolveMcpServer(
  doc: RulesDocument,
  target: ScopeTarget,
  serverName: string,
): ResolvedItemState {
  return resolveSimpleCapability(doc, target, 'mcpServers', serverName);
}

/**
 * Scope-first specificity for MCP tools (`mcp__<server>__<tool>`):
 * At each scope tier from narrowest (session -> parent sessions -> workspace -> global),
 * check the explicit `mcpTools[fullToolName]` rule first; if unset, check `mcpServers[serverName]`.
 * Only if both are unset does resolution fall through to the parent scope.
 */
export function resolveMcpTool(
  doc: RulesDocument,
  target: ScopeTarget,
  serverName: string,
  fullToolName: string,
): ResolvedItemState {
  const chain = buildTierChain(doc, target);
  const currentTier = chain.find((t) => t.isCurrent);
  const localRule = readBucketField(currentTier?.bucket, 'mcpTools', fullToolName);
  const localState: TriState = localRule ?? 'inherit';

  for (let i = chain.length - 1; i >= 0; i--) {
    const tier = chain[i]!;
    const toolRule = readBucketField(tier.bucket, 'mcpTools', fullToolName);
    if (toolRule !== undefined) {
      return {
        effective: toolRule === 'allow',
        localState,
        origin: tier.origin,
        ...(tier.scopeId !== undefined ? { originScopeId: tier.scopeId } : {}),
        viaServer: false,
      };
    }

    const serverRule = readBucketField(tier.bucket, 'mcpServers', serverName);
    if (serverRule !== undefined) {
      return {
        effective: serverRule === 'allow',
        localState,
        origin: tier.origin,
        ...(tier.scopeId !== undefined ? { originScopeId: tier.scopeId } : {}),
        viaServer: true,
      };
    }
  }

  return {
    effective: true,
    localState,
    origin: 'default',
    viaServer: false,
  };
}

export interface EffectiveDisabledSets {
  /** All disabled non-MCP tools. */
  disabledSystemTools: Set<string>;
  /** All disabled MCP tools (computed via scope-first Tool -> Server resolution). */
  disabledMcpTools: Set<string>;
  /** MCP servers where every known tool (or the server itself with no tools) is disabled. */
  disabledMcpServers: Set<string>;
  /** Union of disabledSystemTools and disabledMcpTools. */
  allDisabledTools: Set<string>;
  /** All disabled skill names. */
  disabledSkills: Set<string>;
}

export function computeEffectiveDisabledSets(
  doc: RulesDocument,
  target: ScopeTarget,
  availableToolNames: Iterable<string>,
  availableSkillNames: Iterable<string>,
  parseMcpName: (name: string) => { server: string; tool: string } | null,
): EffectiveDisabledSets {
  const disabledSystemTools = new Set<string>();
  const disabledMcpTools = new Set<string>();
  const disabledMcpServers = new Set<string>();
  const allDisabledTools = new Set<string>();
  const disabledSkills = new Set<string>();

  const toolsByServer = new Map<string, string[]>();

  for (const rawName of availableToolNames) {
    const parsed = parseMcpName(rawName);
    if (parsed !== null) {
      const list = toolsByServer.get(parsed.server) ?? [];
      list.push(rawName);
      toolsByServer.set(parsed.server, list);

      const resolved = resolveMcpTool(doc, target, parsed.server, rawName);
      if (!resolved.effective) {
        disabledMcpTools.add(rawName);
        allDisabledTools.add(rawName);
      }
    } else {
      const resolved = resolveTool(doc, target, rawName);
      if (!resolved.effective) {
        disabledSystemTools.add(rawName);
        allDisabledTools.add(rawName);
      }
    }
  }

  for (const [server, toolList] of toolsByServer.entries()) {
    const serverState = resolveMcpServer(doc, target, server);
    if (
      !serverState.effective &&
      toolList.every((toolName) => disabledMcpTools.has(toolName))
    ) {
      disabledMcpServers.add(server);
    }
  }

  for (const skillName of availableSkillNames) {
    const resolved = resolveSkill(doc, target, skillName);
    if (!resolved.effective) {
      disabledSkills.add(skillName);
    }
  }

  return {
    disabledSystemTools,
    disabledMcpTools,
    disabledMcpServers,
    allDisabledTools,
    disabledSkills,
  };
}

function kindToBucketField(kind: CapabilityKind): keyof ScopeRuleBucket {
  switch (kind) {
    case 'tool':
      return 'tools';
    case 'mcpServer':
      return 'mcpServers';
    case 'mcpTool':
      return 'mcpTools';
    case 'skill':
      return 'skills';
  }
}

function getOrCreateScopeBucket(
  doc: RulesDocument,
  scope: ScopeLevel,
  scopeId?: string,
): { bucket: ScopeRuleBucket; normalizedId?: string } {
  if (scope === 'global') {
    return { bucket: doc.global };
  }
  if (scope === 'workspace') {
    const key = normalizeWorkspaceKey(scopeId ?? '');
    if (!key) {
      throw new Error('workspace scope requires a non-empty workspace path');
    }
    if (!doc.workspaces[key]) {
      doc.workspaces[key] = emptyBucket();
    }
    return { bucket: doc.workspaces[key]!, normalizedId: key };
  }
  const sessionId = (scopeId ?? '').trim();
  if (!sessionId) {
    throw new Error('session scope requires a non-empty sessionId');
  }
  if (!doc.sessions[sessionId]) {
    doc.sessions[sessionId] = emptyBucket();
  }
  return { bucket: doc.sessions[sessionId]!, normalizedId: sessionId };
}

function cloneDocument(doc: RulesDocument, now: string): RulesDocument {
  const workspaces: Record<string, ScopeRuleBucket> = {};
  for (const [k, v] of Object.entries(doc.workspaces)) {
    workspaces[k] = cloneBucket(v);
  }
  const sessions: Record<string, ScopeRuleBucket> = {};
  for (const [k, v] of Object.entries(doc.sessions)) {
    sessions[k] = cloneBucket(v);
  }
  return {
    version: 1,
    updatedAt: now,
    global: cloneBucket(doc.global),
    workspaces,
    sessions,
  };
}

export function applyBatchMutation(
  doc: RulesDocument,
  scope: ScopeLevel,
  scopeId: string | undefined,
  items: readonly BatchRuleItem[],
  now = new Date().toISOString(),
): RulesDocument {
  const next = cloneDocument(doc, now);
  const { bucket, normalizedId } = getOrCreateScopeBucket(next, scope, scopeId);

  for (const item of items) {
    const name = item.name.trim();
    if (!name) continue;
    const field = kindToBucketField(item.kind);
    if (item.state === 'inherit') {
      delete bucket[field][name];
    } else {
      bucket[field][name] = item.state;
    }
  }

  // Keep workspace entry if user registered it, but prune empty session buckets automatically.
  if (scope === 'session' && normalizedId && isBucketEmpty(bucket)) {
    delete next.sessions[normalizedId];
  }

  return next;
}

export function applyRuleMutation(
  doc: RulesDocument,
  scope: ScopeLevel,
  scopeId: string | undefined,
  kind: CapabilityKind,
  name: string,
  state: TriState,
  now = new Date().toISOString(),
): RulesDocument {
  return applyBatchMutation(doc, scope, scopeId, [{ kind, name, state }], now);
}

export function resetScopeBucket(
  doc: RulesDocument,
  scope: ScopeLevel,
  scopeId: string | undefined,
  kind?: CapabilityKind,
  now = new Date().toISOString(),
): RulesDocument {
  const next = cloneDocument(doc, now);
  if (scope === 'global') {
    if (!kind) {
      next.global = emptyBucket();
    } else {
      next.global[kindToBucketField(kind)] = {};
    }
    return next;
  }

  if (scope === 'workspace') {
    const key = normalizeWorkspaceKey(scopeId ?? '');
    if (!key || !next.workspaces[key]) return next;
    if (!kind) {
      next.workspaces[key] = emptyBucket();
    } else {
      next.workspaces[key]![kindToBucketField(kind)] = {};
    }
    return next;
  }

  const sessionId = (scopeId ?? '').trim();
  if (!sessionId || !next.sessions[sessionId]) return next;
  if (!kind) {
    delete next.sessions[sessionId];
  } else {
    next.sessions[sessionId]![kindToBucketField(kind)] = {};
    if (isBucketEmpty(next.sessions[sessionId])) {
      delete next.sessions[sessionId];
    }
  }
  return next;
}
