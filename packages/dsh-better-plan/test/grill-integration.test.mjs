import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GRILL_PROJECTION_KEY,
  GRILL_SECTION_NAME,
  apply as applyHost,
  applyGrillAssembly,
  createGrillProjectionDefinition,
  effectiveProjectionActive,
  grillProjectionDefinition,
} from '../src/host.js';
import { PLAN_GUIDANCE_SECTION } from '../src/plan-guidance.js';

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

  const enabled = foldEvents([
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
  ]);
  assert.deepEqual(enabled.view, { active: true, pending: false });
  assert.equal(effectiveProjectionActive(enabled.view), true);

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

  const autoExitedByPlan = foldEvents([
    { type: 'plan/mode', data: { active: true } },
    { type: 'command/run', data: { commandId: 'c3', name: 'grill-me', args: 'build feature X' } },
    { type: 'command/done', data: { commandId: 'c3', kind: 'success' } },
    { type: 'plan/mode', data: { active: false } },
  ]);
  assert.deepEqual(autoExitedByPlan.view, { active: false, pending: false });
});

test('applyGrillAssembly injects Antigravity-aligned interview rules with visual preview pairing and respects enableGrill', () => {
  const assembly = {
    sections: [
      { name: 'deployment:persona-prefix', text: 'You are an agent.' },
      { name: 'plan:policy', text: 'You are in plan mode.' },
      { name: 'tools', text: 'Tools list' },
    ],
  };

  assert.equal(applyGrillAssembly(assembly, { grillActive: false }), false);
  assert.equal(applyGrillAssembly(assembly, { grillActive: true, enableGrill: false }), false);
  assert.equal(assembly.sections.length, 3);

  assert.equal(
    applyGrillAssembly(assembly, { grillActive: true, customGuidance: 'Prefer concise Chinese labels.' }),
    true,
  );
  assert.equal(assembly.sections.length, 4);
  assert.equal(assembly.sections[2].name, GRILL_SECTION_NAME);
  assert.match(assembly.sections[2].text, /questions\.length === 1/);
  assert.match(assembly.sections[2].text, /takes precedence over any preset clarification/i);
  assert.match(assembly.sections[2].text, /\(Recommended\)/);
  assert.match(assembly.sections[2].text, /ui-preview/);
  assert.match(assembly.sections[2].text, /flow-diagram/);
  assert.match(assembly.sections[2].text, /skips a question/i);
  assert.match(assembly.sections[2].text, /skipping is NOT consent/i);
  assert.match(assembly.sections[2].text, /without a task description/i);
  assert.match(assembly.sections[2].text, /Plan Mode is simultaneously active/);
  assert.match(assembly.sections[2].text, /Prefer concise Chinese labels\./);

  // Idempotent on second call in same assembly pass.
  assert.equal(applyGrillAssembly(assembly, { grillActive: true }), false);
  assert.equal(assembly.sections.length, 4);
});

function createMockHostHarness({ sessionId = 's-1', rawConfig = {} } = {}) {
  const registeredCommands = new Map();
  let registeredProj;
  let assembleHook;
  const routes = new Map();
  const steered = [];
  const executedCommands = [];
  let planActive = false;
  let grillState = grillProjectionDefinition.init();

  const mockSession = { header: { id: sessionId }, seq: 0, noPlanPreset: false };
  const mockAgent = {
    session: mockSession,
    steer(msg) { steered.push(msg); },
    ctx: { get: key => (key === 'commands' ? mockCommands : undefined) },
  };

  const mockCommands = {
    register(def) {
      registeredCommands.set(def.name, def);
      return () => registeredCommands.delete(def.name);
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
        const res = await registeredCommands.get('grill-me').handler({ agent: mockAgent, rawInput: args, attachments: [] });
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
  };

  const mockCtx = {
    sessions: { get: id => (id === sessionId ? mockSession : undefined) },
    agents: { get: id => (id === sessionId ? mockAgent : undefined) },
    sessionProjections: mockProjections,
    commands: mockCommands,
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    get: key => (key === 'commands' ? mockCommands : key === 'sessionProjections' ? mockProjections : undefined),
    on(event, fn) {
      if (event === 'system-prompt/assemble') assembleHook = fn;
      return () => {};
    },
    effect(fn) { fn(); },
    inject(_deps, fn) { fn(mockCtx); },
  };

  applyHost(mockCtx, rawConfig);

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

  return {
    mockSession,
    mockAgent,
    steered,
    executedCommands,
    getCommand: () => registeredCommands.get('grill-me'),
    getAssembleHook: () => assembleHook,
    invokeRoute,
  };
}

test('merged host registers /grill-me, orders plan -> grill -> structure sections, and handles HTTP toggle', async () => {
  const harness = createMockHostHarness({ sessionId: 's-1' });
  const cmd = harness.getCommand();
  assert.equal(cmd.name, 'grill-me');

  const badOff = await cmd.handler({
    agent: harness.mockAgent,
    rawInput: 'off',
    attachments: [{ type: 'image', data: 'abc' }],
  });
  assert.equal(badOff.kind, 'error');

  const withMsg = await cmd.handler({
    agent: harness.mockAgent,
    rawInput: '  design plugin architecture ',
    attachments: [],
  });
  assert.equal(withMsg.kind, 'success');
  assert.equal(harness.steered.length, 1);
  assert.equal(harness.steered[0].content[0].text, 'design plugin architecture');

  const toggledOn = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both' });
  assert.equal(toggledOn.status, 200);
  assert.equal(toggledOn.json.plan.active, true);
  assert.equal(toggledOn.json.grill.active, true);

  // Deterministic ordering: plan:policy -> grill-me:policy -> better-plan:structure
  const assembly = { sections: [{ name: 'plan:policy', text: 'Plan policy' }, { name: 'tools', text: 'Tools' }] };
  harness.getAssembleHook()(assembly, { agent: harness.mockAgent }, () => {});
  assert.deepEqual(
    assembly.sections.map(s => s.name),
    ['plan:policy', GRILL_SECTION_NAME, PLAN_GUIDANCE_SECTION, 'tools'],
  );

  // Toggle both off -> /plan off clears grill automatically.
  const toggledOff = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both' });
  assert.equal(toggledOff.json.plan.active, false);
  assert.equal(toggledOff.json.grill.active, false);

  // Invalid args do not reach command runtime.
  const commandCount = harness.executedCommands.length;
  const invalidTarget = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'unknown' });
  assert.deepEqual(invalidTarget, { status: 400, json: { ok: false, error: 'invalid-target' } });
  const missingSession = await harness.invokeRoute('/grill-me/api/toggle', { target: 'grill' });
  assert.deepEqual(missingSession, { status: 400, json: { ok: false, error: 'missing-session-id' } });
  assert.equal(harness.executedCommands.length, commandCount);

  // Preset lacking /plan degrades gracefully on target="both" and returns 422 on target="plan".
  harness.mockSession.noPlanPreset = true;
  const planOnlyMissing = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'plan', active: true });
  assert.equal(planOnlyMissing.status, 422);
  assert.equal(planOnlyMissing.json.code, 'plan-unsupported');

  const bothDegraded = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-1', target: 'both', active: true });
  assert.equal(bothDegraded.status, 200);
  assert.equal(bothDegraded.json.planUnsupported, true);
  assert.equal(bothDegraded.json.plan.active, false);
  assert.equal(bothDegraded.json.grill.active, true);
});

test('volatile autoExitWithPlan and enableGrill update dynamically on merged host', async () => {
  let volatileAutoExit = false;
  let volatileEnableGrill = true;
  const harness = createMockHostHarness({
    sessionId: 's-keep',
    rawConfig: {
      autoExitWithPlan: { get: () => volatileAutoExit },
      enableGrill: { get: () => volatileEnableGrill },
    },
  });

  const bothOn = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'both', active: true });
  assert.equal(bothOn.json.plan.active, true);
  assert.equal(bothOn.json.grill.active, true);

  const planOffOnly = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'plan', active: false });
  assert.equal(planOffOnly.json.plan.active, false);
  assert.equal(planOffOnly.json.grill.active, true);

  const stateCheck = await harness.invokeRoute('/grill-me/api/state', { sessionId: 's-keep' });
  assert.equal(stateCheck.json.config.autoExitWithPlan, false);
  assert.equal(stateCheck.json.config.enableGrill, true);

  // Disable Grill dynamically -> command and toggle reject enabling, and prompt stops injecting grill section.
  volatileEnableGrill = false;
  const disabledState = await harness.invokeRoute('/grill-me/api/state', { sessionId: 's-keep' });
  assert.equal(disabledState.json.config.enableGrill, false);
  const blockedCmd = await harness.getCommand().handler({ agent: harness.mockAgent, rawInput: '', attachments: [] });
  assert.equal(blockedCmd.kind, 'error');
  const blockedToggle = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'grill', active: true });
  assert.equal(blockedToggle.status, 409);
  assert.equal(blockedToggle.json.code, 'grill-disabled');

  const assembly = { sections: [{ name: 'plan:policy', text: 'Plan policy' }] };
  harness.getAssembleHook()(assembly, { agent: harness.mockAgent }, () => {});
  assert.equal(assembly.sections.some(s => s.name === GRILL_SECTION_NAME), false);
  assert.equal(assembly.sections.some(s => s.name === PLAN_GUIDANCE_SECTION), true);

  // Re-enable Grill and flip autoExitWithPlan back to true.
  volatileEnableGrill = true;
  volatileAutoExit = true;
  await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'both', active: true });
  const linkedExit = await harness.invokeRoute('/grill-me/api/toggle', { sessionId: 's-keep', target: 'plan', active: false });
  assert.equal(linkedExit.json.plan.active, false);
  assert.equal(linkedExit.json.grill.active, false);

  // Also test createGrillProjectionDefinition directly with custom getter.
  const customProj = createGrillProjectionDefinition(() => false);
  const kept = foldEvents([
    { type: 'plan/mode', data: { active: true } },
    { type: 'command/run', data: { commandId: 'c1', name: 'grill-me', args: '' } },
    { type: 'command/done', data: { commandId: 'c1', kind: 'success' } },
    { type: 'plan/mode', data: { active: false } },
  ], customProj);
  assert.deepEqual(kept.view, { active: true, pending: false });
});

test('built @local/dsh-better-plan client registers P&G capsule on conversation.input.right and yields to SuiteComposerHub and subagents', async () => {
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
  assert.equal(captured.id, '@local/dsh-better-plan');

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

  const registeredSlots = [];
  const mockScope = {
    slots: {
      inject(name, factory) { return factory(); },
      register(meta, Component) {
        registeredSlots.push({ meta, Component });
        return () => {};
      },
    },
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    effect(fn) { fn(); },
    inject(deps, fn) {
      if (deps.includes('slots')) fn(mockScope);
    },
  };

  exportsObj.apply(mockScope);
  const capsuleEntry = registeredSlots.find(s => s.meta.name === 'conversation.input.right');
  assert.ok(capsuleEntry, 'Expected conversation.input.right grill capsule slot registration');
  const Capsule = capsuleEntry.Component;

  const html = renderToStaticMarkup(
    React.createElement(Capsule, {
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

  const singlePlanHtml = renderToStaticMarkup(
    React.createElement(Capsule, {
      sessionId: 'session-demo',
      useProjection: key => (key === 'plan' ? { active: false, pending: true } : { active: false, pending: false }),
    }),
  );
  assert.match(singlePlanHtml, /dgm-btn-plan/);
  assert.match(singlePlanHtml, /data-pending="true"/);

  // Yields cleanly when Suite Composer Hub is active.
  sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__ = true;
  try {
    const yielded = renderToStaticMarkup(
      React.createElement(Capsule, {
        sessionId: 'session-demo',
        useProjection: () => ({ active: true, pending: false }),
      }),
    );
    assert.equal(yielded, '');
  } finally {
    delete sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__;
  }

  // Yields cleanly on subagent sessions.
  const subagentYielded = renderToStaticMarkup(
    React.createElement(Capsule, {
      ctx: { sessions: { subagentAddress: id => (id === 'sub-9' ? { rootId: 'r-1' } : undefined) } },
      sessionId: 'sub-9',
      useProjection: () => ({ active: true, pending: false }),
    }),
  );
  assert.equal(subagentYielded, '');
});
