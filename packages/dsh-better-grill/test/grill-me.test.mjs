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
  createGrillProjectionDefinition,
  effectiveProjectionActive,
  grillProjectionDefinition,
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
} from '../src/host.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function foldEvents(events, projDef = grillProjectionDefinition) {
  let state = projDef.init();
  for (const event of events) {
    state = projDef.apply(state, event);
    state = projDef.stateSchema.parse(state);
  }
  const view = projDef.wire.viewSchema.parse(projDef.wire.view(state));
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

  // When Plan Mode exits (plan/mode { active: false } on Approve) with default autoExitWithPlan=true, Grill-Me auto-exits!
  const autoExitedByPlan = foldEvents([
    { type: 'plan/mode', data: { active: true } },
    { type: 'command/run', data: { commandId: 'c3', name: 'grill-me', args: 'build feature X' } },
    { type: 'command/done', data: { commandId: 'c3', kind: 'success' } },
    { type: 'plan/mode', data: { active: false } },
  ]);
  assert.deepEqual(autoExitedByPlan.view, { active: false, pending: false });
});

test('autoExitWithPlan: false keeps Grill-Me active when Plan Mode exits and updates dynamically', async () => {
  let dynamicAutoExit = false;
  const customProj = createGrillProjectionDefinition(() => dynamicAutoExit);

  const keptActiveAfterPlanExit = foldEvents([
    { type: 'plan/mode', data: { active: true } },
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
    { type: 'plan/mode', data: { active: false } },
  ], customProj);
  assert.deepEqual(keptActiveAfterPlanExit.view, { active: true, pending: false });

  // Verify applyHost wires rawConfig.autoExitWithPlan into the registered session projection
  let registeredProj = null;
  let registeredCmd = null;
  const routes = new Map();
  let planActive = false;
  let grillState = null;

  const mockSession = { header: { id: 's-keep' }, seq: 0 };
  const mockAgent = {
    session: mockSession,
    steer() {},
    ctx: { get: key => (key === 'commands' ? mockCommands : undefined) },
  };
  const mockCommands = {
    register(def) {
      registeredCmd = def;
      return () => {};
    },
    async execute(_agent, line) {
      if (line === '/plan') {
        planActive = true;
        grillState = registeredProj.apply(grillState, { type: 'plan/mode', data: { active: true } });
      }
      if (line === '/plan off') {
        planActive = false;
        grillState = registeredProj.apply(grillState, { type: 'plan/mode', data: { active: false } });
      }
      if (line.startsWith('/grill-me')) {
        const args = line.slice('/grill-me'.length).trim();
        grillState = registeredProj.apply(grillState, {
          type: 'command/run',
          data: { commandId: 'cmd-keep', name: 'grill-me', args },
        });
        const res = await registeredCmd.handler({ agent: mockAgent, rawInput: args, attachments: [] });
        grillState = registeredProj.apply(grillState, {
          type: 'command/done',
          data: { commandId: 'cmd-keep', kind: res.kind },
        });
        return res;
      }
      return { kind: 'success', text: 'ok' };
    },
  };
  const mockCtx = {
    sessions: { get: id => (id === 's-keep' ? mockSession : undefined) },
    agents: { get: id => (id === 's-keep' ? mockAgent : undefined) },
    sessionProjections: {
      register(def) {
        registeredProj = def;
        grillState = def.init();
      },
      stateOf(_s, key) {
        return key === GRILL_PROJECTION_KEY ? grillState : undefined;
      },
      snapshot() {
        return {
          asOfSeq: 1,
          values: {
            plan: { active: planActive, pending: false },
            [GRILL_PROJECTION_KEY]: registeredProj.wire.view(grillState),
          },
        };
      },
    },
    commands: mockCommands,
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    on: () => () => {},
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  let volatileAutoExit = false;
  applyHost(mockCtx, { autoExitWithPlan: { get: () => volatileAutoExit } });
  assert.ok(registeredProj);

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

  // Enable both Plan and Grill
  const bothOn = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'both', active: true });
  assert.equal(bothOn.json.plan.active, true);
  assert.equal(bothOn.json.grill.active, true);

  // Turn off ONLY Plan while autoExitWithPlan === false -> Grill MUST remain active!
  const planOffOnly = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'plan', active: false });
  assert.equal(planOffOnly.json.plan.active, false);
  assert.equal(planOffOnly.json.grill.active, true);

  const stateCheck = await invokeRoute('/grill-me/api/state', { sessionId: 's-keep' });
  assert.equal(stateCheck.json.config.autoExitWithPlan, false);
  assert.equal(stateCheck.json.grill.active, true);

  // Explicit target="both" active=false still turns off Grill cleanly even when autoExitWithPlan === false!
  await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'plan', active: true });
  const bothOff = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'both', active: false });
  assert.equal(bothOff.json.plan.active, false);
  assert.equal(bothOff.json.grill.active, false);

  // Dynamic volatile switch back to true restores linked Plan exit
  volatileAutoExit = true;
  await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'both', active: true });
  const linkedExit = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'plan', active: false });
  assert.equal(linkedExit.json.plan.active, false);
  assert.equal(linkedExit.json.grill.active, false);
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
  let registeredProj;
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
      if (line === '/plan') {
        if (mockSession.noPlanPreset) return undefined;
        planActive = true;
      }
      if (line === '/plan off') {
        planActive = false;
        grillState = registeredProj.apply(grillState, { type: 'plan/mode', data: { active: false } });
      }
      if (line.startsWith('/grill-me')) {
        const args = line.slice('/grill-me'.length).trim();
        grillState = registeredProj.apply(grillState, {
          type: 'command/run',
          data: { commandId: 'cmd-x', name: 'grill-me', args },
        });
        const res = await registeredCmd.handler({ agent: mockAgent, rawInput: args, attachments: [] });
        grillState = registeredProj.apply(grillState, {
          type: 'command/done',
          data: { commandId: 'cmd-x', kind: res.kind },
        });
        return res;
      }
      return { kind: 'success', text: 'ok' };
    },
  };

  const mockProjections = {
    register(def) {
      registeredProj = def;
      grillState = def.init();
    },
    stateOf(_s, key) {
      if (key === GRILL_PROJECTION_KEY) return grillState;
      return undefined;
    },
    snapshot() {
      return {
        asOfSeq: 1,
        values: {
          plan: { active: planActive, pending: false },
          [GRILL_PROJECTION_KEY]: registeredProj.wire.view(grillState),
        },
      };
    },
  };

  const mockCtx = {
    sessions: { get: id => (id === 's-1' ? mockSession : undefined) },
    agents: { get: id => (id === 's-1' ? mockAgent : undefined) },
    sessionProjections: mockProjections,
    commands: mockCommands,
    connection: { admit: () => ({ peer: {} }) },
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

  // Invalid request arguments cannot reach the command runtime.
  const commandCount = executedCommands.length;
  const invalidTarget = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'unknown' });
  assert.deepEqual(invalidTarget, { status: 400, json: { ok: false, error: 'invalid-target' } });
  const missingSession = await invokeRoute('/grill-me/api/toggle', { target: 'grill' });
  assert.deepEqual(missingSession, { status: 400, json: { ok: false, error: 'missing-session-id' } });
  assert.equal(executedCommands.length, commandCount);

  // Preset lacking /plan degrades gracefully on target="both" and returns 422 on target="plan"
  mockSession.noPlanPreset = true;
  const planOnlyMissing = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'plan', active: true });
  assert.equal(planOnlyMissing.status, 422);
  assert.equal(planOnlyMissing.json.code, 'plan-unsupported');

  const bothDegraded = await invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both', active: true });
  assert.equal(bothDegraded.status, 200);
  assert.equal(bothDegraded.json.planUnsupported, true);
  assert.equal(bothDegraded.json.plan.active, false);
  assert.equal(bothDegraded.json.grill.active, true);
});

test('built client bundle loads via __ModuleLoader__, uses .dsh-sdot & ARIA semantics, and yields without CSS injection when hubActive', async () => {
  const [clientCode, cssText] = await Promise.all([
    readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8'),
    readFile(path.join(pkgRoot, 'src', 'grill-me.css'), 'utf8'),
  ]);
  assert.doesNotMatch(cssText, /#7c3aed|#2563eb|#1f2328|#111827/, 'grill-me.css must not use flashy tinted or mismatched hardcoded hexes');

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
  assert.match(html, /dsh-sdot/);
  assert.match(html, /data-tone="active"/);
  assert.match(html, /aria-haspopup="menu"/);
  assert.doesNotMatch(html, /dgm-btn-plan/);

  // Single-mode active with pending pulse auto-exposes the active sub-mode badge beside P&G
  const singlePlanHtml = renderToStaticMarkup(
    React.createElement(exportsObj.GrillCapsuleControl, {
      sessionId: 'session-demo',
      useProjection: key => (key === 'plan' ? { active: false, pending: true } : { active: false, pending: false }),
    }),
  );
  assert.match(singlePlanHtml, /dgm-btn-plan/);
  assert.match(singlePlanHtml, /data-pending="true"/);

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

  // Yields cleanly on subagent sessions
  const subagentYielded = renderToStaticMarkup(
    React.createElement(exportsObj.GrillCapsuleControl, {
      ctx: { sessions: { subagentAddress: id => (id === 'sub-9' ? { rootId: 'r-1' } : undefined) } },
      sessionId: 'sub-9',
      useProjection: () => ({ active: true, pending: false }),
    }),
  );
  assert.equal(subagentYielded, '');
});
