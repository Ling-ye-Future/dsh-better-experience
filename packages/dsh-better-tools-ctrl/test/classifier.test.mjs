import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildToolTaxonomyGroups,
  classifyTool,
  parseMcpToolName,
} from '../lib/index.js';

const PURPOSE_IDS = ['file-search', 'exec-terminal', 'collab-plan'];

test('parses MCP tool names strictly', () => {
  assert.deepEqual(parseMcpToolName('mcp__github__list_issues'), {
    server: 'github',
    tool: 'list_issues',
  });
  assert.deepEqual(parseMcpToolName('mcp__my-srv__nested__tool'), {
    server: 'my-srv',
    tool: 'nested__tool',
  });
  assert.equal(parseMcpToolName('bash'), null);
  assert.equal(parseMcpToolName('mcp__broken'), null);
});

test('collapses every built-in tool into one level-1 group', () => {
  const names = [
    'read',
    'write',
    'edit',
    'apply_patch',
    'read_image',
    'glob',
    'grep',
    'bash',
    'pwsh',
    'terminal_open',
    'job_list',
    'working_directory',
    'web_search',
    'web_fetch',
    'subagent',
    'send_message',
    'list_agents',
    'team_task_list',
    'workflow',
    'todo_write',
    'get_goal',
    'ask_user_question',
    'present',
    'skill',
    'schedule_create',
  ];
  for (const name of names) {
    const cls = classifyTool({ name });
    assert.equal(cls.pluginId, 'dsh-builtin', name + ' should join the built-in group');
    assert.equal(cls.pluginBuiltin, true);
    assert.ok(PURPOSE_IDS.includes(cls.purposeId), name + ' has an unknown purpose');
  }
});

test('keeps only three coarse purpose categories for built-in tools', () => {
  assert.equal(classifyTool({ name: 'read' }).purposeId, 'file-search');
  assert.equal(classifyTool({ name: 'grep' }).purposeId, 'file-search');
  assert.equal(classifyTool({ name: 'office_convert' }).purposeId, 'file-search');
  assert.equal(classifyTool({ name: 'bash' }).purposeId, 'exec-terminal');
  assert.equal(classifyTool({ name: 'pwsh' }).purposeId, 'exec-terminal');
  assert.equal(classifyTool({ name: 'job_kill' }).purposeId, 'exec-terminal');
  assert.equal(classifyTool({ name: 'web_search' }).purposeId, 'collab-plan');
  assert.equal(classifyTool({ name: 'send_message' }).purposeId, 'collab-plan');
  assert.equal(classifyTool({ name: 'todo_write' }).purposeId, 'collab-plan');
});

test('keeps third-party tools grouped by owning plugin name', () => {
  const explicit = classifyTool({
    name: 'custom_fetch',
    description: 'Fetch URL over HTTP',
    pluginId: '@acme/dsh-net',
  });
  assert.equal(explicit.pluginId, '@acme/dsh-net');
  assert.equal(explicit.pluginBuiltin, false);
  assert.equal(explicit.purposeId, 'collab-plan');

  const explicitShell = classifyTool({
    name: 'acme_shell',
    description: 'Execute a shell command',
    pluginId: '@acme/dsh-shell',
  });
  assert.equal(explicitShell.pluginId, '@acme/dsh-shell');
  assert.equal(explicitShell.purposeId, 'exec-terminal');

  const known = new Map([['ssh', '@example/dsh-ssh']]);
  const matched = classifyTool(
    { name: 'ssh_exec', description: 'Run shell command over SSH' },
    known,
  );
  assert.equal(matched.pluginId, '@example/dsh-ssh');
  assert.equal(matched.pluginBuiltin, false);
  assert.equal(matched.purposeId, 'exec-terminal');

  const unowned = classifyTool({ name: 'custom_alpha' });
  assert.equal(unowned.pluginId, 'other-plugins');
  assert.equal(unowned.pluginBuiltin, false);
});

test('folds @deepseek-ai plugins reported at runtime into the built-in group', () => {
  const fromMetadata = classifyTool({
    name: 'some_future_builtin',
    pluginId: '@deepseek-ai/dsh-tool-future',
  });
  assert.equal(fromMetadata.pluginId, 'dsh-builtin');
  assert.equal(fromMetadata.pluginBuiltin, true);

  const known = new Map([['future', '@deepseek-ai/dsh-tool-future']]);
  const fromPrefix = classifyTool({ name: 'future_run' }, known);
  assert.equal(fromPrefix.pluginId, 'dsh-builtin');
  assert.equal(fromPrefix.pluginBuiltin, true);
});

test('groups tools hierarchically into Ownership -> Purpose -> Tool', () => {
  const makeEntry = (name, effective = true) => ({
    name,
    description: '',
    classification: classifyTool({ name }),
    state: {
      effective,
      localState: effective ? 'inherit' : 'deny',
      origin: effective ? 'default' : 'global',
    },
  });

  const groups = buildToolTaxonomyGroups([
    makeEntry('read', true),
    makeEntry('write', false),
    makeEntry('bash', true),
    makeEntry('custom_alpha', true),
  ]);

  assert.deepEqual(groups.map(g => g.pluginId), ['dsh-builtin', 'other-plugins']);
  assert.equal(groups[0].pluginBuiltin, true);
  assert.equal(groups[0].enabledCount, 2);
  assert.equal(groups[0].totalCount, 3);
  assert.deepEqual(
    groups[0].purposes.map(p => p.purposeId),
    ['file-search', 'exec-terminal'],
  );
  assert.equal(groups[0].purposes[0].totalCount, 2);
});
