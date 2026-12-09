import {
  type ControlStateSnapshot,
  type McpServerGroupView,
  type McpToolEntryView,
  type RawSkillDescriptor,
  type RawToolDescriptor,
  type ScopeLevel,
  type ScopeTarget,
  type SkillEntryView,
  type ToolEntryView,
  type WorkspaceSummary,
} from '../shared/types.js';
import { normalizeWorkspaceKey, workspaceDisplayName } from '../shared/path.js';
import {
  computeEffectiveDisabledSets,
  countBucketOverrides,
  type EffectiveDisabledSets,
  getOwn,
  resolveMcpServer,
  resolveMcpTool,
  resolveSkill,
  resolveTool,
} from '../core/resolver.js';
import {
  buildToolTaxonomyGroups,
  classifyTool,
  parseMcpToolName,
} from '../core/classifier.js';
import {
  type AgentLike,
  type HostServicesLike,
  type ScopedSkillsRegistryLike,
  type ScopedToolsRegistryLike,
  type SkillSummaryLike,
  type SystemPromptServiceLike,
  type ToolSchemaLike,
} from './types.js';
import { type RulesStore } from './store.js';

const SKILL_LOADER_TOOL_NAMES = new Set(['skill', 'load_skill', 'use_skill']);
const GUARD_PREFIX = '[dsh-better-tools-ctrl] Capability disabled for this session:';
const DISPOSAL_LIFECYCLE_EVENTS = [
  'agent/disposed',
  'agent/dispose',
  'agent/closed',
  'agent/removed',
  'session/delete',
  'session/archive',
  'session/remove',
  'session/closed',
] as const;

interface AgentEnforcementState {
  agent: AgentLike;
  toolRestrictDispose?: () => void;
  lastDenyKey: string;
  skillShadows: Map<string, () => void>;
  noteDispose?: () => void;
  disabled: EffectiveDisabledSets;
  lifecycleAttached?: boolean;
}

function isAgentDisposed(agent: AgentLike | undefined): boolean {
  if (!agent) return true;
  try {
    if (agent.disposed === true || agent.closed === true) return true;
  } catch {
    // Ignore proxy read errors on agent flags.
  }
  try {
    const ctx = agent.ctx;
    if (ctx) {
      if (ctx.scope?.active === false) return true;
      if (ctx.fiber?.disposed === true) return true;
    }
  } catch {
    // Strict Cordis Context Proxy rejects uninjected/reflective property access;
    // fall back to ctx.effect teardown, lifecycle events, and agents registry checks.
  }
  return false;
}

function readAgentService(agent: AgentLike, name: 'tools'): ScopedToolsRegistryLike | undefined;
function readAgentService(agent: AgentLike, name: 'skills'): ScopedSkillsRegistryLike | undefined;
function readAgentService(agent: AgentLike, name: 'systemPrompt'): SystemPromptServiceLike | undefined;
function readAgentService(agent: AgentLike, name: string): unknown {
  try {
    return agent.ctx?.get?.(name, false);
  } catch {
    return undefined;
  }
}

function extractSessionIdFromLifecyclePayload(payload: unknown): string | undefined {
  if (typeof payload === 'string') return extractString(payload);
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as {
    sessionId?: unknown;
    id?: unknown;
    agent?: { id?: unknown };
    session?: { id?: unknown };
  };
  return (
    extractString(record.sessionId) ??
    extractString(record.id) ??
    extractString(record.agent?.id) ??
    extractString(record.session?.id)
  );
}

function emptyDisabledSets(): EffectiveDisabledSets {
  return {
    disabledSystemTools: new Set(),
    disabledMcpTools: new Set(),
    disabledMcpServers: new Set(),
    allDisabledTools: new Set(),
    disabledSkills: new Set(),
  };
}

function extractString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractSkillNameFromArgs(args: unknown): string | null {
  if (typeof args === 'string') {
    try {
      return extractSkillNameFromArgs(JSON.parse(args));
    } catch {
      return null;
    }
  }
  if (typeof args !== 'object' || args === null) return null;
  const record = args as Record<string, unknown>;
  const candidate = record.name ?? record.skill ?? record.skillName;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

function renderDisabledPromptNote(disabled: EffectiveDisabledSets): string {
  const lines: string[] = [];
  if (disabled.disabledSystemTools.size > 0) {
    lines.push(`- Tools: ${[...disabled.disabledSystemTools].sort().join(', ')}`);
  }
  if (disabled.disabledMcpServers.size > 0) {
    lines.push(`- MCP servers: ${[...disabled.disabledMcpServers].sort().join(', ')}`);
  }
  const extraMcpTools = [...disabled.disabledMcpTools]
    .filter((full) => {
      const parsed = parseMcpToolName(full);
      return parsed === null || !disabled.disabledMcpServers.has(parsed.server);
    })
    .sort();
  if (extraMcpTools.length > 0) {
    lines.push(`- MCP tools: ${extraMcpTools.join(', ')}`);
  }
  if (disabled.disabledSkills.size > 0) {
    lines.push(`- Skills: ${[...disabled.disabledSkills].sort().join(', ')}`);
  }
  if (lines.length === 0) return '';
  return [
    'The user has disabled the following capabilities for this session (via dsh-better-tools-ctrl):',
    ...lines,
    'Do not call or invoke them. If the task requires one, inform the user that it is disabled in Tools Control.',
  ].join('\n');
}

export class CapabilityEnforcer {
  private readonly ctx: HostServicesLike;
  private readonly store: RulesStore;
  private readonly states = new Map<string, AgentEnforcementState>();
  private readonly syncQueues = new Map<string, Promise<void>>();
  private readonly latestGen = new Map<string, number>();
  private syncSeq = 0;
  private guardRegistered = false;
  private disposed = false;

  constructor(ctx: HostServicesLike, store: RulesStore) {
    this.ctx = ctx;
    this.store = store;
  }

  install(): void {
    this.ensureToolGuard();

    // Strip disabled tools (system & MCP) from assembled system prompt tool list.
    const unsubAssemble = this.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembled = await next();
      const sessionId = extractString(context.agent?.id);
      if (!sessionId || !assembled.tools) return assembled;
      const state = this.states.get(sessionId);
      if (!state || state.disabled.allDisabledTools.size === 0) return assembled;
      return {
        ...assembled,
        tools: assembled.tools.filter((tool) => {
          const name = extractString(tool.name);
          return !name || !state.disabled.allDisabledTools.has(name);
        }),
      };
    });

    // Apply policy immediately when a new agent or subagent is created.
    // Never let plugin enforcement failures abort DSH session creation.
    const unsubCreated = this.ctx.on('agent/created', async ({ agent }) => {
      if (this.disposed) return;
      try {
        this.ensureToolGuard();
        await this.syncAgent(agent);
      } catch (err) {
        this.warnSafe('failed to sync agent on agent/created', err);
      }
    });

    // Evict closed/disposed agents and deleted sessions promptly.
    const unsubLifecycle: Array<() => void> = [];
    for (const evName of DISPOSAL_LIFECYCLE_EVENTS) {
      try {
        const unsub = this.ctx.on(evName, (payload) => {
          if (this.disposed) return;
          const sid = extractSessionIdFromLifecyclePayload(payload);
          if (sid) this.evictAgent(sid);
        });
        if (typeof unsub === 'function') unsubLifecycle.push(unsub);
      } catch {
        // Ignore unsupported lifecycle events on partial mocks.
      }
    }

    // Re-reconcile active agents when tool registry changes (debounced to coalesce MCP bursts).
    let toolsChangeTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubToolsChange = this.ctx.on('tools/change', () => {
      if (this.disposed) return;
      this.ensureToolGuard();
      if (toolsChangeTimer !== null) clearTimeout(toolsChangeTimer);
      toolsChangeTimer = setTimeout(() => {
        toolsChangeTimer = null;
        if (!this.disposed) void this.syncAllAgents();
      }, 120);
      toolsChangeTimer.unref?.();
    });

    // Re-reconcile all active agents whenever rules change.
    const unsubStore = this.store.subscribe(async () => {
      if (this.disposed) return;
      await this.syncAllAgents();
    });

    // Defer initial sweep of pre-existing agents off the synchronous Host boot tick.
    const initialSyncTimer = setImmediate(() => {
      if (!this.disposed) void this.syncAllAgents();
    });
    initialSyncTimer.unref?.();

    this.ctx.effect(() => () => {
      this.disposed = true;
      clearImmediate(initialSyncTimer);
      if (toolsChangeTimer !== null) {
        clearTimeout(toolsChangeTimer);
        toolsChangeTimer = null;
      }
      unsubStore();
      if (typeof unsubAssemble === 'function') unsubAssemble();
      if (typeof unsubCreated === 'function') unsubCreated();
      if (typeof unsubToolsChange === 'function') unsubToolsChange();
      for (const unsub of unsubLifecycle) {
        try {
          unsub();
        } catch {
          // Ignore teardown errors.
        }
      }
      this.disposeAllHandles();
    }, 'dsh-better-tools-ctrl: enforcer lifecycle');
  }

  private ensureToolGuard(): void {
    if (this.guardRegistered) return;
    const tools = this.ctx.get('tools', false);
    if (!tools?.guard) return;
    const disposeGuard = tools.guard((execution) => {
      const sessionId = extractString(execution.agent?.id);
      const toolName = extractString(execution.name);
      if (!sessionId || !toolName) return undefined;
      const state = this.states.get(sessionId);
      if (!state) return undefined;

      if (state.disabled.allDisabledTools.has(toolName)) {
        return `${GUARD_PREFIX} tool "${toolName}" (re-enable in Tools Control)`;
      }

      if (SKILL_LOADER_TOOL_NAMES.has(toolName) && state.disabled.disabledSkills.size > 0) {
        const skillName = extractSkillNameFromArgs(execution.arguments);
        if (skillName && state.disabled.disabledSkills.has(skillName)) {
          return `${GUARD_PREFIX} skill "${skillName}" (re-enable in Tools Control or invoke manually)`;
        }
      }

      return undefined;
    });

    this.guardRegistered = true;
    this.ctx.effect(() => disposeGuard, 'dsh-better-tools-ctrl: tool guard');
  }

  private disposeStateHandles(state: AgentEnforcementState): void {
    try {
      state.toolRestrictDispose?.();
    } catch {
      // Ignore disposal errors during host teardown.
    }
    state.toolRestrictDispose = undefined;
    state.lastDenyKey = '';
    try {
      state.noteDispose?.();
    } catch {
      // Ignore disposal errors during host teardown.
    }
    state.noteDispose = undefined;
    for (const disposeShadow of state.skillShadows.values()) {
      try {
        disposeShadow();
      } catch {
        // Ignore disposal errors during host teardown.
      }
    }
    state.skillShadows.clear();
  }

  evictAgent(sessionId: string): void {
    this.latestGen.delete(sessionId);
    const state = this.states.get(sessionId);
    if (!state) return;
    this.states.delete(sessionId);
    this.disposeStateHandles(state);
  }

  private disposeAllHandles(): void {
    this.latestGen.clear();
    this.syncQueues.clear();
    for (const state of this.states.values()) {
      this.disposeStateHandles(state);
    }
    this.states.clear();
  }

  /**
   * Resolve parent session lineage from root ancestor to immediate parent.
   */
  resolveParentSessionIds(sessionId: string, agent?: AgentLike): string[] {
    const chain: string[] = [];
    const visited = new Set<string>([sessionId]);
    let currentId: string | undefined = sessionId;
    let currentAgent: AgentLike | undefined = agent ?? this.ctx.get('agents', false)?.get(sessionId);

    while (currentId) {
      const parentId = this.findImmediateParentId(currentId, currentAgent);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      chain.unshift(parentId);
      currentId = parentId;
      currentAgent = this.ctx.get('agents', false)?.get(parentId);
    }

    return chain;
  }

  private findImmediateParentId(sessionId: string, agent?: AgentLike): string | undefined {
    const fromHeader =
      extractString(agent?.session?.header?.parentSessionId) ??
      extractString(agent?.session?.header?.parentId) ??
      extractString(agent?.parentId);
    if (fromHeader && fromHeader !== sessionId) return fromHeader;

    const subagents = this.ctx.get('subagents', false);
    if (!subagents) return undefined;

    try {
      const direct = extractString(subagents.getParent?.(sessionId));
      if (direct && direct !== sessionId) return direct;
    } catch {
      // Optional subagent API unavailable.
    }

    try {
      const desc = subagents.getDescriptor?.(sessionId);
      const fromDesc = extractString(desc?.parentSessionId) ?? extractString(desc?.parentId);
      if (fromDesc && fromDesc !== sessionId) return fromDesc;
    } catch {
      // Optional subagent API unavailable.
    }

    try {
      const entries = subagents.list?.();
      if (entries) {
        for (const item of entries) {
          const itemId =
            extractString(item.sessionId) ??
            extractString(item.childId) ??
            extractString(item.id);
          if (itemId === sessionId) {
            const p = extractString(item.parentSessionId) ?? extractString(item.parentId);
            if (p && p !== sessionId) return p;
          }
        }
      }
    } catch {
      // Optional subagent API unavailable.
    }

    return undefined;
  }

  private collectActiveAgents(): AgentLike[] {
    const out = new Map<string, AgentLike>();
    const agentsSvc = this.ctx.get('agents', false);
    const liveFromSvc = new Map<string, AgentLike>();
    let hasAuthoritativeListing = false;

    if (agentsSvc) {
      const iter = agentsSvc.list?.() ?? agentsSvc.values?.();
      if (iter) {
        hasAuthoritativeListing = true;
        for (const agent of iter) {
          const id = extractString(agent.id);
          if (id && !isAgentDisposed(agent)) {
            liveFromSvc.set(id, agent);
          }
        }
      }
    }

    // Prune closed/disposed agents from tracked states and invoke their disposers cleanly.
    for (const [id, st] of [...this.states.entries()]) {
      if (isAgentDisposed(st.agent)) {
        this.evictAgent(id);
        continue;
      }
      if (agentsSvc) {
        const fromList = liveFromSvc.get(id);
        if (fromList) {
          out.set(id, fromList);
          continue;
        }
        const lookedUp = typeof agentsSvc.get === 'function' ? agentsSvc.get(id) : undefined;
        if (hasAuthoritativeListing || typeof agentsSvc.get === 'function') {
          if (!lookedUp || isAgentDisposed(lookedUp)) {
            this.evictAgent(id);
            continue;
          }
          out.set(id, lookedUp);
          continue;
        }
      }
      out.set(id, st.agent);
    }

    for (const [id, agent] of liveFromSvc.entries()) {
      out.set(id, agent);
    }

    return [...out.values()];
  }

  private collectKnownPluginTokens(): Map<string, string> {
    const map = new Map<string, string>();
    const loader = this.ctx.get('loader', false);
    const entries = loader?.entries?.() ?? loader?.list?.();
    if (!entries) return map;

    for (const entry of entries) {
      const pkgName =
        extractString(entry.name) ??
        extractString((entry as { options?: { name?: unknown } }).options?.name);
      if (!pkgName) continue;
      // Derive useful prefix tokens from package name, e.g. "dsh-connect-workbuddy" -> "workbuddy"
      const bare = pkgName.includes('/') ? pkgName.slice(pkgName.indexOf('/') + 1) : pkgName;
      const stripped = bare.replace(/^dsh-(?:connect-|plugin-|tool-|better-)?/i, '');
      if (stripped.length >= 3) {
        map.set(stripped.toLowerCase(), pkgName);
      }
      if (bare.length >= 3) {
        map.set(bare.toLowerCase(), pkgName);
      }
    }
    return map;
  }

  private collectTools(agent?: AgentLike): RawToolDescriptor[] {
    const toolsSvc = this.ctx.get('tools', false);
    if (!toolsSvc) return [];
    const byName = new Map<string, RawToolDescriptor>();

    const ingest = (iterable: Iterable<ToolSchemaLike>) => {
      for (const schema of iterable) {
        const name = extractString(schema.name);
        if (!name || byName.has(name)) continue;
        const pluginId =
          extractString(schema.pluginId) ??
          extractString(schema.plugin) ??
          extractString(schema.owner) ??
          extractString(schema.provider);
        byName.set(name, {
          name,
          description: extractString(schema.description) ?? '',
          ...(pluginId ? { pluginId } : {}),
          ...(extractString(schema.source) ? { source: extractString(schema.source) } : {}),
        });
      }
    };

    try {
      ingest(toolsSvc.schemas());
    } catch {
      // Ignore schema collection failures on partial mocks.
    }
    if (agent) {
      try {
        ingest(toolsSvc.schemas(agent));
      } catch {
        // Ignore scoped schema collection failures.
      }
    }

    return [...byName.values()];
  }

  private async collectSkills(cwd?: string, agent?: AgentLike): Promise<RawSkillDescriptor[]> {
    const skillsSvc = this.ctx.get('skills', false);
    if (!skillsSvc) return [];
    let list: readonly SkillSummaryLike[] = [];
    try {
      list = await skillsSvc.list({
        ...(cwd ? { cwd } : {}),
        ...(agent ? { scope: agent } : {}),
      });
    } catch {
      return [];
    }

    const byName = new Map<string, RawSkillDescriptor>();
    for (const item of list) {
      const name = extractString(item.name);
      if (!name || byName.has(name)) continue;
      byName.set(name, {
        name,
        description: extractString(item.description) ?? '',
        source: extractString(item.source) ?? 'custom',
        provider: extractString(item.provider) ?? 'dsh',
        ...(extractString(item.path) ? { path: extractString(item.path) } : {}),
        ...(typeof item.invocation?.modelInvocable === 'boolean'
          ? { modelInvocable: item.invocation.modelInvocable }
          : {}),
      });
    }
    return [...byName.values()];
  }

  async syncAllAgents(): Promise<void> {
    if (this.disposed) return;
    const agents = this.collectActiveAgents();
    await Promise.all(agents.map((agent) => this.syncAgent(agent)));
  }

  private isSyncStale(
    sessionId: string,
    gen: number,
    state?: AgentEnforcementState,
  ): boolean {
    if (this.disposed) return true;
    if (this.latestGen.get(sessionId) !== gen) return true;
    if (state && this.states.get(sessionId) !== state) return true;
    return false;
  }

  private warnSafe(contextMsg: string, err: unknown): void {
    try {
      const msg = err instanceof Error ? err.message : String(err);
      const rawLogger = this.ctx.get('logger', false);
      const logger = typeof rawLogger === 'function' ? rawLogger('dsh-better-tools-ctrl') : rawLogger;
      logger?.warn?.(`[dsh-better-tools-ctrl] ${contextMsg}: ${msg}`);
    } catch {
      // Logging must never throw.
    }
  }

  private attachAgentDisposalHook(sessionId: string, agent: AgentLike, state: AgentEnforcementState): void {
    if (state.lifecycleAttached) return;
    try {
      const effectFn = agent.ctx?.effect;
      if (typeof effectFn !== 'function') return;
      state.lifecycleAttached = true;
      effectFn.call(agent.ctx, () => () => {
        if (this.disposed) return;
        if (this.states.get(sessionId)?.agent === agent) {
          this.evictAgent(sessionId);
        }
      }, 'dsh-better-tools-ctrl: agent eviction');
    } catch {
      // Ignore optional agent ctx effect hook failures on strict proxies/mocks.
    }
  }

  syncAgent(agent: AgentLike): Promise<void> {
    const sessionId = extractString(agent.id);
    if (!sessionId || this.disposed) return Promise.resolve();
    if (isAgentDisposed(agent)) {
      this.evictAgent(sessionId);
      return Promise.resolve();
    }

    const gen = ++this.syncSeq;
    this.latestGen.set(sessionId, gen);

    const prev = this.syncQueues.get(sessionId) ?? Promise.resolve();
    const task = prev
      .catch(() => {
        // Isolate previous sync failures so subsequent syncs still run.
      })
      .then(() => this.runSyncAgent(agent, sessionId, gen));

    const tracked = task.finally(() => {
      if (this.syncQueues.get(sessionId) === tracked) {
        this.syncQueues.delete(sessionId);
      }
    });
    this.syncQueues.set(sessionId, tracked);
    return tracked;
  }

  private async runSyncAgent(agent: AgentLike, sessionId: string, gen: number): Promise<void> {
    if (this.isSyncStale(sessionId, gen) || isAgentDisposed(agent)) return;

    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        agent,
        lastDenyKey: '',
        skillShadows: new Map(),
        disabled: emptyDisabledSets(),
      };
      this.states.set(sessionId, state);
      this.attachAgentDisposalHook(sessionId, agent, state);
    } else if (state.agent !== agent) {
      this.disposeStateHandles(state);
      state.agent = agent;
      state.lifecycleAttached = false;
      this.attachAgentDisposalHook(sessionId, agent, state);
    }

    const cwd = extractString(agent.session?.header?.cwd);
    const workspaceKey = cwd ? normalizeWorkspaceKey(cwd) : undefined;
    const parentSessionIds = this.resolveParentSessionIds(sessionId, agent);

    const target: ScopeTarget = {
      scope: 'session',
      sessionId,
      parentSessionIds,
      ...(workspaceKey ? { workspaceKey } : {}),
    };

    const availableTools = this.collectTools(agent).map((t) => t.name);
    const availableSkills = (await this.collectSkills(cwd, agent)).map((s) => s.name);

    if (this.isSyncStale(sessionId, gen, state) || isAgentDisposed(agent)) return;

    const nextDisabled = computeEffectiveDisabledSets(
      this.store.getDocument(),
      target,
      availableTools,
      availableSkills,
      parseMcpToolName,
    );
    state.disabled = nextDisabled;

    // 1. Sync scoped tools.restrict({ deny }) only when deny set actually changes
    const scopedTools = readAgentService(agent, 'tools');
    if (scopedTools && typeof scopedTools.restrict === 'function') {
      const denyList = [...nextDisabled.allDisabledTools].sort();
      const nextDenyKey = denyList.join('\0');
      if (nextDenyKey !== state.lastDenyKey) {
        const prevDispose = state.toolRestrictDispose;
        if (denyList.length > 0) {
          try {
            state.toolRestrictDispose = scopedTools.restrict({ deny: denyList });
          } catch {
            state.toolRestrictDispose = undefined;
          }
        } else {
          state.toolRestrictDispose = undefined;
        }
        state.lastDenyKey = nextDenyKey;
        try {
          prevDispose?.();
        } catch {
          // Ignore cleanup errors for stale restrict handles.
        }
      }
    }

    // 2. Sync scoped skill shadows (modelInvocable: false, userInvocable: true)
    await this.syncSkillShadows(
      agent,
      state,
      cwd,
      nextDisabled.disabledSkills,
      () => this.isSyncStale(sessionId, gen, state) || isAgentDisposed(agent),
    );

    if (this.isSyncStale(sessionId, gen, state) || isAgentDisposed(agent)) return;

    // 3. Ensure system prompt context notice is attached once
    if (!state.noteDispose) {
      const systemPrompt = readAgentService(agent, 'systemPrompt');
      if (systemPrompt && typeof systemPrompt.context === 'function') {
        try {
          state.noteDispose = systemPrompt.context({
            name: 'dsh-better-tools-ctrl:disabled-capabilities',
            order: 905,
            text: () => renderDisabledPromptNote(state.disabled),
          });
        } catch {
          // Ignore optional systemPrompt hook failures.
        }
      }
    }
  }

  private async syncSkillShadows(
    agent: AgentLike,
    state: AgentEnforcementState,
    cwd: string | undefined,
    disabledSkills: ReadonlySet<string>,
    isStale: () => boolean,
  ): Promise<void> {
    if (isStale()) return;

    // Release shadows for skills that are now re-enabled.
    for (const [name, dispose] of [...state.skillShadows.entries()]) {
      if (!disabledSkills.has(name)) {
        try {
          dispose();
        } catch {
          // Ignore stale shadow disposal errors.
        }
        state.skillShadows.delete(name);
      }
    }

    if (disabledSkills.size === 0) return;

    const scopedSkills = readAgentService(agent, 'skills');
    const skillsSvc = this.ctx.get('skills', false);
    if (!scopedSkills || typeof scopedSkills.register !== 'function' || !skillsSvc) return;

    const missingNames = [...disabledSkills].filter((name) => !state.skillShadows.has(name));
    if (missingNames.length === 0) return;

    await Promise.all(
      missingNames.map(async (name) => {
        if (isStale()) return;
        try {
          const original = await skillsSvc.get(name, {
            ...(cwd ? { cwd } : {}),
            scope: agent,
          });
          if (isStale() || state.skillShadows.has(name)) return;
          if (
            !original ||
            typeof original.name !== 'string' ||
            typeof original.description !== 'string' ||
            typeof original.content !== 'string'
          ) {
            return;
          }
          const dispose = scopedSkills.register({
            name: original.name,
            description: original.description,
            content: original.content,
            source: extractString(original.source) ?? 'custom',
            provider: extractString(original.provider) ?? 'dsh-better-tools-ctrl',
            ...(original.resourceBase !== undefined ? { resourceBase: original.resourceBase } : {}),
            ...(extractString(original.path) ? { path: extractString(original.path) } : {}),
            invocation: {
              modelInvocable: false,
              userInvocable: true,
            },
          });
          if (isStale()) {
            try {
              dispose();
            } catch {
              // Ignore cleanup errors for stale shadow registration.
            }
            return;
          }
          state.skillShadows.set(name, dispose);
        } catch {
          // Ignore transient skill lookup errors; tool guard still enforces protection.
        }
      }),
    );
  }

  collectWorkspaces(activeWorkspaceKey?: string): WorkspaceSummary[] {
    const doc = this.store.getDocument();
    const map = new Map<string, { rawPath: string }>();

    // 1. From stored workspace rules
    for (const key of Object.keys(doc.workspaces)) {
      map.set(key, { rawPath: key });
    }

    // 2. From DSH workspaceRegistry service
    const registry = this.ctx.get('workspaceRegistry', false);
    try {
      const list = registry?.list?.() ?? [];
      for (const item of list) {
        const raw =
          typeof item === 'string'
            ? item
            : extractString(item.path) ?? extractString(item.cwd) ?? extractString(item.root);
        if (!raw) continue;
        const key = normalizeWorkspaceKey(raw);
        if (key && !map.has(key)) map.set(key, { rawPath: raw });
      }
    } catch {
      // Optional workspaceRegistry unavailable.
    }

    // 3. From active agents' session cwd
    for (const agent of this.collectActiveAgents()) {
      const cwd = extractString(agent.session?.header?.cwd);
      if (!cwd) continue;
      const key = normalizeWorkspaceKey(cwd);
      if (key && !map.has(key)) map.set(key, { rawPath: cwd });
    }

    // 4. Current requested workspace
    if (activeWorkspaceKey && !map.has(activeWorkspaceKey)) {
      map.set(activeWorkspaceKey, { rawPath: activeWorkspaceKey });
    }

    return [...map.entries()]
      .map(([key, info]) => {
        const bucket = getOwn(doc.workspaces, key);
        return {
          key,
          displayName: workspaceDisplayName(key),
          rawPath: info.rawPath,
          hasRules: bucket !== undefined,
          overrideCount: countBucketOverrides(bucket),
          active: activeWorkspaceKey !== undefined && key === activeWorkspaceKey,
        };
      })
      .sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });
  }

  async buildStateSnapshot(options: {
    scope: ScopeLevel;
    sessionId?: string;
    workspacePath?: string;
  }): Promise<ControlStateSnapshot> {
    const doc = this.store.getDocument();
    const sessionId = extractString(options.sessionId);
    const agent = sessionId ? this.ctx.get('agents', false)?.get(sessionId) : undefined;
    const rawCwd =
      extractString(options.workspacePath) ?? extractString(agent?.session?.header?.cwd);
    const workspaceKey = rawCwd ? normalizeWorkspaceKey(rawCwd) : undefined;
    const parentSessionIds =
      sessionId && options.scope === 'session'
        ? this.resolveParentSessionIds(sessionId, agent)
        : [];

    const target: ScopeTarget = {
      scope: options.scope,
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(parentSessionIds.length > 0 ? { parentSessionIds } : {}),
    };

    const rawTools = this.collectTools(agent);
    const rawSkills = await this.collectSkills(rawCwd, agent);
    const knownPlugins = this.collectKnownPluginTokens();

    const systemToolEntries: ToolEntryView[] = [];
    const mcpByServer = new Map<string, RawToolDescriptor[]>();

    for (const tool of rawTools) {
      const parsed = parseMcpToolName(tool.name);
      if (parsed !== null) {
        const list = mcpByServer.get(parsed.server) ?? [];
        list.push(tool);
        mcpByServer.set(parsed.server, list);
      } else {
        systemToolEntries.push({
          name: tool.name,
          description: tool.description ?? '',
          classification: classifyTool(tool, knownPlugins),
          state: resolveTool(doc, target, tool.name),
        });
      }
    }

    // Ensure configured MCP servers without currently connected tools remain visible.
    const wsBucket = workspaceKey ? getOwn(doc.workspaces, workspaceKey) : undefined;
    const sessBucket = sessionId ? getOwn(doc.sessions, sessionId) : undefined;
    const configuredServers = new Set<string>([
      ...Object.keys(doc.global.mcpServers),
      ...Object.keys(wsBucket?.mcpServers ?? {}),
      ...Object.keys(sessBucket?.mcpServers ?? {}),
    ]);
    for (const server of configuredServers) {
      if (!mcpByServer.has(server)) {
        mcpByServer.set(server, []);
      }
    }

    const toolGroups = buildToolTaxonomyGroups(systemToolEntries);

    const mcpServers: McpServerGroupView[] = [...mcpByServer.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([server, tools]) => {
        const serverState = resolveMcpServer(doc, target, server);
        const toolViews: McpToolEntryView[] = tools
          .map((t) => {
            const parsed = parseMcpToolName(t.name)!;
            return {
              fullName: t.name,
              toolName: parsed.tool,
              server,
              description: t.description ?? '',
              state: resolveMcpTool(doc, target, server, t.name),
            };
          })
          .sort((a, b) => a.toolName.localeCompare(b.toolName));

        return {
          server,
          state: serverState,
          tools: toolViews,
          enabledCount: toolViews.filter((t) => t.state.effective).length,
          totalCount: toolViews.length,
          overrideCount:
            (serverState.localState !== 'inherit' ? 1 : 0) +
            toolViews.filter((t) => t.state.localState !== 'inherit').length,
        };
      });

    const skills: SkillEntryView[] = rawSkills
      .map((s) => ({
        name: s.name,
        description: s.description ?? '',
        source: s.source ?? 'custom',
        provider: s.provider ?? 'dsh',
        state: resolveSkill(doc, target, s.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const mcpToolsTotal = mcpServers.reduce((s, g) => s + g.totalCount, 0);
    const mcpToolsEnabled = mcpServers.reduce((s, g) => s + g.enabledCount, 0);
    const mcpToolsOverrides = mcpServers.reduce(
      (s, g) => s + g.tools.filter((t) => t.state.localState !== 'inherit').length,
      0,
    );

    return {
      scope: options.scope,
      ...(sessionId ? { sessionId } : {}),
      parentSessionIds,
      ...(workspaceKey ? { workspaceKey, workspaceDisplayName: workspaceDisplayName(workspaceKey) } : {}),
      toolGroups,
      mcpServers,
      skills,
      workspaces: this.collectWorkspaces(workspaceKey),
      counts: {
        tools: {
          enabled: systemToolEntries.filter((t) => t.state.effective).length,
          total: systemToolEntries.length,
          overrides: systemToolEntries.filter((t) => t.state.localState !== 'inherit').length,
        },
        mcpServers: {
          enabled: mcpServers.filter((m) => m.state.effective).length,
          total: mcpServers.length,
          overrides: mcpServers.filter((m) => m.state.localState !== 'inherit').length,
        },
        mcpTools: {
          enabled: mcpToolsEnabled,
          total: mcpToolsTotal,
          overrides: mcpToolsOverrides,
        },
        skills: {
          enabled: skills.filter((s) => s.state.effective).length,
          total: skills.length,
          overrides: skills.filter((s) => s.state.localState !== 'inherit').length,
        },
      },
      updatedAt: doc.updatedAt,
    };
  }
}
