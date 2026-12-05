import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildToolTaxonomyGroups,
  classifyTool,
  parseMcpToolName,
} from '../lib/index.js';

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

test('classifies built-in tools by Plugin Ownership (L1) and Purpose (L2)', () => {
  const readCls = classifyTool({ name: 'read_file', description: 'Read a file from disk' });
  assert.equal(readCls.pluginId, '@deepseek-ai/dsh-tool-fs');
  assert.equal(readCls.pluginBuiltin, true);
  assert.equal(readCls.purposeId, 'filesystem');

  const grepCls = classifyTool({ name: 'grep', description: 'Search content using regex' });
  assert.equal(grepCls.pluginId, '@deepseek-ai/dsh-tool-fs-search');
  assert.equal(grepCls.purposeId, 'search');

  const bashCls = classifyTool({ name: 'bash', description: 'Execute a shell command' });
  assert.equal(bashCls.pluginId, '@deepseek-ai/dsh-tool-bash');
  assert.equal(bashCls.purposeId, 'shell');
});

test('respects explicit runtime plugin metadata and known plugin prefixes', () => {
  const explicit = classifyTool({
    name: 'custom_fetch',
    description: 'Fetch URL over HTTP',
    pluginId: '@acme/dsh-net',
  });
  assert.equal(explicit.pluginId, '@acme/dsh-net');
  assert.equal(explicit.pluginBuiltin, false);
  assert.equal(explicit.purposeId, 'web');

  const known = new Map([['ssh', '@example/dsh-ssh']]);
  const matched = classifyTool(
    { name: 'ssh_exec', description: 'Run shell command over SSH' },
    known,
  );
  assert.equal(matched.pluginId, '@example/dsh-ssh');
  assert.equal(matched.purposeId, 'shell');
});

test('groups tools hierarchically into Plugin -> Purpose -> Tool', () => {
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
    makeEntry('read_file', true),
    makeEntry('write_file', false),
    makeEntry('bash', true),
    makeEntry('custom_alpha', true),
  ]);

  assert.deepEqual(groups.map(g => g.pluginId), [
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-bash',
    'other-plugins',
  ]);
  assert.equal(groups[0].enabledCount, 1);
  assert.equal(groups[0].totalCount, 2);
  assert.equal(groups[0].purposes[0].purposeId, 'filesystem');
});
