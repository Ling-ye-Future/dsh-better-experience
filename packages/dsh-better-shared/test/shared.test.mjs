import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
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
  isPathInsideRoot,
  isSensitiveBasename,
  parseToolCallArgs,
  readJsonBody,
  readVolatile,
  resolveRealWorkspacePath,
  resolveSessionAgent,
} from '../src/host.js';
import { createSseHub } from '../src/sse.js';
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

test('createSseHub runs cleanup on write failure, initial-frame throw, maxClients eviction, and closeAll', () => {
  const hub = createSseHub({ heartbeatMs: 60_000, maxClients: 2 });

  const makePair = ({ failOnWrite = false, failAfter = Infinity } = {}) => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    let writes = 0;
    const frames = [];
    let ended = false;
    res.writeHead = () => {};
    res.flushHeaders = () => {};
    res.write = (chunk) => {
      writes += 1;
      if (failOnWrite || writes > failAfter) throw new Error('broken pipe');
      frames.push(chunk);
      return true;
    };
    res.end = () => {
      ended = true;
      res.writableEnded = true;
    };
    return { req, res, frames, isEnded: () => ended };
  };

  let closedA = 0;
  const a = makePair({ failAfter: 1 });
  hub.attach(a.req, a.res, {
    sessionId: 's1',
    initialFrames: ['data: {"init":true}\n\n'],
    onClose: () => { closedA += 1; },
  });
  assert.equal(hub.size(), 1);
  assert.equal(a.frames.length, 1);

  // Trigger write error during publish -> must invoke onClose and detach listeners
  hub.publish('s1', { kind: 'ping' });
  assert.equal(closedA, 1);
  assert.equal(hub.size(), 0);
  assert.equal(a.req.listenerCount('close'), 0);
  assert.equal(a.res.listenerCount('close'), 0);

  // Initial-frame synchronous throw must clean up immediately
  let closedBad = 0;
  const bad = makePair({ failOnWrite: true });
  hub.attach(bad.req, bad.res, {
    sessionId: 's1',
    initialFrames: ['data: {"init":true}\n\n'],
    onClose: () => { closedBad += 1; },
  });
  assert.equal(closedBad, 1);
  assert.equal(hub.size(), 0);

  // maxClients=2 evicts oldest when 3rd attaches
  let evicted = 0;
  const c1 = makePair();
  const c2 = makePair();
  const c3 = makePair();
  hub.attach(c1.req, c1.res, { sessionId: 's1', onClose: () => { evicted += 1; } });
  hub.attach(c2.req, c2.res, { sessionId: 's2' });
  hub.attach(c3.req, c3.res, { sessionId: 's3' });
  assert.equal(evicted, 1);
  assert.equal(hub.size(), 2);

  hub.closeAll();
  assert.equal(hub.size(), 0);
  assert.equal(c2.isEnded(), true);
  assert.equal(c3.isEnded(), true);
});

test('resolveRealWorkspacePath blocks symlink-to-sensitive-file and symlinked parent dirs on missing leaf', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'dsh-shared-path-'));
  const repo = path.join(parent, 'repo');
  const outside = path.join(parent, 'outside');
  await mkdir(repo, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(repo, '.env'), 'SECRET=1', 'utf8');
  await writeFile(path.join(repo, 'notes.md'), 'hello', 'utf8');

  try {
    assert.equal(isSensitiveBasename('.env.local'), true);
    assert.equal(isSensitiveBasename('id_ed25519'), true);
    assert.equal(isSensitiveBasename('README.md'), false);
    assert.equal(isPathInsideRoot(repo, path.join(repo, 'notes.md')), true);
    assert.equal(isPathInsideRoot(repo, path.join(outside, 'x.md')), false);

    const ok = await resolveRealWorkspacePath(repo, 'notes.md');
    assert.equal(ok.ok, true);
    assert.equal(ok.relPosix, 'notes.md');

    // Symlink inside repo pointing to .env -> must be blocked after realpath
    let symlinkCreated = false;
    try {
      await symlink(path.join(repo, '.env'), path.join(repo, 'innocent.txt'), 'file');
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may forbid file symlinks; try directory junction below.
    }
    if (symlinkCreated) {
      const viaSymlink = await resolveRealWorkspacePath(repo, 'innocent.txt');
      assert.equal(viaSymlink.ok, false);
      assert.equal(viaSymlink.error, 'sensitive-file-blocked');
    }

    // Directory symlink/junction pointing outside repo -> allowMissingLeaf must block new file write
    const rulesLink = path.join(repo, 'linked-rules');
    let dirLinkCreated = false;
    try {
      await symlink(outside, rulesLink, process.platform === 'win32' ? 'junction' : 'dir');
      dirLinkCreated = true;
    } catch {
      // Ignore if environment forbids symlinks/junctions.
    }
    if (dirLinkCreated) {
      const writeAttempt = await resolveRealWorkspacePath(repo, 'linked-rules/new-rule.md', {
        rejectSensitive: false,
        allowMissingLeaf: true,
      });
      assert.equal(writeAttempt.ok, false);
      assert.equal(writeAttempt.error, 'symlink-escape-blocked');
    }

    // readJsonBody 413 payload cap
    const bigReq = Readable.from([Buffer.alloc(200, 'a')]);
    await assert.rejects(
      () => readJsonBody(bigReq, 64),
      err => err?.status === 413 && err?.code === 'PAYLOAD_TOO_LARGE',
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
