import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import {
  buildRemoteCommandExecutor,
  resolveComposerSessionId,
  togglePlanGrillModes,
} from '../src/client.js';
import {
  checkAdmission,
  createCommandToggleProjection,
  detectGateToolInEvent,
  effectiveProjectionActive,
  executeSessionCommand,
  parseToolCallArgs,
  readVolatile,
  resolveSessionAgent,
} from '../src/host.js';
import { extractTocItems, remarkHeadingSlugs } from '../src/markdown.js';
import { resolveWorkspaceLink } from '../src/workspace-path.js';

test('HTTP admission fails closed on missing or invalid Host responses', () => {
  const req = {};
  assert.equal(checkAdmission({ admit: input => ({ peer: { input } }) }, req), undefined);
  assert.equal(checkAdmission({ admit: () => ({ rejection: 401 }) }, req), 401);
  assert.equal(checkAdmission({ requestRejection: () => 403 }, req), 403);
  assert.equal(checkAdmission({ requestRejection: () => undefined }, req), undefined);
  for (const invalid of [null, {}, false, { peer: null }, { peer: [] }, { rejection: 200 }]) {
    assert.equal(checkAdmission({ admit: () => invalid, requestRejection: () => undefined }, req), 503);
  }
  assert.equal(checkAdmission({ admit() { throw new Error('service unavailable'); } }, req), 503);
  assert.equal(checkAdmission({ admit: null, requestRejection: () => undefined }, req), 503);
  assert.equal(checkAdmission({ requestRejection: () => null }, req), 503);
  assert.equal(checkAdmission(undefined, req), 503);
});

test('extractTocItems stays 100% synchronized with remarkHeadingSlugs across 4-backtick carousel + inner fences + h5/h6', () => {
  const md = [
    '# [NEW] Intro Section',
    '',
    '````carousel',
    '### Slide One Heading (Inside Carousel)',
    '```js',
    'const x = 1;',
    '```',
    '<!-- slide -->',
    '## Slide Two Heading (Inside Carousel)',
    '````',
    '',
    '##### Deep H5 Heading (Skipped in TOC but increments AST seq)',
    '',
    '## Real Second Top Heading',
    '',
    'Setext Level Two',
    '----------------',
  ].join('\n');

  const toc = extractTocItems(md, 'doc-');
  const tree = fromMarkdown(md);
  remarkHeadingSlugs({ prefix: 'doc-', alwaysAssignId: true })(tree);

  const astHeadings = [];
  (function walk(node) {
    if (node.type === 'heading') {
      astHeadings.push({ depth: node.depth, id: node.data?.hProperties?.id });
    }
    node.children?.forEach(walk);
  })(tree);

  // AST has 4 real headings: h1 (doc-h-1), h5 (doc-h-2), h2 (doc-h-3), setext h2 (doc-h-4)
  assert.equal(astHeadings.length, 4);
  // TOC excludes carousel headings and h5, keeping exact matching IDs!
  assert.deepEqual(toc.map(i => ({ id: i.id, depth: i.depth, text: i.text })), [
    { id: 'doc-h-1', depth: 1, text: 'Intro Section' },
    { id: 'doc-h-3', depth: 2, text: 'Real Second Top Heading' },
    { id: 'doc-h-4', depth: 2, text: 'Setext Level Two' },
  ]);
});

test('resolveWorkspaceLink handles Windows extended-length prefixes, doc-relative ../, and blocks traversal', () => {
  assert.deepEqual(
    resolveWorkspaceLink('file:///D:/repo/packages/a/index.js#L10-L20', { cwd: '\\\\?\\D:\\repo' }),
    { kind: 'file', path: 'packages/a/index.js', line: 10, lineEnd: 20 },
  );
  assert.deepEqual(
    resolveWorkspaceLink('../shared/util.js#L5', { cwd: 'D:/repo', filePath: 'packages/app/README.md' }),
    { kind: 'file', path: 'packages/shared/util.js', line: 5 },
  );
  assert.equal(
    resolveWorkspaceLink('../../../etc/passwd', { cwd: 'D:/repo', filePath: 'packages/app/README.md' }),
    undefined,
  );
});

test('parseToolCallArgs & detectGateToolInEvent handle DSH 0.2.x serialized arguments JSON and legacy args objects', () => {
  assert.deepEqual(
    parseToolCallArgs({ type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.js' }) } }),
    { file_path: 'src/a.js' },
  );
  assert.deepEqual(parseToolCallArgs({ type: 'tool/call', data: { name: 'edit', arguments: '{malformed' } }), {});
  assert.equal(detectGateToolInEvent({ type: 'tool/call', data: { name: 'ask_user_question' } }), 'ask_user_question');
  assert.equal(
    detectGateToolInEvent({
      type: 'tool/call',
      data: { name: 'run_code', args: { code: 'const ans = await tools.ask_user_question({ questions: [] });' } },
    }),
    'ask_user_question',
  );
  assert.equal(
    detectGateToolInEvent({
      type: 'tool/call',
      data: { name: 'run_code', arguments: JSON.stringify({ code: 'return await tools.exit_plan_mode({ plan: "# Plan" });' }) },
    }),
    'exit_plan_mode',
  );
  assert.equal(
    detectGateToolInEvent({
      type: 'tool/call',
      data: { name: 'run_code', args: { code: 'await tools.exit_plan_mode({ plan: "ok" });' } },
    }),
    'exit_plan_mode',
  );
  assert.equal(detectGateToolInEvent({ type: 'tool/call', data: { name: 'run_code', args: { code: 'console.log(1)' } } }), null);
});

test('createCommandToggleProjection aligns step/start, command/run, command/done and custom extraApply', () => {
  let autoExit = false;
  const proj = createCommandToggleProjection({
    key: 'grill',
    commandName: 'grill-me',
    extraApply(state, event) {
      if (event.type === 'plan/mode' && event.data?.active === false && readVolatile(autoExit, true)) {
        return { ...state, active: false, wanted: null };
      }
      return state;
    },
  });
  let s = proj.init();
  s = proj.apply(s, { type: 'command/run', data: { name: 'grill-me', commandId: 'c1', args: '' } });
  assert.equal(effectiveProjectionActive(proj.wire.view(s)), true);
  s = proj.apply(s, { type: 'command/done', data: { commandId: 'c1', kind: 'success' } });
  assert.equal(s.active, true);
  // With autoExit = false, plan/mode exit keeps grill active!
  s = proj.apply(s, { type: 'plan/mode', data: { active: false } });
  assert.equal(s.active, true);
  autoExit = true;
  s = proj.apply(s, { type: 'plan/mode', data: { active: false } });
  assert.equal(s.active, false);
});

test('buildRemoteCommandExecutor, resolveComposerSessionId, togglePlanGrillModes, and resolveSessionAgent match DSH 0.2.2-rc.5 contracts', async () => {
  const calls = [];
  const tokenController = new AbortController();
  const mockCtx = {
    sessions: {
      subagentAddress: id => (id === 'sub-1' ? { rootId: 's-root', childId: 'sub-1' } : undefined),
    },
    remote: {
      commands: {
        async execute(...args) {
          if (args.length !== 3 && args.length !== 4) {
            throw new Error(`client api: commands/execute expected 3 business argument(s) plus an optional AbortSignal, got ${args.length}`);
          }
          const [agentId, line, attachments, callerSignal] = args;
          if (args.length === 4 && callerSignal !== undefined) {
            // Exact runtime check performed by @deepseek-ai/dsh-api-gateway prepareInvocation:
            AbortSignal.any([tokenController.signal, callerSignal]);
          }
          calls.push({ agentId, line, attachments, isAbortSignal: callerSignal instanceof AbortSignal });
          if (line === '/plan' && agentId === 's-no-plan') {
            return { ok: true, value: undefined };
          }
          if (line === '/grill-me bad') {
            return { ok: true, value: { commandId: 'c-err', result: { kind: 'error', text: 'Bad syntax' } } };
          }
          return { ok: true, value: { commandId: 'c-ok', result: { kind: 'success', text: 'ok' } } };
        },
      },
    },
  };

  assert.equal(resolveComposerSessionId(mockCtx, 's-root'), 's-root');
  assert.equal(resolveComposerSessionId(mockCtx, 'sub-1'), '');
  assert.equal(buildRemoteCommandExecutor(mockCtx, 'sub-1'), null);

  const execRoot = buildRemoteCommandExecutor(mockCtx, 's-root');
  assert.equal(await execRoot('/plan'), null);
  assert.deepEqual(calls[0], { agentId: 's-root', line: '/plan', attachments: [], isAbortSignal: true });
  assert.equal(await execRoot('/grill-me bad'), 'Bad syntax');

  // Graceful degradation when custom preset lacks /plan
  const execNoPlan = buildRemoteCommandExecutor(mockCtx, 's-no-plan');
  const degraded = await togglePlanGrillModes({
    ctx: mockCtx,
    sessionId: 's-no-plan',
    target: 'both',
    planView: { active: false, pending: false },
    grillView: { active: false, pending: false },
    executeCommand: execNoPlan,
  });
  assert.deepEqual(degraded, { usedRpc: true, planUnsupported: true });
  assert.equal(calls.at(-1)?.line, '/grill-me');

  await assert.rejects(
    () => togglePlanGrillModes({
      ctx: mockCtx,
      sessionId: 's-no-plan',
      target: 'plan',
      planView: { active: false, pending: false },
      grillView: { active: false, pending: false },
      executeCommand: execNoPlan,
    }),
    err => err?.code === 'plan-unsupported',
  );

  // Host dormant session wakeup via typert.lookups.get('agent').resolve(sessionId)
  const dormantAgent = {
    session: { header: { id: 's-dormant' } },
    ctx: {
      commands: {
        async execute(_a, cmd) {
          if (cmd === '/reject') return { commandId: 'x', result: { kind: 'error', text: 'Denied' } };
          return { commandId: 'x', result: { kind: 'success', text: 'Applied' } };
        },
      },
    },
  };
  const hostCtx = {
    agents: { get: () => undefined },
    typert: {
      lookups: {
        get: key => (key === 'agent' ? { resolve: async id => (id === 's-dormant' ? dormantAgent : undefined) } : undefined),
      },
    },
  };
  const woken = await resolveSessionAgent(hostCtx, 's-dormant');
  assert.equal(woken, dormantAgent);
  const cmdOut = await executeSessionCommand(hostCtx, woken, '/grill-me');
  assert.equal(cmdOut.result.kind, 'success');
  await assert.rejects(() => executeSessionCommand(hostCtx, woken, '/reject'), /Denied/);
});
