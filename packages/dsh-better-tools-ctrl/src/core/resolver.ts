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

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function assertSafeKey(key: string, label: string): void {
  if (isForbiddenKey(key)) {
    throw new Error(`Invalid ${label}: forbidden key "${key}"`);
  }
}

export function getOwn<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (!record || !key || isForbiddenKey(key)) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function copySafeRecord<T>(
  source: Readonly<Record<string, T>> | undefined,
  cloneValue: (value: T) => T = (v) => v,
): Record<string, T> {
  const scratch = Object.create(null) as Record<string, T>;
  if (source) {
    for (const key of Object.keys(source)) {
      if (!key || isForbiddenKey(key) || !Object.hasOwn(source, key)) continue;
      scratch[key] = cloneValue(source[key]!);
    }
  }
  return { ...scratch };
}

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
    tools: copySafeRecord(bucket.tools),
    mcpServers: copySafeRecord(bucket.mcpServers),
    mcpTools: copySafeRecord(bucket.mcpTools),
    skills: copySafeRecord(bucket.skills),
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
    if (wsKey && !isForbiddenKey(wsKey)) {
      chain.push({
        origin: 'workspace',
        scopeId: wsKey,
        bucket: getOwn(doc.workspaces, wsKey),
        isCurrent: target.scope === 'workspace',
      });
    }
  }

  if (target.scope === 'session') {
    const parents = target.parentSessionIds ?? [];
    for (const parentId of parents) {
      if (!parentId || parentId === target.sessionId || isForbiddenKey(parentId)) continue;
      chain.push({
        origin: 'parent-session',
        scopeId: parentId,
        bucket: getOwn(doc.sessions, parentId),
        isCurrent: false,
      });
    }

    if (target.sessionId && !isForbiddenKey(target.sessionId)) {
      chain.push({
        origin: 'session',
        scopeId: target.sessionId,
        bucket: getOwn(doc.sessions, target.sessionId),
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
  const val = getOwn(bucket[field], name);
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
    assertSafeKey(key, 'workspace key');
    let bucket = getOwn(doc.workspaces, key);
    if (!bucket) {
      bucket = emptyBucket();
      doc.workspaces[key] = bucket;
    }
    return { bucket, normalizedId: key };
  }
  const sessionId = (scopeId ?? '').trim();
  if (!sessionId) {
    throw new Error('session scope requires a non-empty sessionId');
  }
  assertSafeKey(sessionId, 'sessionId');
  let bucket = getOwn(doc.sessions, sessionId);
  if (!bucket) {
    bucket = emptyBucket();
    doc.sessions[sessionId] = bucket;
  }
  return { bucket, normalizedId: sessionId };
}

function cloneDocument(doc: RulesDocument, now: string): RulesDocument {
  return {
    version: 1,
    updatedAt: now,
    global: cloneBucket(doc.global),
    workspaces: copySafeRecord(doc.workspaces, cloneBucket),
    sessions: copySafeRecord(doc.sessions, cloneBucket),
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
    assertSafeKey(name, 'capability name');
    const field = kindToBucketField(item.kind);
    if (item.state === 'inherit') {
      delete bucket[field][name];
    } else {
      bucket[field][name] = item.state;
    }
  }

  // Keep workspace entry if user registered it, but prune empty session buckets automatically
  // and refresh session insertion order so LRU bounding preserves recently active sessions.
  if (scope === 'session' && normalizedId) {
    delete next.sessions[normalizedId];
    if (!isBucketEmpty(bucket)) {
      next.sessions[normalizedId] = bucket;
    }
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
    if (key) assertSafeKey(key, 'workspace key');
    const existing = getOwn(next.workspaces, key);
    if (!key || !existing) return next;
    if (!kind) {
      next.workspaces[key] = emptyBucket();
    } else {
      existing[kindToBucketField(kind)] = {};
    }
    return next;
  }

  const sessionId = (scopeId ?? '').trim();
  if (sessionId) assertSafeKey(sessionId, 'sessionId');
  const existing = getOwn(next.sessions, sessionId);
  if (!sessionId || !existing) return next;
  if (!kind) {
    delete next.sessions[sessionId];
  } else {
    existing[kindToBucketField(kind)] = {};
    if (isBucketEmpty(existing)) {
      delete next.sessions[sessionId];
    }
  }
  return next;
}
