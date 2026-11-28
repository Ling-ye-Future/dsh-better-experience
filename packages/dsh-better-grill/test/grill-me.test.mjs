import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  apply as applyHost,
  applyGrillAssembly,
  effectiveProjectionActive,
  grillProjectionDefinition,
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
} from '../src/host.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function foldEvents(events) {
  let state = grillProjectionDefinition.init();
  for (const event of events) {
    state = grillProjectionDefinition.apply(state, event);
    state = grillProjectionDefinition.stateSchema.parse(state);
  }
  const view = grillProjectionDefinition.wire.viewSchema.parse(grillProjectionDefinition.wire.view(state));
  return { state, view };
}

test('grill projection folds /grill-me, /grill-me off, in-step queueing, and linked Plan exit', () => {
  const initial = foldEvents([]);
  assert.deepEqual(initial.view, { active: false, pending: false });

  // Idle /grill-me commits immediately on command/done.
  const enabled = foldEvents([
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
  ]);
  assert.deepEqual(enabled.view, { active: true, pending: false });
  assert.equal(effectiveProjectionActive(enabled.view), true);

  // Toggling off during an active step marks pending until next step/start.
  const midStepOff = foldEvents([
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
    { type: 'step/start', data: {} },
    { type: 'command/run', data: { commandId: 'c2', name: 'grill-me', args: 'off' } },
    { type: 'command/done', data: { commandId: 'c2', kind: 'success' } },
  ]);
  assert.deepEqual(midStepOff.view, { active: true, pending: true });
  assert.equal(effectiveProjectionActive(midStepOff.view), false);

  const nextStepApplied = foldEvents([
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
    { type: 'step/start', data: {} },
    { type: 'command/run', data: { commandId: 'c2', name: 'grill-me', args: 'off' } },
    { type: 'command/done', data: { commandId: 'c2', kind: 'success' } },
    { type: 'step/end', data: {} },
    { type: 'step/start', data: {} },
  ]);
  assert.deepEqual(nextStepApplied.view, { active: false, pending: false });

  // When Plan Mode exits (plan/mode { active: false } on Approve), Grill-Me auto-exits!
  const autoExitedByPlan = foldEvents([
    { type: 'plan/mode', data: { active: true } },
    { type: 'command/run', data: { commandId: 'c3', name: 'grill-me', args: 'build feature X' } },
    { type: 'command/done', data: { commandId: 'c3', kind: 'success' } },
    { type: 'plan/mode', data: { active: false } },
  ]);
  assert.deepEqual(autoExitedByPlan.view, { active: false, pending: false });
});

test('applyGrillAssembly injects interview rules right after plan:policy without duplication', () => {
  const assembly = {
    sections: [
      { name: 'deployment:persona-prefix', text: 'You are an agent.' },
      { name: 'plan:policy', text: 'You are in plan mode.' },
      { name: 'tools', text: 'Tools list' },
    ],
  };

  assert.equal(applyGrillAssembly(assembly, { grillActive: false }), false);
  assert.equal(assembly.sections.length, 3);

  assert.equal(
    applyGrillAssembly(assembly, { grillActive: true, customGuidance: 'Prefer concise Chinese labels.' }),
    true,
  );
  assert.equal(assembly.sections.length, 4);
  assert.equal(assembly.sections[2].name, GRILL_SECTION_NAME);
  assert.match(assembly.sections[2].text, /questions\.length === 1/);
  assert.match(assembly.sections[2].text, /\(Recommended\)/);
  assert.match(assembly.sections[2].text, /Plan Mode is simultaneously active/);
  assert.match(assembly.sections[2].text, /Prefer concise Chinese labels\./);

  // Idempotent on second call in same assembly pass.
  assert.equal(applyGrillAssembly(assembly, { grillActive: true }), false);
  assert.equal(assembly.sections.length, 4);
});

test('host plugin registers /grill-me command, steers message, and handles HTTP toggle', async () => {
  let registeredCmd;
  let assembleHook;
  const routes = new Map();
  const steered = [];
  const executedCommands = [];
  let planActive = false;
  let grillState = grillProjectionDefinition.init();

  const mockSession = { header: { id: 's-1' }, seq: 0 };
  const mockAgent = {
    session: mockSession,
    steer(msg) { steered.push(msg); },
    ctx: {
      get(key) {
        if (key === 'commands') return mockCommands;
        return undefined;
      },
    },
  };

  const mockCommands = {
    register(def) {
      registeredCmd = def;
      return () => {};
    },
    async execute(_agent, line) {
      executedCommands.push(line);
      if (line === '/plan') planActive = true;
      if (line === '/plan off') {
        planActive = false;
        grillState = grillProjectionDefinition.apply(grillState, { type: 'plan/mode', data: { active: false } });
      }
      if (line.startsWith('/grill-me')) {
        const args = line.slice('/grill-me'.length).trim();
        grillState = grillProjectionDefinition.apply(grillState, {
          type: 'command/run',
          data: { commandId: 'cmd-x', name: 'grill-me', args },
        });
        const res = await registeredCmd.handler({ agent: mockAgent, rawInput: args, attachments: [] });
        grillState = grillProjectionDefinition.apply(grillState, {
          type: 'command/done',
          data: { commandId: 'cmd-x', kind: res.kind },
        });
        return res;
      }
      return { kind: 'success', text: 'ok' };
    },
  };

  const mockProjections = {
    register() {},
    stateOf(_s, key) {
      if (key === GRILL_PROJECTION_KEY) return grillState;
      return undefined;
    },
    snapshot() {
      return {
        asOfSeq: 1,
        values: {
          plan: { active: planActive, pending: false },
          [GRILL_PROJECTION_KEY]: grillProjectionDefinition.wire.view(grillState),
        },
      };
    },
  };

  const mockCtx = {
    sessions: { get: id => (id === 's-1' ? mockSession : undefined) },
    agents: { get: id => (id === 's-1' ? mockAgent : undefined) },
    sessionProjections: mockProjections,
    commands: mockCommands,
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    get(key) {
      if (key === 'commands') return mockCommands;
      return undefined;
    },
    on(event, fn) {
      if (event === 'system-prompt/assemble') assembleHook = fn;
      return () => {};
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, {});
  assert.equal(registeredCmd.name, 'grill-me');

  // Test /grill-me off with attachments error
  const badOff = await registeredCmd.handler({
    agent: mockAgent,
    rawInput: 'off',
    attachments: [{ type: 'image', data: 'abc' }],
  });
  assert.equal(badOff.kind, 'error');

  // Test /grill-me with initial message steers the agent
  const withMsg = await registeredCmd.handler({
    agent: mockAgent,
    rawInput: '  design plugin architecture ',
    attachments: [],
  });
  assert.equal(withMsg.kind, 'success');
  assert.equal(steered.length, 1);
  assert.equal(steered[0].content[0].text, 'design plugin architecture');

  // Test HTTP /grill-me/api/toggle target="both"
  async function invokeRoute(routePath, body) {
    const handler = routes.get(routePath);
    let status = 200;
    let out = '';
    const req = {
      method: 'POST',
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield JSON.stringify(body);
      },
    };
    const res = {
      writeHead(code) { status = code; },
      end(str) { out = str ?? ''; },
    };
    await handler(req, res);
    return { status, json: JSON.parse(out) };
  }

  const toggledOn = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both' });
  assert.equal(toggledOn.status, 200);
  assert.equal(toggledOn.json.plan.active, true);
  assert.equal(toggledOn.json.grill.active, true);

  // Verify system-prompt/assemble hook injects grill policy while active
  const assembly = { sections: [{ name: 'plan:policy', text: 'Plan policy' }] };
  assembleHook(assembly, { agent: mockAgent }, () => {});
  assert.equal(assembly.sections.some(s => s.name === GRILL_SECTION_NAME), true);

  // Toggle both off -> /plan off automatically clears grill too without needing extra /grill-me off!
  const toggledOff = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both' });
  assert.equal(toggledOff.json.plan.active, false);
  assert.equal(toggledOff.json.grill.active, false);
});

test('built client bundle loads via __ModuleLoader__ and renders capsule buttons', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  let captured;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { captured = spec; },
      },
    },
    console,
  };
  vm.runInNewContext(clientCode, sandbox);
  assert.equal(captured.id, '@local/dsh-better-grill');

  const exportsObj = captured.factory((modName) => {
    if (modName === 'react') return React;
    if (modName === 'react/jsx-runtime') {
      return {
        jsx: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        jsxs: (type, props, key) => React.createElement(type, key !== undefined ? { ...props, key } : props),
        Fragment: React.Fragment,
      };
    }
    throw new Error(`Unexpected module require: ${modName}`);
  });

  assert.equal(typeof exportsObj.apply, 'function');
  assert.equal(typeof exportsObj.GrillCapsuleControl, 'function');

  const html = renderToStaticMarkup(
    React.createElement(exportsObj.GrillCapsuleControl, {
      sessionId: 'session-demo',
      useProjection: key => (key === 'plan' ? { active: true, pending: false } : { active: true, pending: false }),
    }),
  );
  assert.match(html, /data-both-active="true"/);
  assert.match(html, /P&amp;G/);
  assert.doesNotMatch(html, /dgm-btn-plan/);

  // Single-mode active auto-exposes the active sub-mode badge beside P&G
  const singlePlanHtml = renderToStaticMarkup(
    React.createElement(exportsObj.GrillCapsuleControl, {
      sessionId: 'session-demo',
      useProjection: key => (key === 'plan' ? { active: true, pending: false } : { active: false, pending: false }),
    }),
  );
  assert.match(singlePlanHtml, /dgm-btn-plan/);

  // Yields cleanly when Suite Composer Hub is active
  sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__ = true;
  try {
    const yielded = renderToStaticMarkup(
      React.createElement(exportsObj.GrillCapsuleControl, {
        sessionId: 'session-demo',
        useProjection: () => ({ active: true, pending: false }),
      }),
    );
    assert.equal(yielded, '');
  } finally {
    delete sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__;
  }
});
