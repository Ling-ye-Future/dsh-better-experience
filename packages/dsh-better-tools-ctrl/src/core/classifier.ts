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

interface PluginSpec {
  id: string;
  labelZh: string;
  labelEn: string;
  builtin: boolean;
  order: number;
  defaultPurpose: PurposeCategoryId;
  matchers: readonly RegExp[];
}

/**
 * Level-1 classification: Built-in DeepSeek Harness tool plugins & well-known ecosystem plugins.
 */
const BUILTIN_PLUGIN_SPECS: readonly PluginSpec[] = [
  {
    id: '@deepseek-ai/dsh-tool-fs',
    labelZh: '文件系统工具 (dsh-tool-fs)',
    labelEn: 'Filesystem (dsh-tool-fs)',
    builtin: true,
    order: 10,
    defaultPurpose: 'filesystem',
    matchers: [
      /^(read|write|edit|patch|multi_edit|apply_patch|delete|remove|move|rename|copy|mkdir|stat|ls|list_dir|list_directory|view_file|read_file|write_file|edit_file|replace_in_file|create_file|fs_.*)$/i,
    ],
  },
  {
    id: '@deepseek-ai/dsh-tool-fs-search',
    labelZh: '代码检索工具 (dsh-tool-fs-search)',
    labelEn: 'Code Search (dsh-tool-fs-search)',
    builtin: true,
    order: 15,
    defaultPurpose: 'search',
    matchers: [/^(glob|grep|ripgrep|rg|find_files|find_by_name|search_files|search_content|grep_search|code_search)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-bash',
    labelZh: '命令行终端 (dsh-tool-bash / pwsh)',
    labelEn: 'Shell & Terminal (dsh-tool-bash / pwsh)',
    builtin: true,
    order: 20,
    defaultPurpose: 'shell',
    matchers: [/^(bash|shell|pwsh|powershell|exec|run_command|command|terminal|cmd)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-jobs',
    labelZh: '后台任务管理 (dsh-tool-jobs)',
    labelEn: 'Background Jobs (dsh-tool-jobs)',
    builtin: true,
    order: 25,
    defaultPurpose: 'shell',
    matchers: [/^(jobs?|job_.*|background_.*|kill_job|manage_task)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-working-directory',
    labelZh: '工作目录工具 (dsh-tool-working-directory)',
    labelEn: 'Working Directory (dsh-tool-working-directory)',
    builtin: true,
    order: 28,
    defaultPurpose: 'shell',
    matchers: [/^(cwd|pwd|set_cwd|change_directory|working_directory)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-web',
    labelZh: '网络与网页工具 (dsh-tool-web)',
    labelEn: 'Web & Fetch (dsh-tool-web)',
    builtin: true,
    order: 30,
    defaultPurpose: 'web',
    matchers: [/^(web_search|web_fetch|search_web|fetch_url|http_fetch|fetch|browse|browser_.*)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-subagent',
    labelZh: '子代理协作 (dsh-tool-subagent)',
    labelEn: 'Subagent (dsh-tool-subagent)',
    builtin: true,
    order: 40,
    defaultPurpose: 'agents',
    matchers: [/^(subagent|subagent_.*|invoke_subagent|manage_subagents|spawn_subagent|fork_subagent)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-agent-team',
    labelZh: '多代理团队 (dsh-tool-agent-team)',
    labelEn: 'Agent Team (dsh-tool-agent-team)',
    builtin: true,
    order: 42,
    defaultPurpose: 'agents',
    matchers: [/^(agent_team.*|team_.*|send_message|swarm|broadcast)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-workflow',
    labelZh: '工作流编排 (dsh-tool-workflow)',
    labelEn: 'Workflow (dsh-tool-workflow)',
    builtin: true,
    order: 45,
    defaultPurpose: 'agents',
    matchers: [/^(workflow|workflow_.*|run_workflow)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-todo',
    labelZh: '任务与目标规划 (dsh-tool-todo / goal)',
    labelEn: 'Planning & Goals (dsh-tool-todo / goal)',
    builtin: true,
    order: 50,
    defaultPurpose: 'planning',
    matchers: [/^(todo|todo_.*|todowrite|todoread|goal|goal_.*|plan|enter_plan_mode|exit_plan_mode|ask_question|ask_user_question|update_steps|schedule)$/i],
  },
  {
    id: '@deepseek-ai/dsh-tool-skill',
    labelZh: '技能与插件工具 (dsh-tool-skill)',
    labelEn: 'Skills & Plugins (dsh-tool-skill)',
    builtin: true,
    order: 55,
    defaultPurpose: 'skills-plugins',
    matchers: [/^(skill|load_skill|use_skill|list_skills|find-plugin|install-plugin|plugin_.*)$/i],
  },
];

export const PURPOSE_ORDER: readonly PurposeCategoryId[] = [
  'filesystem',
  'search',
  'shell',
  'web',
  'agents',
  'planning',
  'skills-plugins',
  'other',
];

const PURPOSE_RULES: ReadonlyArray<{ id: PurposeCategoryId; nameRe: RegExp; descRe: RegExp }> = [
  {
    id: 'filesystem',
    nameRe: /(read|write|edit|patch|file|dir|folder|mkdir|fs_|delete_file|move_file|rename|ls)/i,
    descRe: /\b(read|write|edit|patch|modify|create|delete)\s+(a\s+|the\s+)?(file|directory|folder|path)\b/i,
  },
  {
    id: 'search',
    nameRe: /(grep|glob|ripgrep|find_file|search_file|search_content|code_search|symbol|outline)/i,
    descRe: /\b(search\s+files|regex|ripgrep|glob\s+pattern|find\s+files|codebase\s+search)\b/i,
  },
  {
    id: 'shell',
    nameRe: /(bash|pwsh|powershell|shell|terminal|exec|command|cmd|job|process|cwd|pwd|ssh)/i,
    descRe: /\b(execute\s+(a\s+)?command|shell|terminal|subprocess|background\s+job|working\s+directory)\b/i,
  },
  {
    id: 'web',
    nameRe: /(web|http|url|fetch|browse|browser|search_web|scrape|curl)/i,
    descRe: /\b(web\s+search|fetch\s+url|http\s+request|web\s+page|browser)\b/i,
  },
  {
    id: 'agents',
    nameRe: /(subagent|agent|team|swarm|workflow|delegate|spawn|fork|message)/i,
    descRe: /\b(subagent|delegate|spawn\s+agent|multi-agent|workflow|agent\s+team)\b/i,
  },
  {
    id: 'planning',
    nameRe: /(todo|goal|plan|question|ask_user|step|schedule|timer|memory|note)/i,
    descRe: /\b(todo|task\s+list|goal|plan\s+mode|ask\s+the\s+user|schedule|checklist)\b/i,
  },
  {
    id: 'skills-plugins',
    nameRe: /(skill|plugin|market|extension|package)/i,
    descRe: /\b(load\s+(a\s+)?skill|plugin\s+marketplace|install\s+plugin|dsh\s+plugin)\b/i,
  },
];

function inferPurpose(
  name: string,
  description: string,
  fallbackPurpose: PurposeCategoryId,
): PurposeCategoryId {
  for (const rule of PURPOSE_RULES) {
    if (rule.nameRe.test(name)) return rule.id;
  }
  if (description) {
    for (const rule of PURPOSE_RULES) {
      if (rule.descRe.test(description)) return rule.id;
    }
  }
  return fallbackPurpose;
}

function formatPluginLabel(pluginId: string): { zh: string; en: string } {
  const clean = pluginId.trim();
  return { zh: clean, en: clean };
}

/**
 * Resolve two-level tool classification:
 * Level 1: Plugin ownership (runtime metadata -> built-in plugin registry -> known plugin prefix -> other-plugins)
 * Level 2: Purpose category (deterministic name & description classification)
 */
export function classifyTool(
  tool: RawToolDescriptor,
  knownPlugins?: ReadonlyMap<string, string>,
): ToolClassification {
  const name = tool.name.trim();
  const description = (tool.description ?? '').trim();

  // 1. Explicit runtime plugin ownership metadata from host (preferred when provided by DSH)
  const explicitPlugin = (tool.pluginId ?? '').trim();
  if (explicitPlugin) {
    const builtinSpec = BUILTIN_PLUGIN_SPECS.find((s) => s.id === explicitPlugin);
    if (builtinSpec) {
      return {
        pluginId: builtinSpec.id,
        pluginLabelZh: builtinSpec.labelZh,
        pluginLabelEn: builtinSpec.labelEn,
        pluginBuiltin: true,
        pluginOrder: builtinSpec.order,
        purposeId: inferPurpose(name, description, builtinSpec.defaultPurpose),
      };
    }
    const label = tool.pluginLabel?.trim() || explicitPlugin;
    return {
      pluginId: explicitPlugin,
      pluginLabelZh: label,
      pluginLabelEn: label,
      pluginBuiltin: explicitPlugin.startsWith('@deepseek-ai/'),
      pluginOrder: explicitPlugin.startsWith('@deepseek-ai/') ? 60 : 120,
      purposeId: inferPurpose(name, description, 'other'),
    };
  }

  // 2. Known built-in DeepSeek Harness tool packages
  for (const spec of BUILTIN_PLUGIN_SPECS) {
    if (spec.matchers.some((re) => re.test(name))) {
      return {
        pluginId: spec.id,
        pluginLabelZh: spec.labelZh,
        pluginLabelEn: spec.labelEn,
        pluginBuiltin: spec.builtin,
        pluginOrder: spec.order,
        purposeId: inferPurpose(name, description, spec.defaultPurpose),
      };
    }
  }

  // 3. Match against runtime-installed plugin inventory (prefix / keyword heuristic)
  if (knownPlugins && knownPlugins.size > 0) {
    const lowerName = name.toLowerCase();
    for (const [token, pluginName] of knownPlugins.entries()) {
      if (token.length >= 3 && (lowerName.startsWith(`${token}_`) || lowerName.startsWith(`${token}-`) || lowerName === token)) {
        const labels = formatPluginLabel(pluginName);
        return {
          pluginId: pluginName,
          pluginLabelZh: labels.zh,
          pluginLabelEn: labels.en,
          pluginBuiltin: pluginName.startsWith('@deepseek-ai/'),
          pluginOrder: 120,
          purposeId: inferPurpose(name, description, 'other'),
        };
      }
    }
  }

  // 4. Fallback for third-party / custom tools without explicit owner
  return {
    pluginId: 'other-plugins',
    pluginLabelZh: '第三方 / 其他插件工具',
    pluginLabelEn: 'Third-Party / Other Plugins',
    pluginBuiltin: false,
    pluginOrder: 900,
    purposeId: inferPurpose(name, description, 'other'),
  };
}

/**
 * Group resolved tools into a 2-level hierarchy:
 * Level 1: Plugin Ownership -> Level 2: Purpose Category -> Tool items.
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
