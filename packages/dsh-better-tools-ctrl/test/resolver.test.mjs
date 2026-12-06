import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyBatchMutation,
  applyRuleMutation,
  computeEffectiveDisabledSets,
  emptyRulesDocument,
  parseMcpToolName,
  resetScopeBucket,
  resolveMcpServer,
  resolveMcpTool,
  resolveSkill,
  resolveTool,
} from '../lib/index.js';

test('defaults to enabled when no rules are configured', () => {
  const doc = emptyRulesDocument();
  const res = resolveTool(doc, { scope: 'session', workspaceKey: '/repo/app', sessionId: 's1' }, 'bash');
  assert.deepEqual(res, {
    effective: true,
    localState: 'inherit',
    origin: 'default',
  });
});

test('cascades Global -> Workspace -> Session with bidirectional overrides', () => {
  let doc = emptyRulesDocument();
  doc = applyRuleMutation(doc, 'global', undefined, 'tool', 'bash', 'deny');
  doc = applyRuleMutation(doc, 'workspace', '/repo/app', 'tool', 'bash', 'allow');
  doc = applyRuleMutation(doc, 'session', 's2', 'tool', 'bash', 'deny');

  const atGlobal = resolveTool(doc, { scope: 'global' }, 'bash');
  assert.equal(atGlobal.effective, false);
  assert.equal(atGlobal.localState, 'deny');
  assert.equal(atGlobal.origin, 'global');

  const atWs = resolveTool(doc, { scope: 'workspace', workspaceKey: '/repo/app' }, 'bash');
  assert.equal(atWs.effective, true);
  assert.equal(atWs.localState, 'allow');
  assert.equal(atWs.origin, 'workspace');

  const atS1 = resolveTool(doc, { scope: 'session', workspaceKey: '/repo/app', sessionId: 's1' }, 'bash');
  assert.equal(atS1.effective, true);
  assert.equal(atS1.localState, 'inherit');
  assert.equal(atS1.origin, 'workspace');

  const atS2 = resolveTool(doc, { scope: 'session', workspaceKey: '/repo/app', sessionId: 's2' }, 'bash');
  assert.equal(atS2.effective, false);
  assert.equal(atS2.localState, 'deny');
  assert.equal(atS2.origin, 'session');
});

test('cascades parent session rules into subagents while allowing child overrides', () => {
  let doc = emptyRulesDocument();
  doc = applyRuleMutation(doc, 'session', 'parent-1', 'tool', 'web_fetch', 'deny');
  doc = applyRuleMutation(doc, 'session', 'parent-1', 'skill', 'deploy', 'deny');
  doc = applyRuleMutation(doc, 'session', 'child-2', 'skill', 'deploy', 'allow');

  const child1Tool = resolveTool(
    doc,
    { scope: 'session', sessionId: 'child-1', parentSessionIds: ['parent-1'] },
    'web_fetch',
  );
  assert.deepEqual(child1Tool, {
    effective: false,
    localState: 'inherit',
    origin: 'parent-session',
    originScopeId: 'parent-1',
  });

  const child2Skill = resolveSkill(
    doc,
    { scope: 'session', sessionId: 'child-2', parentSessionIds: ['parent-1'] },
    'deploy',
  );
  assert.deepEqual(child2Skill, {
    effective: true,
    localState: 'allow',
    origin: 'session',
    originScopeId: 'child-2',
  });
});

test('resolves MCP tools using scope-first Tool -> Server specificity', () => {
  let doc = emptyRulesDocument();
  doc = applyRuleMutation(doc, 'global', undefined, 'mcpTool', 'mcp__github__delete_repo', 'deny');
  doc = applyRuleMutation(doc, 'workspace', '/repo/a', 'mcpServer', 'github', 'deny');
  doc = applyRuleMutation(doc, 'workspace', '/repo/a', 'mcpTool', 'mcp__github__get_issue', 'allow');
  doc = applyRuleMutation(doc, 'session', 's1', 'mcpServer', 'github', 'allow');

  const wsAllowed = resolveMcpTool(doc, { scope: 'workspace', workspaceKey: '/repo/a' }, 'github', 'mcp__github__get_issue');
  assert.equal(wsAllowed.effective, true);
  assert.equal(wsAllowed.localState, 'allow');
  assert.equal(wsAllowed.origin, 'workspace');
  assert.equal(wsAllowed.viaServer, false);

  const wsDenied = resolveMcpTool(doc, { scope: 'workspace', workspaceKey: '/repo/a' }, 'github', 'mcp__github__list_prs');
  assert.equal(wsDenied.effective, false);
  assert.equal(wsDenied.localState, 'inherit');
  assert.equal(wsDenied.origin, 'workspace');
  assert.equal(wsDenied.viaServer, true);

  const sessAllowed = resolveMcpTool(
    doc,
    { scope: 'session', workspaceKey: '/repo/a', sessionId: 's1' },
    'github',
    'mcp__github__delete_repo',
  );
  assert.equal(sessAllowed.effective, true);
  assert.equal(sessAllowed.localState, 'inherit');
  assert.equal(sessAllowed.origin, 'session');
  assert.equal(sessAllowed.viaServer, true);

  const srvState = resolveMcpServer(doc, { scope: 'session', workspaceKey: '/repo/a', sessionId: 's1' }, 'github');
  assert.equal(srvState.effective, true);
  assert.equal(srvState.localState, 'allow');
  assert.equal(srvState.origin, 'session');
});

test('computes disabled sets accurately and supports batch/reset operations', () => {
  let doc = emptyRulesDocument();
  doc = applyBatchMutation(doc, 'global', undefined, [
    { kind: 'tool', name: 'bash', state: 'deny' },
    { kind: 'mcpServer', name: 'slack', state: 'deny' },
    { kind: 'mcpTool', name: 'mcp__slack__read_channel', state: 'allow' },
    { kind: 'skill', name: 'auto-release', state: 'deny' },
  ]);

  const disabled = computeEffectiveDisabledSets(
    doc,
    { scope: 'session', sessionId: 's1' },
    ['bash', 'read_file', 'mcp__slack__post_message', 'mcp__slack__read_channel'],
    ['auto-release', 'code-review'],
    parseMcpToolName,
  );

  assert.deepEqual([...disabled.disabledSystemTools], ['bash']);
  assert.deepEqual([...disabled.disabledMcpTools], ['mcp__slack__post_message']);
  assert.deepEqual([...disabled.disabledMcpServers], []);
  assert.deepEqual([...disabled.disabledSkills], ['auto-release']);

  doc = resetScopeBucket(doc, 'global', undefined);
  const afterReset = computeEffectiveDisabledSets(
    doc,
    { scope: 'session', sessionId: 's1' },
    ['bash', 'mcp__slack__post_message'],
    ['auto-release'],
    parseMcpToolName,
  );
  assert.equal(afterReset.allDisabledTools.size, 0);
  assert.equal(afterReset.disabledSkills.size, 0);
});

test('rejects prototype-polluting keys in mutations and ignores them safely during resolution', () => {
  const doc = emptyRulesDocument();
  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => applyRuleMutation(doc, 'global', undefined, 'tool', badKey, 'deny'),
      /forbidden key/i,
    );
    assert.throws(
      () => applyRuleMutation(doc, 'workspace', badKey, 'tool', 'bash', 'deny'),
      /forbidden key/i,
    );
    assert.throws(
      () => applyRuleMutation(doc, 'session', badKey, 'tool', 'bash', 'deny'),
      /forbidden key/i,
    );
    assert.throws(
      () => resetScopeBucket(doc, 'workspace', badKey),
      /forbidden key/i,
    );
    assert.throws(
      () => resetScopeBucket(doc, 'session', badKey),
      /forbidden key/i,
    );

    const resolved = resolveTool(
      doc,
      { scope: 'session', workspaceKey: badKey, sessionId: badKey },
      badKey,
    );
    assert.deepEqual(resolved, {
      effective: true,
      localState: 'inherit',
      origin: 'default',
    });
  }

  // Prototype methods like toString must never resolve as rules
  assert.equal(
    resolveTool(doc, { scope: 'session', workspaceKey: '/repo/a', sessionId: 's1' }, 'toString').origin,
    'default',
  );
  assert.equal(Object.prototype.bash, undefined);
});
