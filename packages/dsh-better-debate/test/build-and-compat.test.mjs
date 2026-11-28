import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(pkgRoot, 'package.json'));

test('DSH Desktop 0.2.2-rc.5 plugin graph contract, client ModuleLoader mount, and host commands/hooks work end-to-end', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));

  assert.equal(pkg.name, '@local/dsh-better-debate');
  assert.match(pkg.engines.dsh, />=0\.2\.2-rc\.5/);

  // Desktop compatibility gate: zero @deepseek-ai/* or react in runtime `dependencies`!
  const prodDeps = Object.keys(pkg.dependencies || {});
  assert.equal(prodDeps.some(d => d.startsWith('@deepseek-ai/') || d === 'react' || d === 'react-dom'), false);
  assert.ok(pkg.peerDependencies['@deepseek-ai/schemastery']);

  const hostBundlePath = path.join(pkgRoot, 'lib', 'index.js');
  const clientBundlePath = path.join(pkgRoot, 'lib', 'client.js');

  const [hostInfo, clientInfo] = await Promise.all([
    stat(hostBundlePath),
    stat(clientBundlePath),
  ]);
  assert.ok(hostInfo.size > 1000);
  assert.ok(clientInfo.size > 1000);

  // 1. Smoke-test compiled browser bundle inside window.__ModuleLoader__
  const clientCode = await readFile(clientBundlePath, 'utf8');
  let loadedClientModule = null;
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:4321/' },
      __ModuleLoader__: {
        load(spec) {
          assert.equal(spec.id, '@local/dsh-better-debate');
          loadedClientModule = spec.factory((modName) => requireFromRoot(modName));
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
  };
  vm.runInNewContext(clientCode, sandbox);
  assert.ok(loadedClientModule);
  assert.equal(typeof loadedClientModule.apply, 'function');

  let registeredSlot = null;
  let registeredSidebarTab = null;
  let registeredDicts = null;
  loadedClientModule.apply({
    effect(fn) { fn(); },
    locale: {
      register(_ns, dicts) {
        registeredDicts = dicts;
        return () => {};
      },
      bind: () => (k => k),
    },
    slots: {
      inject(_name, cb) { cb(); },
      register(meta, comp) { registeredSlot = { meta, comp }; },
    },
    inject(deps, cb) {
      if (deps.includes('betterSidebar')) {
        cb({
          effect(fn) { fn(); },
          betterSidebar: {
            registerTab(tabDef) { registeredSidebarTab = tabDef; },
          },
        });
      }
    },
  });

  assert.equal(registeredSlot?.meta?.name, 'conversation.input.right');
  assert.equal(registeredSidebarTab?.id, 'agents-debate:workbench');

  // Verify standalone capsule renders normally and yields cleanly when Suite Composer Hub is active
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(loadedClientModule.SuperviseCapsuleControl, {
      sessionId: 'sess-e2e',
      useProjection: () => ({ active: true }),
    }),
  );
  assert.match(standaloneHtml, /dad-capsule-btn/);

  sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__ = true;
  try {
    const yieldedHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.SuperviseCapsuleControl, {
        sessionId: 'sess-e2e',
        useProjection: () => ({ active: true }),
      }),
    );
    assert.equal(yieldedHtml, '');
  } finally {
    delete sandbox.window.__DSH_EXPERIENCE_COMPOSER_HUB__;
  }

  // 2. Smoke-test compiled host bundle apply(), slash commands, handoff, and system-prompt assembly
  const hostMod = await import('../index.js');
  assert.equal(typeof hostMod.apply, 'function');
  assert.ok(hostMod.Config);
  const defaultCfg = hostMod.Config({});
  assert.equal(defaultCfg.showSuperviseCapsule.get(), true);

  const tmpCwd = await mkdtemp(path.join(os.tmpdir(), 'dad-e2e-ws-'));
  try {
    const registeredCommands = new Map();
    const registeredRoutes = new Map();
    let promptHook = null;

    const steered = [];
    const mockAgent = {
      session: { header: { id: 'sess-e2e', cwd: tmpCwd } },
      steer(m) { steered.push(m); },
    };

    const mockHostCtx = {
      sessions: {
        get: () => ({ header: { id: 'sess-e2e', cwd: tmpCwd }, snapshotEvents: () => [] }),
      },
      agents: {
        get: () => mockAgent,
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      on() { return () => {}; },
      effect() {},
      inject(deps, cb) {
        if (deps.includes('sessionProjections')) {
          cb({ sessionProjections: { register() {} } });
        } else if (deps.includes('systemPrompt')) {
          cb({
            on(_ev, fn) { promptHook = fn; return () => {}; },
            effect() {},
          });
        } else if (deps.includes('commands')) {
          cb({
            commands: {
              register(def) { registeredCommands.set(def.name, def); return () => {}; },
            },
            effect() {},
          });
        } else if (deps.includes('webServer')) {
          cb({
            webServer: {
              register(route) { registeredRoutes.set(route.path, route); return () => {}; },
            },
            sessions: this.sessions,
            effect() {},
          });
        }
      },
    };

    hostMod.apply(mockHostCtx, {});
    assert.ok(registeredCommands.has('debate'));
    assert.ok(registeredCommands.has('supervise'));
    assert.ok(registeredRoutes.has('/agents-debate/api/rpc'));
    assert.ok(registeredRoutes.has('/agents-debate/api/stream'));
    assert.equal(typeof promptHook, 'function');

    // Run `/supervise` command and verify system-prompt assembly injects `<active_execution_supervision>`
    const supRes = await registeredCommands.get('supervise').handler({
      agent: mockAgent,
      rawInput: '重构路由模块并锁定 tests/',
    });
    assert.equal(supRes.kind, 'success');

    const assembly = { sections: [] };
    await promptHook(assembly, { agent: mockAgent }, async () => {});
    assert.equal(assembly.sections.length, 1);
    assert.match(assembly.sections[0].text, /<active_execution_supervision>/);
    assert.match(assembly.sections[0].text, /重构路由模块/);

    // Verify minimalist sidebar panel renders identity-free group chat UI with zero flashy hex colors
    const panelHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
      }),
    );
    assert.match(panelHtml, />群聊</);
    assert.match(panelHtml, /自由分工/);
    assert.match(panelHtml, /定时巡检/);
    assert.match(panelHtml, /群管理/);
    assert.match(panelHtml, /自由交锋步数上限/);
    assert.doesNotMatch(panelHtml, /科研群聊与督导/);
    assert.equal(registeredDicts?.zh?.handoffBtn, '发送结论给主对话');
    assert.equal(registeredDicts?.zh?.collapseChatBtn, '收起聊天 ▴');
    assert.equal(registeredDicts?.zh?.continueChatBtn, '继续讨论');
    assert.doesNotMatch(clientCode, /#6366f1|#10b981|#f59e0b|#ef4444/i);

    // Run `/debate handoff` and verify main session agent receives structured handoff execution prompt
    const handoffRes = await registeredCommands.get('debate').handler({
      agent: mockAgent,
      rawInput: 'handoff',
    });
    assert.equal(handoffRes.kind, 'success');
    assert.equal(steered.length, 1);
    assert.match(steered[0].content[0].text, /<debate_execution_handoff/);
  } finally {
    await rm(tmpCwd, { recursive: true, force: true });
  }
});
