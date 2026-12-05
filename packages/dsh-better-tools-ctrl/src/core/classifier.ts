import {
  type PluginGroupView,
  type PurposeCategoryId,
  type PurposeGroupView,
  type RawToolDescriptor,
  type ToolClassification,
  type ToolEntryView,
} from '../shared/types.js';

export interface ParsedMcpTool {
  server: string;
  tool: string;
}

/**
 * Parse DeepSeek Harness MCP tool naming convention: `mcp__<server>__<tool>`.
 */
export function parseMcpToolName(rawName: string): ParsedMcpTool | null {
  if (!rawName.startsWith('mcp__')) return null;
  const sep = rawName.indexOf('__', 5);
  if (sep <= 5 || sep >= rawName.length - 2) return null;
  const server = rawName.slice(5, sep);
  const tool = rawName.slice(sep + 2);
  if (!server || !tool) return null;
  return { server, tool };
}

const BUILTIN_PLUGIN_SCOPE = '@deepseek-ai/';

/**
 * Every DeepSeek Harness built-in tool collapses into this single level-1 group.
 * New built-ins ship under `@deepseek-ai/*` and join it through the plugin prefix.
 */
const BUILTIN_GROUP = {
  id: 'dsh-builtin',
  labelZh: 'DSH 内置工具',
  labelEn: 'DSH Built-in Tools',
  order: 10,
} as const;

const OTHER_PLUGINS_GROUP = {
  id: 'other-plugins',
  labelZh: '第三方 / 其他插件工具',
  labelEn: 'Third-Party / Other Plugins',
  order: 900,
} as const;

const THIRD_PARTY_ORDER = 120;

/**
 * Single source of truth for built-in tool ownership and level-2 category.
 * Names come from the `@deepseek-ai/dsh-tool-*` registry; aliases cover
 * older/newer registries and long-standing ecosystem naming.
 */
const BUILTIN_TOOL_PURPOSES: Readonly<Record<string, PurposeCategoryId>> = {
  // Files & search
  read: 'file-search',
  write: 'file-search',
  edit: 'file-search',
  apply_patch: 'file-search',
  read_image: 'file-search',
  str_replace_editor: 'file-search',
  glob: 'file-search',
  grep: 'file-search',
  office_convert: 'file-search',
  office_render: 'file-search',
  office_recalculate: 'file-search',
  read_file: 'file-search',
  write_file: 'file-search',
  edit_file: 'file-search',
  create_file: 'file-search',
  replace_in_file: 'file-search',
  multi_edit: 'file-search',
  view_file: 'file-search',
  patch: 'file-search',
  delete: 'file-search',
  remove: 'file-search',
  move: 'file-search',
  rename: 'file-search',
  copy: 'file-search',
  mkdir: 'file-search',
  ls: 'file-search',
  list_dir: 'file-search',
  list_directory: 'file-search',
  find_files: 'file-search',
  find_by_name: 'file-search',
  search_files: 'file-search',
  search_content: 'file-search',
  grep_search: 'file-search',
  code_search: 'file-search',
  ripgrep: 'file-search',
  rg: 'file-search',

  // Execution & terminal
  bash: 'exec-terminal',
  pwsh: 'exec-terminal',
  shell: 'exec-terminal',
  powershell: 'exec-terminal',
  exec: 'exec-terminal',
  run_command: 'exec-terminal',
  command: 'exec-terminal',
  cmd: 'exec-terminal',
  run_code: 'exec-terminal',
  terminal: 'exec-terminal',
  terminal_open: 'exec-terminal',
  terminal_send: 'exec-terminal',
  terminal_read: 'exec-terminal',
  terminal_signal: 'exec-terminal',
  terminal_close: 'exec-terminal',
  terminal_list: 'exec-terminal',
  user_terminal_list: 'exec-terminal',
  user_terminal_read: 'exec-terminal',
  job_list: 'exec-terminal',
  job_output: 'exec-terminal',
  job_kill: 'exec-terminal',
  jobs: 'exec-terminal',
  kill_job: 'exec-terminal',
  manage_task: 'exec-terminal',
  working_directory: 'exec-terminal',
  cwd: 'exec-terminal',
  pwd: 'exec-terminal',
  set_cwd: 'exec-terminal',
  change_directory: 'exec-terminal',
  create_worktree: 'exec-terminal',
  load_workspace_dependencies: 'exec-terminal',
  ralph: 'exec-terminal',

  // Collaboration & planning
  ask_user_question: 'collab-plan',
  ask_question: 'collab-plan',
  present: 'collab-plan',
  todo: 'collab-plan',
  todo_write: 'collab-plan',
  todowrite: 'collab-plan',
  todoread: 'collab-plan',
  update_steps: 'collab-plan',
  goal: 'collab-plan',
  get_goal: 'collab-plan',
  create_goal: 'collab-plan',
  update_goal: 'collab-plan',
  plan: 'collab-plan',
  enter_plan_mode: 'collab-plan',
  exit_plan_mode: 'collab-plan',
  schedule: 'collab-plan',
  schedule_create: 'collab-plan',
  schedule_list: 'collab-plan',
  schedule_view: 'collab-plan',
  schedule_edit: 'collab-plan',
  skill: 'collab-plan',
  load_skill: 'collab-plan',
  use_skill: 'collab-plan',
  list_skills: 'collab-plan',
  web_search: 'collab-plan',
  web_fetch: 'collab-plan',
  search_web: 'collab-plan',
  fetch_url: 'collab-plan',
  http_fetch: 'collab-plan',
  fetch: 'collab-plan',
  subagent: 'collab-plan',
  subagent_fork: 'collab-plan',
  invoke_subagent: 'collab-plan',
  manage_subagents: 'collab-plan',
  spawn_subagent: 'collab-plan',
  fork_subagent: 'collab-plan',
  list_subagent_models: 'collab-plan',
  list_agents: 'collab-plan',
  wait_agent: 'collab-plan',
  send_message: 'collab-plan',
  interrupt_agent: 'collab-plan',
  team_task_create: 'collab-plan',
  team_task_list: 'collab-plan',
  team_task_get: 'collab-plan',
  team_task_update: 'collab-plan',
  swarm: 'collab-plan',
  broadcast: 'collab-plan',
  workflow: 'collab-plan',
  run_workflow: 'collab-plan',
  session_search: 'collab-plan',
  session_event_search: 'collab-plan',
  session_trace: 'collab-plan',
  session_event_trace: 'collab-plan',
  session_event_read: 'collab-plan',
  cordis_inspect_list: 'collab-plan',
  cordis_inspect_query: 'collab-plan',
  list_mcp_resources: 'collab-plan',
  list_mcp_resource_templates: 'collab-plan',
  read_mcp_resource: 'collab-plan',
  import_chat: 'collab-plan',
};

const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(BUILTIN_TOOL_PURPOSES));

export const PURPOSE_ORDER: readonly PurposeCategoryId[] = [
  'file-search',
  'exec-terminal',
  'collab-plan',
];

const FALLBACK_PURPOSE: PurposeCategoryId = 'collab-plan';

/**
 * Level-2 fallback for tools without an explicit entry: three coarse buckets.
 * Ordered from most specific signal (execution) to the collaboration default.
 */
const PURPOSE_RULES: ReadonlyArray<{ id: PurposeCategoryId; nameRe: RegExp; descRe: RegExp }> = [
  {
    id: 'exec-terminal',
    nameRe: /(bash|pwsh|powershell|shell|terminal|exec|command|cmd|job|process|cwd|pwd|ssh|worktree)/i,
    descRe: /\b(execute\s+(a\s+)?command|shell|terminal|subprocess|background\s+job|working\s+directory)\b/i,
  },
  {
    id: 'file-search',
    nameRe: /(read|write|edit|patch|file|dir|folder|mkdir|fs_|grep|glob|ripgrep|str_replace|office|docx|xlsx|pptx|pdf)/i,
    descRe: /\b(read|write|edit|patch|modify|create|delete)\s+(a\s+|the\s+)?(file|directory|folder|path)\b/i,
  },
  {
    id: 'collab-plan',
    nameRe: /(agent|team|todo|goal|plan|schedule|skill|web|http|url|fetch|session|cordis|workflow|message)/i,
    descRe: /\b(subagent|delegate|multi-agent|workflow|agent\s+team|todo|task\s+list|goal|plan\s+mode|web\s+search)\b/i,
  },
];

function inferPurpose(name: string, description: string): PurposeCategoryId {
  for (const rule of PURPOSE_RULES) {
    if (rule.nameRe.test(name)) return rule.id;
  }
  if (description) {
    for (const rule of PURPOSE_RULES) {
      if (rule.descRe.test(description)) return rule.id;
    }
  }
  return FALLBACK_PURPOSE;
}

function builtinClassification(name: string, description: string): ToolClassification {
  const known = BUILTIN_TOOL_PURPOSES[name.toLowerCase()];
  return {
    pluginId: BUILTIN_GROUP.id,
    pluginLabelZh: BUILTIN_GROUP.labelZh,
    pluginLabelEn: BUILTIN_GROUP.labelEn,
    pluginBuiltin: true,
    pluginOrder: BUILTIN_GROUP.order,
    purposeId: known ?? inferPurpose(name, description),
  };
}

function pluginClassification(pluginId: string, label: string, name: string, description: string): ToolClassification {
  const builtin = pluginId.startsWith(BUILTIN_PLUGIN_SCOPE);
  if (builtin) {
    return builtinClassification(name, description);
  }
  return {
    pluginId,
    pluginLabelZh: label,
    pluginLabelEn: label,
    pluginBuiltin: false,
    pluginOrder: THIRD_PARTY_ORDER,
    purposeId: inferPurpose(name, description),
  };
}

/**
 * Resolve two-level tool classification:
 * Level 1: Ownership (runtime plugin metadata -> built-in tool registry -> known plugin prefix -> other-plugins)
 * Level 2: Purpose category (three coarse buckets)
 *
 * Every DeepSeek Harness built-in tool lands in the single `dsh-builtin` group;
 * third-party tools stay grouped by their owning plugin name.
 */
export function classifyTool(
  tool: RawToolDescriptor,
  knownPlugins?: ReadonlyMap<string, string>,
): ToolClassification {
  const name = tool.name.trim();
  const description = (tool.description ?? '').trim();
  const lowerName = name.toLowerCase();

  // 1. Explicit runtime plugin ownership metadata from host (preferred when provided by DSH)
  const explicitPlugin = (tool.pluginId ?? '').trim();
  if (explicitPlugin) {
    const label = tool.pluginLabel?.trim() || explicitPlugin;
    return pluginClassification(explicitPlugin, label, name, description);
  }

  // 2. Known built-in DeepSeek Harness tool names and aliases
  if (BUILTIN_TOOL_NAMES.has(lowerName)) {
    return builtinClassification(name, description);
  }

  // 3. Match against runtime-installed plugin inventory (prefix / keyword heuristic)
  if (knownPlugins && knownPlugins.size > 0) {
    for (const [token, pluginName] of knownPlugins.entries()) {
      if (
        token.length >= 3 &&
        (lowerName.startsWith(`${token}_`) || lowerName.startsWith(`${token}-`) || lowerName === token)
      ) {
        const clean = pluginName.trim();
        return pluginClassification(clean, clean, name, description);
      }
    }
  }

  // 4. Fallback for third-party / custom tools without explicit owner
  return {
    pluginId: OTHER_PLUGINS_GROUP.id,
    pluginLabelZh: OTHER_PLUGINS_GROUP.labelZh,
    pluginLabelEn: OTHER_PLUGINS_GROUP.labelEn,
    pluginBuiltin: false,
    pluginOrder: OTHER_PLUGINS_GROUP.order,
    purposeId: inferPurpose(name, description),
  };
}

/**
 * Group resolved tools into a 2-level hierarchy:
 * Level 1: Ownership -> Level 2: Purpose Category -> Tool items.
 */
export function buildToolTaxonomyGroups(entries: readonly ToolEntryView[]): PluginGroupView[] {
  const byPlugin = new Map<
    string,
    {
      meta: ToolClassification;
      byPurpose: Map<PurposeCategoryId, ToolEntryView[]>;
    }
  >();

  for (const entry of entries) {
    const cls = entry.classification;
    let group = byPlugin.get(cls.pluginId);
    if (!group) {
      group = { meta: cls, byPurpose: new Map() };
      byPlugin.set(cls.pluginId, group);
    }
    const list = group.byPurpose.get(cls.purposeId) ?? [];
    list.push(entry);
    group.byPurpose.set(cls.purposeId, list);
  }

  const pluginGroups: PluginGroupView[] = [];
  for (const group of byPlugin.values()) {
    const purposes: PurposeGroupView[] = [];
    for (const purposeId of PURPOSE_ORDER) {
      const list = group.byPurpose.get(purposeId);
      if (!list || list.length === 0) continue;
      const sortedTools = [...list].sort((a, b) => a.name.localeCompare(b.name));
      purposes.push({
        purposeId,
        tools: sortedTools,
        enabledCount: sortedTools.filter((t) => t.state.effective).length,
        totalCount: sortedTools.length,
        overrideCount: sortedTools.filter((t) => t.state.localState !== 'inherit').length,
      });
    }

    const totalCount = purposes.reduce((sum, p) => sum + p.totalCount, 0);
    const enabledCount = purposes.reduce((sum, p) => sum + p.enabledCount, 0);
    const overrideCount = purposes.reduce((sum, p) => sum + p.overrideCount, 0);

    pluginGroups.push({
      pluginId: group.meta.pluginId,
      pluginLabelZh: group.meta.pluginLabelZh,
      pluginLabelEn: group.meta.pluginLabelEn,
      pluginBuiltin: group.meta.pluginBuiltin,
      pluginOrder: group.meta.pluginOrder,
      purposes,
      enabledCount,
      totalCount,
      overrideCount,
    });
  }

  pluginGroups.sort((a, b) => {
    if (a.pluginOrder !== b.pluginOrder) return a.pluginOrder - b.pluginOrder;
    return a.pluginId.localeCompare(b.pluginId);
  });

  return pluginGroups;
}
