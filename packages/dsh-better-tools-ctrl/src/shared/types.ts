export type RuleValue = 'allow' | 'deny';
export type TriState = 'inherit' | RuleValue;
export type ScopeLevel = 'global' | 'workspace' | 'session';
export type CapabilityKind = 'tool' | 'mcpServer' | 'mcpTool' | 'skill';

export type OriginLevel =
  | 'default'
  | 'global'
  | 'workspace'
  | 'parent-session'
  | 'session';

export type PurposeCategoryId =
  | 'filesystem'
  | 'search'
  | 'shell'
  | 'web'
  | 'agents'
  | 'planning'
  | 'skills-plugins'
  | 'other';

export interface ScopeRuleBucket {
  tools: Record<string, RuleValue>;
  mcpServers: Record<string, RuleValue>;
  mcpTools: Record<string, RuleValue>;
  skills: Record<string, RuleValue>;
}

export interface RulesDocument {
  version: 1;
  updatedAt: string;
  global: ScopeRuleBucket;
  workspaces: Record<string, ScopeRuleBucket>;
  sessions: Record<string, ScopeRuleBucket>;
}

export interface ScopeTarget {
  /** Which scope is currently being inspected or resolved up to. */
  scope: ScopeLevel;
  /** Normalized workspace path key (required when scope is workspace/session and cwd exists). */
  workspaceKey?: string;
  /** Current session ID (required when scope is session). */
  sessionId?: string;
  /** Parent session chain ordered from root ancestor to immediate parent. */
  parentSessionIds?: readonly string[];
}

export interface ResolvedItemState {
  /** Final effective enablement at this scope. */
  effective: boolean;
  /** Explicitly stored rule in the currently inspected scope, or 'inherit'. */
  localState: TriState;
  /** Which tier determined the effective value. */
  origin: OriginLevel;
  /** Scope identifier of the winning tier (workspace path or session id), if applicable. */
  originScopeId?: string;
  /** True when an MCP tool's effective state comes from its parent MCP server rule. */
  viaServer?: boolean;
}

export interface RawToolDescriptor {
  name: string;
  description?: string;
  pluginId?: string;
  pluginLabel?: string;
  source?: string;
}

export interface RawSkillDescriptor {
  name: string;
  description?: string;
  source?: string;
  provider?: string;
  path?: string;
  modelInvocable?: boolean;
}

export interface ToolClassification {
  pluginId: string;
  pluginLabelZh: string;
  pluginLabelEn: string;
  pluginBuiltin: boolean;
  pluginOrder: number;
  purposeId: PurposeCategoryId;
}

export interface ToolEntryView {
  name: string;
  description: string;
  classification: ToolClassification;
  state: ResolvedItemState;
}

export interface PurposeGroupView {
  purposeId: PurposeCategoryId;
  tools: ToolEntryView[];
  enabledCount: number;
  totalCount: number;
  overrideCount: number;
}

export interface PluginGroupView {
  pluginId: string;
  pluginLabelZh: string;
  pluginLabelEn: string;
  pluginBuiltin: boolean;
  pluginOrder: number;
  purposes: PurposeGroupView[];
  enabledCount: number;
  totalCount: number;
  overrideCount: number;
}

export interface McpToolEntryView {
  fullName: string;
  toolName: string;
  server: string;
  description: string;
  state: ResolvedItemState;
}

export interface McpServerGroupView {
  server: string;
  state: ResolvedItemState;
  tools: McpToolEntryView[];
  enabledCount: number;
  totalCount: number;
  overrideCount: number;
}

export interface SkillEntryView {
  name: string;
  description: string;
  source: string;
  provider: string;
  state: ResolvedItemState;
}

export interface WorkspaceSummary {
  key: string;
  displayName: string;
  rawPath: string;
  hasRules: boolean;
  overrideCount: number;
  active: boolean;
}

export interface ControlStateSnapshot {
  scope: ScopeLevel;
  sessionId?: string;
  parentSessionIds: string[];
  workspaceKey?: string;
  workspaceDisplayName?: string;
  toolGroups: PluginGroupView[];
  mcpServers: McpServerGroupView[];
  skills: SkillEntryView[];
  workspaces: WorkspaceSummary[];
  counts: {
    tools: { enabled: number; total: number; overrides: number };
    mcpServers: { enabled: number; total: number; overrides: number };
    mcpTools: { enabled: number; total: number; overrides: number };
    skills: { enabled: number; total: number; overrides: number };
  };
  updatedAt: string;
}

export interface SetRuleRequest {
  scope: ScopeLevel;
  scopeId?: string;
  kind: CapabilityKind;
  name: string;
  state: TriState;
}

export interface BatchRuleItem {
  kind: CapabilityKind;
  name: string;
  state: TriState;
}

export interface BatchRuleRequest {
  scope: ScopeLevel;
  scopeId?: string;
  items: BatchRuleItem[];
}

export interface ResetScopeRequest {
  scope: ScopeLevel;
  scopeId?: string;
  kind?: CapabilityKind;
}

export interface WorkspaceMutationRequest {
  path: string;
}
