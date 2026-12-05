import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  WALKTHROUGH_SECTION_NAME,
  apply as applyHost,
  applyWalkthroughGuidance,
  createPlanStore,
  createWorkTrailTracker,
  normalizeSafeSessionId,
} from '../src/host.js';
import { DEFAULT_PLAN_GUIDANCE } from '../src/plan-guidance.js';
import { extractPtcExitPlanMarkdown } from '../src/plan-ptc-extract.js';
import en from '../locale/en.json' with { type: 'json' };

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const t = (key, params = {}) => {
  let text = en.ui[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
};

test('plan guidance requires in-place plan revision reuse and forbids duplicate workspace plan files', () => {
  assert.match(DEFAULT_PLAN_GUIDANCE, /In-Place Plan Revision & Reuse/);
  assert.match(DEFAULT_PLAN_GUIDANCE, /evolve the previous plan in place/i);
  assert.match(DEFAULT_PLAN_GUIDANCE, /duplicate workspace plan files/i);
});

test('PTC run_code exit_plan_mode extracts plan markdown (string / array / identifier) and records revisions', async (ctxTest) => {
  const BS = String.fromCharCode(92);
  const DQ = String.fromCharCode(34);
  const NL = String.fromCharCode(10);
  const direct = 'return await tools.exit_plan_mode({ plan: ' + DQ + '# Auth Upgrade' + BS + 'n' + BS + 'nv2 revised' + DQ + ' })';
  assert.equal(extractPtcExitPlanMarkdown(direct), '# Auth Upgrade' + NL + NL + 'v2 revised');

  const inlineArray = 'return await tools.exit_plan_mode({ plan: [' + DQ + '# Auth Upgrade' + DQ + ', ' + DQ + '' + DQ + ', ' + DQ + 'v3 in place' + DQ + '] })';
  assert.equal(extractPtcExitPlanMarkdown(inlineArray), '# Auth Upgrade' + NL + NL + 'v3 in place');

  const viaIdentifier = 'const plan = ' + DQ + '# Auth Upgrade' + BS + 'n' + BS + 'nv4 id' + DQ + ';' + NL + 'return await tools.exit_plan_mode({ plan });';
  assert.equal(extractPtcExitPlanMarkdown(viaIdentifier), '# Auth Upgrade' + NL + NL + 'v4 id');

  // Integration: two run_code exits in the same cycle produce v1/v2 under one cycle.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-ptc-plan-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));
  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store, isWalkthroughEnabled: () => true });
  const session = { header: { id: 'sess-ptc', cwd: '/workspace/demo' } };
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'ptc-1', name: 'run_code', args: { code: 'return await tools.exit_plan_mode({ plan: ' + DQ + '# P' + BS + 'n' + BS + 'nv1' + DQ + ' })' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'ptc-2', name: 'run_code', args: { code: 'return await tools.exit_plan_mode({ plan: [' + DQ + '# P' + DQ + ', ' + DQ + '' + DQ + ', ' + DQ + 'v2' + DQ + '] })' } },
  });
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } });
  const afterPtc = await store.load('sess-ptc');
  assert.equal(afterPtc.planCycles.length, 1);
  assert.deepEqual(afterPtc.planCycles[0].revisions.map(r => [r.rev, r.callId]), [[1, 'ptc-1'], [2, 'ptc-2']]);
});
test('walkthrough guidance injects only outside Plan Mode and respects enableWalkthrough', () => {
  const normal = { sections: [{ name: 'core', text: 'base' }] };
  assert.equal(applyWalkthroughGuidance(normal, { enabled: false }), false);
  assert.equal(applyWalkthroughGuidance(normal, { enabled: true }), true);
  assert.equal(normal.sections.some(s => s.name === WALKTHROUGH_SECTION_NAME), true);
  // Idempotent on second call.
  assert.equal(applyWalkthroughGuidance(normal, { enabled: true }), false);

  const inPlan = { sections: [{ name: 'plan:policy', text: 'Plan mode active' }] };
  assert.equal(applyWalkthroughGuidance(inPlan, { enabled: true }), false);
});

test('plan-store rejects path traversal, persists per session, and prunes deleted/archived sessions safely', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-plan-store-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(normalizeSafeSessionId('../escape'), null);
  assert.equal(normalizeSafeSessionId('a/b'), null);
  assert.equal(normalizeSafeSessionId('..'), null);
  assert.equal(normalizeSafeSessionId('sess_01-abc.2'), 'sess_01-abc.2');

  const store = createPlanStore({ storeDir: dir });
  const r1 = await store.load('sess-alive');
  r1.walkthroughs.push({ id: 't1', turn: 1, title: 'Alive', files: [], commands: [], summaryMarkdown: '# Alive' });
  await store.save('sess-alive', r1);

  const r2 = await store.load('sess-deleted');
  r2.walkthroughs.push({ id: 't1', turn: 1, title: 'Deleted', files: [], commands: [], summaryMarkdown: '# Deleted' });
  await store.save('sess-deleted', r2);

  const r3 = await store.load('sess-archived');
  r3.walkthroughs.push({ id: 't1', turn: 1, title: 'Archived', files: [], commands: [], summaryMarkdown: '# Archived' });
  await store.save('sess-archived', r3);

  // When sessionPersistence is unavailable, prune deletes nothing (conservative guard).
  const noSvcRemoved = await store.pruneArchivedOrDeleted({});
  assert.deepEqual(noSvcRemoved, []);
  assert.equal((await readdir(dir)).length, 3);

  // When runtime confirms deletion or archival, only those session files are removed.
  const mockCtx = {
    sessions: { get: id => (id === 'sess-alive' ? { header: { id } } : undefined) },
    sessionPersistence: {
      async stat(id) {
        if (id === 'sess-deleted') return null;
        if (id === 'sess-archived') return { header: { id, archived: true } };
        return { header: { id, archived: false } };
      },
    },
  };
  const removed = await store.pruneArchivedOrDeleted(mockCtx);
  assert.deepEqual(removed.sort(), ['sess-archived', 'sess-deleted']);
  assert.deepEqual(await readdir(dir), ['sess-alive.json']);
});

test('work-trail tracks in-place plan revisions (v1/v2), records substantive turns, ignores pure Q&A, and deletes on session archive/delete', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-work-trail-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store, isWalkthroughEnabled: () => true });
  const session = { header: { id: 'sess-main', cwd: '/workspace/demo' } };

  // Pure Q&A turn without file edits, commands, or approved plan -> NOT recorded.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
  await tracker.observeSessionEvent(session, {
    type: 'message/append',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Just an explanation.' }] } },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } });
  assert.equal((await store.load('sess-main')).walkthroughs.length, 0);

  // Plan cycle with v1 then revised v2 in the SAME cycle.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'call-plan-1', name: 'exit_plan_mode', args: { plan: '# Auth Upgrade\n\nv1 draft' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'call-plan-2', name: 'exit_plan_mode', args: { plan: '# Auth Upgrade\n\nv2 revised in place' } },
  });
  await tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } });

  const afterPlan = await store.load('sess-main');
  assert.equal(afterPlan.planCycles.length, 1);
  assert.equal(afterPlan.planCycles[0].status, 'closed');
  assert.deepEqual(
    afterPlan.planCycles[0].revisions.map(r => [r.rev, r.callId]),
    [[1, 'call-plan-1'], [2, 'call-plan-2']],
  );

  // Substantive implementation turn -> recorded with linked plan, file changes, command result, and summary.
  await tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 3 } });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-edit', name: 'edit_file', args: { path: 'src/auth.js' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-write', name: 'write_file', args: { path: 'test/auth.test.mjs' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/call',
    data: { callId: 'c-cmd', name: 'run_command', args: { CommandLine: 'npm test' } },
  });
  await tracker.observeSessionEvent(session, {
    type: 'tool/result',
    data: { callId: 'c-cmd', ok: true, exitCode: 0 },
  });
  await tracker.observeSessionEvent(session, {
    type: 'message/append',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '# Auth Upgrade Complete\n\nAll tests pass.' }] } },
  });
  await tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'normal' } } });

  const afterImpl = await store.load('sess-main');
  assert.equal(afterImpl.walkthroughs.length, 1);
  const wt = afterImpl.walkthroughs[0];
  assert.equal(wt.turn, 3);
  assert.equal(wt.title, 'Auth Upgrade Complete');
  assert.deepEqual(wt.planRef, { cycleId: 'cycle-1', rev: 2, title: 'Auth Upgrade' });
  assert.deepEqual(wt.files, [
    { action: 'MODIFY', path: 'src/auth.js' },
    { action: 'NEW', path: 'test/auth.test.mjs' },
  ]);
  assert.deepEqual(wt.commands, [{ command: 'npm test', ok: true }]);

  // Subagent events are ignored.
  await tracker.observeSessionEvent(
    { header: { id: 'sub-1', origin: 'subagent', parentSessionId: 'sess-main' } },
    { type: 'tool/call', data: { name: 'write_file', args: { path: 'x.js' } } },
  );
  assert.deepEqual(await readdir(dir), ['sess-main.json']);

  // Session archive/delete immediately deletes persisted store file.
  await tracker.observeSessionEvent(session, { type: 'session/archive', data: {} });
  assert.deepEqual(await readdir(dir), []);
});

test('host exposes /walkthrough command, /better-plan/api/state route, and deletes store on global session/delete', async (ctxTest) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-host-trail-'));
  ctxTest.after(() => rm(dir, { recursive: true, force: true }));

  const commands = new Map();
  const routes = new Map();
  const listeners = new Map();
  const steered = [];

  const mockSession = { header: { id: 's-host', cwd: '/workspace/app' } };
  const mockAgent = { session: mockSession, steer: msg => steered.push(msg) };
  const mockCtx = {
    commands: {
      register(def) {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    },
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, { __storeDirForTests: dir });
  assert.ok(commands.has('walkthrough'));
  assert.ok(routes.has('/better-plan/api/state'));

  // Emit a substantive turn via session/event.
  for (const fn of listeners.get('session/event') ?? []) {
    await fn(mockSession, { type: 'turn/start', data: { turn: 1 } });
    await fn(mockSession, { type: 'tool/call', data: { callId: 'c1', name: 'edit_file', args: { path: 'README.md' } } });
    await fn(mockSession, { type: 'turn/end', data: { turn: 1 } });
  }
  await new Promise(resolve => setTimeout(resolve, 30));

  // Query /better-plan/api/state.
  const invoke = async (routePath, body) => {
    let status = 200;
    let out = '';
    await routes.get(routePath)(
      { method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield JSON.stringify(body); } },
      { writeHead(c) { status = c; }, end(s) { out = s ?? ''; } },
    );
    return { status, json: JSON.parse(out) };
  };

  const stateRes = await invoke('/better-plan/api/state', { sessionId: 's-host' });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.ok, true);
  assert.equal(stateRes.json.walkthroughs.length, 1);

  // /walkthrough bare returns summary; /walkthrough refresh steers the agent.
  const digest = await commands.get('walkthrough').handler({ agent: mockAgent, rawInput: '' });
  assert.equal(digest.kind, 'success');
  assert.match(digest.text, /Turn #1/);

  const refreshed = await commands.get('walkthrough').handler({ agent: mockAgent, rawInput: 'refresh' });
  assert.equal(refreshed.kind, 'success');
  assert.equal(steered.length, 1);
  assert.match(steered[0].content[0].text, /README\.md/);

  // Global session/delete removes persisted session file.
  for (const fn of listeners.get('session/delete') ?? []) {
    await fn({ sessionId: 's-host' });
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(await readdir(dir), []);
});

test('built client registers multiple:false plan tab and Walkthrough sidebar tab via Better Sidebar registerTab', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { captured = spec; } } },
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  const exportsObj = captured.factory((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react-dom') return { createPortal: node => node };
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  });

  let registeredWtTab = null;
  let registeredPlanTab = null;
  const mockScope = {
    betterSidebar: {
      version: '0.33.0',
      fileIcon: () => null,
      openFile: () => {},
      registerTab(def) {
        registeredWtTab = def;
        return () => {};
      },
    },
    sidebarRightTabs: {
      get: () => ({ id: '@deepseek-ai/dsh-client-ui-plan', kind: 'plan' }),
      subscribe: () => () => {},
      register(def) {
        registeredPlanTab = def;
        return () => {};
      },
    },
    uiSession: { sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} } },
    slots: {
      inject: (_name, factory) => factory(),
      register: () => () => {},
    },
    locale: {
      register: () => () => {},
      bind: () => t,
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockScope); },
  };

  exportsObj.apply(mockScope);
  assert.equal(registeredPlanTab?.multiple, false);
  assert.equal(registeredWtTab?.id, 'better-plan:walkthrough');
  assert.equal(registeredWtTab?.single, true);
  assert.equal(registeredWtTab?.order, 60);
  assert.equal(typeof registeredWtTab?.component, 'function', 'Better Sidebar registerTab requires a `component` function (never `render`)');
  assert.equal(registeredWtTab?.render, undefined, 'Stale `render` property must not be passed to Better Sidebar registerTab');
  assert.equal(typeof registeredWtTab?.icon, 'function');

  const iconHtml = renderToStaticMarkup(registeredWtTab.icon(14));
  assert.match(iconHtml, /<svg[^>]*width="14"[^>]*height="14"/);

  // Render exactly the way dsh-better-sidebar mounts custom tabs: React.createElement(tabDef.component, { scope })
  const wtHtml = renderToStaticMarkup(
    React.createElement(registeredWtTab.component, { scope: { sessionId: '' } }),
  );
  assert.match(wtHtml, /No work trajectory yet/);
});
