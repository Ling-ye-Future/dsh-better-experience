import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(pkgRoot, 'package.json'));

test('DSH Desktop 0.2.2-rc.5 plugin graph contract, client ModuleLoader mount, and host commands/hooks work end-to-end', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));

  assert.equal(pkg.name, '@local/dsh-better-automation');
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
  const panelCode = await readFile(path.join(pkgRoot, 'lib', 'client.panel.js'), 'utf8');
  assert.match(panelCode, /\.dad-select\s*\{\s*background:\s*var\(--dsw-alias-bg-layer-1\)/);
  assert.match(panelCode, /body\[data-ds-dark-theme\].*\.dad-select\s*\{\s*color-scheme:\s*dark/);
  assert.match(panelCode, /\.dad-select option,\s*\.dad-select optgroup/);
  let loadedClientModule = null;
  let loadedPanelModule = null;
  const loadChunkSync = (spec) => {
    if (spec === './client.panel.js') {
      if (!loadedPanelModule) {
        vm.runInNewContext(panelCode, sandbox);
      }
      return loadedPanelModule;
    }
    return undefined;
  };
  const clientRequire = Object.assign((modName) => requireFromRoot(modName), {
    async: Object.assign(async (spec) => loadChunkSync(spec), { getSync: loadChunkSync }),
  });
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:4321/' },
      __ModuleLoader__: {
        load(spec) {
          assert.equal(spec.id, '@local/dsh-better-automation');
          if (spec.chunk === 'client.panel.js') {
            loadedPanelModule = spec.factory(clientRequire);
          } else {
            loadedClientModule = spec.factory(clientRequire);
          }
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
  let registeredCheckpoint;
  let checkpointDefinition;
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
      if (deps.includes('uiConversation')) {
        cb({
          effect(fn) { fn(); },
          uiConversation: { events: { register(def) { checkpointDefinition = def; } } },
          slots: { inject(_name, fn) { fn(); }, register(meta, comp) { registeredCheckpoint = { meta, comp }; } },
        });
      } else if (deps.includes('betterSidebar')) {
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
  assert.equal(registeredCheckpoint?.meta?.name, 'conversation.chat.node');
  assert.equal(registeredCheckpoint?.meta?.key, checkpointDefinition?.kind);
  assert.equal(registeredSidebarTab?.id, 'agents-debate:workbench');

  // Verify brand icon.svg (Indigo-to-Teal gradient Orbit Nexus) and monochrome UI icons across sidebar tab & standalone capsule
  const iconSvg = await readFile(path.join(pkgRoot, 'icon.svg'), 'utf8');
  assert.match(iconSvg, /linearGradient id="dba-orbit"/);
  assert.match(iconSvg, /#6366F1/i);
  assert.match(iconSvg, /#14B8A6/i);
  assert.doesNotMatch(iconSvg, /M4\.2 6\.2 7\.2 3\.5/);

  const sidebarIconHtml = renderToStaticMarkup(registeredSidebarTab.icon(16));
  assert.match(sidebarIconHtml, /stroke="currentColor"/);
  assert.match(sidebarIconHtml, /M5\.2 15\.6A7\.8 7\.8 0 0 1 14\.5 4\.6/);
  assert.doesNotMatch(sidebarIconHtml, /M4\.2 6\.2 7\.2 3\.5/);

  const standaloneHtml = renderToStaticMarkup(
    React.createElement(loadedClientModule.SuperviseCapsuleControl, {
      sessionId: 'sess-e2e',
      openWorkbench: () => {},
      useProjection: () => ({ active: true }),
    }),
  );
  assert.match(standaloneHtml, /dad-capsule-btn/);
  assert.match(standaloneHtml, /title="更好的自动化"/);
  assert.match(standaloneHtml, /M3\.3 10\.4A5\.3 5\.3 0 0 1 9\.7 3/);
  assert.doesNotMatch(standaloneHtml, /M2\.8 4\.3 5 2\.4/);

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
  assert.equal(defaultCfg.defaultStepAuditInterval.get(), 4);
  assert.throws(() => hostMod.Config({ defaultStepAuditInterval: 3.5 }));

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

    const sessionMap = new Map([
      ['sess-e2e', {
        header: { id: 'sess-e2e', cwd: tmpCwd },
        title: '重构支付网关',
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'tool/call', data: { name: 'read_file', turn: 1 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
        ],
      }],
      ['sub-exp-1', {
        header: {
          id: 'sub-exp-1',
          cwd: tmpCwd,
          origin: 'subagent',
          parentSession: 'sess-e2e',
          agentPreset: 'explore',
          delegationDepth: 1,
        },
        title: '扫描路由引用',
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 } },
        ],
      }],
      ['side-qa-1', {
        header: {
          id: 'side-qa-1',
          cwd: tmpCwd,
          origin: 'subagent',
          parentSession: 'sess-e2e',
          delegationDepth: 1,
        },
        title: 'Side: 核对幂等重试边界',
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
          { type: 'turn/start', data: { turn: 2 } },
          { type: 'turn/end', data: { turn: 2, reason: { kind: 'normal' } } },
          { type: 'session/end-seed', data: { inherited: true } },
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
        ],
      }],
    ]);
    const sessionListeners = [];
    let startTool;
    let plan = { active: false, pending: false };

    const mockHostCtx = {
      sessions: {
        get: id => sessionMap.get(id),
        values: () => sessionMap.values(),
      },
      agents: {
        get: () => mockAgent,
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      on(ev, fn) {
        if (ev === 'session/event') sessionListeners.push(fn);
        return () => {};
      },
      effect() {},
      inject(deps, cb) {
        if (deps.includes('tools')) {
          cb({
            sessionProjections: { snapshot: () => ({ values: { plan } }) },
            tools: { register(definition, options) { startTool = { definition, options }; return () => {}; } },
            effect(fn) { fn(); },
          });
        } else if (deps.includes('sessionProjections')) {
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
            connection: { admit: () => ({ peer: {} }) },
            webServer: {
              register(route) { registeredRoutes.set(route.path, route); return () => {}; },
            },
            sessions: this.sessions,
            effect() {},
          });
        }
      },
    };

    let pluginDefault = 7;
    hostMod.apply(mockHostCtx, { defaultStepAuditInterval: { get: () => pluginDefault } });
    assert.equal(startTool.definition.name, 'automation_start');
    assert.equal(startTool.options.when({ agent: mockAgent }), true);
    plan = { active: false, pending: true };
    assert.equal(startTool.options.when({ agent: mockAgent }), false);
    await assert.rejects(startTool.definition.execute({ kind: 'bot', goal: '测试' }, { agent: mockAgent }), /plan mode/);
    plan = { active: false, pending: false };
    assert.ok(registeredCommands.has('debate'));
    assert.ok(registeredCommands.has('supervise'));
    assert.ok(registeredRoutes.has('/agents-debate/api/rpc'));
    const streamRoute = registeredRoutes.get('/agents-debate/api/stream');
    assert.ok(streamRoute);
    const streamReq = Object.assign(Readable.from([]), {
      method: 'GET',
      url: '/agents-debate/api/stream?sessionId=sess-e2e',
    });
    const streamRes = Object.assign(new Readable({ read() {} }), {
      writeHead(status, headers) {
        assert.equal(status, 200);
        assert.match(headers['content-type'], /^text\/event-stream/);
      },
      write(frame) { frames.push(frame); },
    });
    const frames = [];
    try {
      streamRoute.handler(streamReq, streamRes);
      assert.deepEqual(frames, ['data: {"type":"connected","sessionId":"sess-e2e"}\n\n']);
      assert.equal(streamRes.listenerCount('close'), 1);
    } finally {
      streamRes.emit('close');
    }
    assert.equal(typeof promptHook, 'function');
    const readPluginInterval = async () => {
      const req = Readable.from([Buffer.from(JSON.stringify({ action: 'capsule-state' }))]);
      req.method = 'POST';
      let payload;
      await registeredRoutes.get('/agents-debate/api/rpc').handler(req, {
        writeHead(status) { assert.equal(status, 200); },
        end(body) { payload = JSON.parse(body); },
      });
      return payload.config.defaultStepAuditInterval;
    };
    assert.equal(await readPluginInterval(), 7);
    pluginDefault = 13;
    assert.equal(await readPluginInterval(), 13);
    pluginDefault = 0;
    assert.equal(await readPluginInterval(), 4);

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

    // Verify minimalist 4-tab hierarchy ("编排 | 协作 | 自动 | 督导" + icon-only Gear Presets button)
    // and 3-mode Orchestration switcher ("干线 | 星场 | 流图") with "音序" & "列表" removed
    const defaultPanelHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
      }),
    );
    const idxOrch = defaultPanelHtml.indexOf('>编排<');
    const idxCollab = defaultPanelHtml.indexOf('>协作<');
    const idxAuto = defaultPanelHtml.indexOf('>自动<');
    const idxSup = defaultPanelHtml.indexOf('>督导<');
    assert.ok(idxOrch !== -1 && idxCollab !== -1 && idxAuto !== -1 && idxSup !== -1);
    assert.ok(idxOrch < idxCollab && idxCollab < idxAuto && idxAuto < idxSup, 'Top bar must order 编排 -> 协作 -> 自动 -> 督导');

    const idxMetro = defaultPanelHtml.indexOf('>干线<');
    const idxSyn = defaultPanelHtml.indexOf('>星场<');
    const idxGraph = defaultPanelHtml.indexOf('>流图<');
    assert.ok(idxMetro !== -1 && idxSyn !== -1 && idxGraph !== -1);
    assert.ok(
      idxMetro < idxSyn && idxSyn < idxGraph,
      'Orchestration subbar must order 干线 -> 星场 -> 流图',
    );
    assert.doesNotMatch(defaultPanelHtml, />音序<|>列表</);
    assert.match(defaultPanelHtml, /title="角色与模型预设"/);
    assert.match(defaultPanelHtml, /dad-orch-shell[^>]*data-colorful="true"/);
    assert.match(defaultPanelHtml, />彩色</);
    assert.match(defaultPanelHtml, /data-orch-mode="metro"/);
    assert.match(defaultPanelHtml, /dad-metro-svg/);
    assert.match(defaultPanelHtml, /dad-metro-hub-pill/);
    assert.match(defaultPanelHtml, /dad-metro-gate-shape/);
    assert.match(defaultPanelHtml, /dad-hud-bar/);
    assert.match(defaultPanelHtml, /rotate\(45 /);
    assert.match(defaultPanelHtml, /主对话/);
    assert.match(defaultPanelHtml, /独立执行督导/);
    assert.match(defaultPanelHtml, />事件流</);

    // Verify dual-theme HSL role palette, B4 Cold-Light Cyber Neon Tube stage tokens, monochrome override, and crisp zoom (no `will-change: transform`)
    assert.match(panelCode, /--dad-role-main:\s*hsl\(224 76% 48%\)/);
    assert.match(panelCode, /body\[data-ds-dark-theme\].*--dad-role-main:\s*hsl\(217 92% 68%\)/s);
    assert.match(panelCode, /--dad-role-main:\s*rgb\(61 149 255\)/);
    assert.match(panelCode, /--dad-role-driver:\s*rgb\(0 240 255\)/);
    assert.match(panelCode, /--dad-role-sidechat:\s*rgb\(126 166 255\)/);
    assert.match(panelCode, /--dad-role-subagent:\s*rgb\(0 255 157\)/);
    assert.match(panelCode, /--dad-role-collab:\s*rgb\(192 102 255\)/);
    assert.match(panelCode, /--dad-role-supervise:\s*rgb\(255 208 40\)/);
    assert.match(panelCode, /--dad-neon-sup-pass:\s*rgb\(207 230 255\)/);
    assert.match(panelCode, /--dad-neon-sup-pass-glow:\s*rgb\(120 184 255\)/);
    assert.match(panelCode, /\.dad-metro-filament/);
    assert.match(panelCode, /\.dad-syn-filament/);
    assert.match(panelCode, /22px 22px/);
    assert.match(panelCode, /\.dad-orch-shell\[data-colorful="?false"?\]/);
    assert.doesNotMatch(panelCode, /will-change:\s*transform/);
    assert.doesNotMatch(panelCode, /\.dad-seq-wrap|\.dad-hub-group-card/);

    // Verify saved localStorage preferences: legacy 'sequencer' falls back to 'metro', valid 'synapse' + 'mono' restore cleanly
    sandbox.window.localStorage = {
      getItem: (k) => {
        if (k === 'dsh-automation:v1:orch-view-mode') return 'sequencer';
        if (k === 'dsh-automation:v1:orch-color-mode') return 'mono';
        return null;
      },
      setItem: () => {},
    };
    try {
      const fallbackMetroHtml = renderToStaticMarkup(
        React.createElement(loadedClientModule.DebateWorkbenchPanel, {
          sessionId: 'sess-e2e',
        }),
      );
      assert.match(fallbackMetroHtml, /dad-orch-shell[^>]*data-colorful="false"/);
      assert.match(fallbackMetroHtml, /data-orch-mode="metro"/);
    } finally {
      delete sandbox.window.localStorage;
    }

    sandbox.window.localStorage = {
      getItem: (k) => {
        if (k === 'dsh-automation:v1:orch-view-mode') return 'synapse';
        return null;
      },
      setItem: () => {},
    };
    try {
      const rememberedSynHtml = renderToStaticMarkup(
        React.createElement(loadedClientModule.DebateWorkbenchPanel, {
          sessionId: 'sess-e2e',
        }),
      );
      assert.match(rememberedSynHtml, /data-orch-mode="synapse"/);
      assert.match(rememberedSynHtml, /dad-syn-stage/);
    } finally {
      delete sandbox.window.localStorage;
    }

    // Verify "协作" tab defaults to Master-Detail index list (empty guide when 0 items, populated cards when items exist)
    // and hosts pure multi-agent setup ("自由分工 | 预设阵容") when opening setup
    const collabEmptyListHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
      }),
    );
    assert.match(collabEmptyListHtml, /协作会话（0）/);
    assert.match(collabEmptyListHtml, /暂无多智能体协作会话/);
    assert.match(collabEmptyListHtml, /\+ 新建协作/);

    const collabPopulatedListHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
        initialRecentDebates: [
          {
            id: 'grp_list_1',
            sessionId: 'sess-e2e',
            topic: '接口幂等性架构评审',
            phase: 'free_debate',
            running: true,
            turnCount: 3,
            maxTurns: 6,
            membersCount: 3,
            linkedSessionIds: ['sess-e2e', 'sess-peer-be'],
            updatedAt: '2026-12-01T10:20:00Z',
          },
          {
            id: 'grp_list_2',
            sessionId: 'sess-e2e',
            topic: '日志归档策略讨论',
            phase: 'completed',
            running: false,
            turnCount: 4,
            maxTurns: 4,
            membersCount: 2,
            linkedSessionIds: [],
            updatedAt: '2026-12-01T09:15:00Z',
          },
        ],
      }),
    );
    assert.match(collabPopulatedListHtml, /dad-index-list/);
    assert.match(collabPopulatedListHtml, /协作会话（2）/);
    assert.match(collabPopulatedListHtml, /汇聚 ×2/);
    assert.match(collabPopulatedListHtml, /接口幂等性架构评审/);
    assert.match(collabPopulatedListHtml, /日志归档策略讨论/);
    assert.match(collabPopulatedListHtml, /3 席位/);
    assert.doesNotMatch(collabPopulatedListHtml, /dad-thread-feed/);

    const collabHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
        defaultSetupMode: 'tasks',
      }),
    );
    assert.match(collabHtml, />自由分工</);
    assert.match(collabHtml, />预设阵容</);
    assert.match(collabHtml, /交锋步数上限/);
    assert.doesNotMatch(collabHtml, />定时巡检</);
    assert.doesNotMatch(collabHtml, /科研群聊与督导/);

    // Verify "自动" tab defaults to index list with Bot/Patrol badges and inline Pause/Resume controls
    const autoListHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'automation',
        initialRecentDebates: [
          {
            id: 'bot_list_1',
            sessionId: 'sess-e2e',
            topic: '推进接口单测补齐',
            isPatrol: true,
            isBot: true,
            patrolEnabled: true,
            running: false,
            patrolRunCount: 2,
            patrolMaxRuns: 8,
            targetChannel: 'main',
          },
          {
            id: 'patrol_list_1',
            sessionId: 'sess-e2e',
            topic: '每小时检查构建日志',
            isPatrol: true,
            isBot: false,
            patrolEnabled: false,
            running: false,
            patrolRunCount: 1,
            patrolMaxRuns: 15,
            intervalMinutes: 60,
          },
        ],
      }),
    );
    assert.match(autoListHtml, /dad-index-list/);
    assert.match(autoListHtml, /自动推进与巡检（2）/);
    assert.match(autoListHtml, /推进接口单测补齐/);
    assert.match(autoListHtml, /每小时检查构建日志/);
    assert.match(autoListHtml, />暂停</);
    assert.match(autoListHtml, />恢复定时 \(60分\)</);
    assert.doesNotMatch(autoListHtml, /dad-thread-feed/);

    // Verify dedicated "自动" tab hosts Auto Bot & Scheduled Patrol setup cleanly
    const patrolSetupHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'automation',
        defaultSetupMode: 'patrol',
      }),
    );
    assert.match(patrolSetupHtml, />自动推进 Bot</);
    assert.match(patrolSetupHtml, />定时巡检</);
    assert.match(patrolSetupHtml, /dad-num-input/);
    assert.match(patrolSetupHtml, /value="60"/);
    assert.match(patrolSetupHtml, /value="15"/);
    assert.match(patrolSetupHtml, /开启定时巡检（每 60 分钟）/);
    assert.doesNotMatch(patrolSetupHtml, />巡</);
    assert.doesNotMatch(patrolSetupHtml, /max="/);
    assert.match(patrolSetupHtml, /<span class="dad-mini-avatar"><svg/);

    // Verify persistent node drag coordinates (including negative coordinates viewBox) & "重排" + 1-click "→" open button in Orchestration graph
    const draggedOrchHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'graph',
        initialCustomNodePos: { 'v:main:hub': { x: 48, y: 164 } },
      }),
    );
    assert.match(draggedOrchHtml, /dad-wf-shell/);
    assert.match(draggedOrchHtml, /left:48px;top:164px/);
    assert.match(draggedOrchHtml, />重排</);
    assert.match(draggedOrchHtml, /dad-wf-node-open/);

    const negOrchHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'graph',
        initialCustomNodePos: { 'v:main:hub': { x: -80, y: -40 } },
      }),
    );
    assert.match(negOrchHtml, /viewBox="-122 -82 /);

    // Verify Auto console reuses shared MessageThreadFeed: folds historical rounds, expands latest round, strips duplicate dividers & removes "已完成核查"
    const autoLiveHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'automation',
        initialActiveDebate: {
          id: 'bot_demo_1',
          sessionId: 'sess-e2e',
          topic: '测试自动推进 bot 的功能',
          phase: 'completed',
          patrol: { enabled: true, trigger: 'turn_end', targetChannel: 'main', runCount: 3, maxRuns: 7 },
          participants: [{ id: 'agent1', name: '推进 Bot', avatar: 'B', task: '测试自动推进 bot 的功能' }],
          messages: [
            { id: 'div_1', roleId: 'system', patrolRound: 1, text: '── 第 1 次自动推进 · 10:20:42 ──' },
            { id: 'm_1', roleId: 'agent1', roleName: '推进 Bot', patrolRound: 1, text: '首轮核对日志与待办', createdAt: '2026-11-29T10:20:51Z' },
            { id: 's_1', roleId: 'system', patrolRound: 1, text: '第 1 次推进：已向主对话派发下一步任务' },
            { id: 'div_2', roleId: 'system', patrolRound: 2, text: '── 第 2 次自动推进 · 10:21:40 ──' },
            { id: 'm_2', roleId: 'agent1', roleName: '推进 Bot', patrolRound: 2, text: '次轮继续跟进冒烟状态', createdAt: '2026-11-29T10:21:52Z' },
            { id: 'div_3', roleId: 'system', patrolRound: 3, text: '── 第 3 次自动推进 · 11:40:50 ──' },
            { id: 'm_3', roleId: 'agent1', roleName: '推进 Bot', patrolRound: 3, text: '末轮展开显示完整结论与建议', createdAt: '2026-11-29T11:40:55Z' },
          ],
        },
      }),
    );
    assert.match(autoLiveHtml, /dad-thread-feed/);
    assert.match(autoLiveHtml, /dad-back-list-btn/);
    assert.match(autoLiveHtml, /aria-label="返回列表"/);
    assert.match(autoLiveHtml, /dad-msg-card/);
    assert.match(autoLiveHtml, />第 1 轮</);
    assert.match(autoLiveHtml, />第 3 轮</);
    assert.match(autoLiveHtml, /已派发主对话/);
    assert.match(autoLiveHtml, /dad-round-sep[^>]*><span>最新 · 第 3 轮<\/span>/);
    assert.match(autoLiveHtml, /dad-msg-folded">首轮核对日志与待办</);
    assert.match(autoLiveHtml, /dad-msg-folded">次轮继续跟进冒烟状态</);
    assert.match(autoLiveHtml, /dad-msg-text">末轮展开显示完整结论与建议</);
    assert.match(autoLiveHtml, /第 1 次推进：已向主对话派发下一步任务/);
    assert.match(autoLiveHtml, /dad-checkpoint-locate-btn[^>]*>定位到会话 →</);
    assert.doesNotMatch(autoLiveHtml, /── 第 1 次自动推进/);
    assert.doesNotMatch(autoLiveHtml, /已完成核查/);

    // Verify Orchestration graph & list place Side Chats ABOVE Main Session and delegated Subagents BELOW Main Session (empty state renders neither)
    const emptyGraphHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'graph',
      }),
    );
    assert.doesNotMatch(emptyGraphHtml, /data-kind="sidechat"/);
    assert.doesNotMatch(emptyGraphHtml, /data-kind="subagent"/);

    const sampleSessionOrch = {
      main: { id: 'sess-e2e', title: '重构支付网关', isTurnActive: false, turnCount: 2, recentTools: ['read_file', 'run_code', 'run_code', 'run_code'] },
      sidechats: [{ id: 'side-qa-1', parentSession: 'sess-e2e', title: '核对幂等重试边界', isTurnActive: false, turnCount: 1 }],
      subagents: [{ id: 'sub-exp-1', parentSession: 'sess-e2e', agentPreset: 'explore', title: '``扫描路由引用``', isTurnActive: true, turnCount: 1 }],
      events: [],
    };
    const populatedGraphHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'graph',
        betterSidebar: { openTab() {} },
        onSubagentJump: () => {},
        initialSessionOrch: sampleSessionOrch,
      }),
    );
    const extractNodeTop = (html, kind) => {
      const m = new RegExp(`data-kind="${kind}"[^>]*style="[^"]*top:(-?\\d+)px`).exec(html);
      return m ? Number(m[1]) : NaN;
    };
    const sideTop = extractNodeTop(populatedGraphHtml, 'sidechat');
    const mainTop = extractNodeTop(populatedGraphHtml, 'main');
    const subTop = extractNodeTop(populatedGraphHtml, 'subagent');
    assert.ok(Number.isFinite(sideTop) && Number.isFinite(mainTop) && Number.isFinite(subTop));
    assert.ok(sideTop < mainTop, `sidechat (${sideTop}) must sit above main (${mainTop})`);
    assert.ok(mainTop < subTop, `subagent (${subTop}) must sit below main (${mainTop})`);
    assert.match(populatedGraphHtml, /侧边对话 · 核对幂等重试边界/);
    assert.match(populatedGraphHtml, /run_code ×3/);
    assert.doesNotMatch(populatedGraphHtml, /``扫描路由引用``/);
    assert.match(populatedGraphHtml, /dad-filter-chip[^>]*>仅活跃</);
    assert.match(populatedGraphHtml, /aria-label="查看 侧边对话 · 核对幂等重试边界"/);
    assert.match(populatedGraphHtml, /aria-label="查看 explore · 扫描路由引用"/);

    // Verify Metro, Sequencer, and Synapse views + automatic >2 completed history archiving
    const archiveRichOrch = {
      main: { id: 'sess-e2e', title: '测试更好的自动化插件', isTurnActive: false, turnCount: 4, recentTools: ['run_code', 'run_code', 'run_code'] },
      sidechats: [{ id: 'side-1', parentSession: 'sess-e2e', title: '主会话这是能正常工作的吗', isTurnActive: false, turnCount: 1 }],
      subagents: [
        { id: 'sub-done-1', parentSession: 'sess-e2e', agentPreset: 'collaboration-prompt', title: '``协同审阅一``', isTurnActive: false, turnCount: 1 },
        { id: 'sub-done-2', parentSession: 'sess-e2e', agentPreset: 'explore', title: '扫描二', isTurnActive: false, turnCount: 1 },
        { id: 'sub-done-3', parentSession: 'sess-e2e', agentPreset: 'explore', title: '扫描三', isTurnActive: false, turnCount: 1 },
        { id: 'sub-done-4', parentSession: 'sess-e2e', agentPreset: 'explore', title: '扫描四', isTurnActive: false, turnCount: 1 },
      ],
      events: [],
    };
    const metroArchiveHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialSessionOrch: archiveRichOrch,
      }),
    );
    assert.match(metroArchiveHtml, /dad-metro-svg/);
    assert.match(metroArchiveHtml, /已完成并合流/);
    assert.match(metroArchiveHtml, /已归档 子代理 ×2/);
    assert.match(metroArchiveHtml, /run_code ×3/);

    const synModeHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialSessionOrch: archiveRichOrch,
      }),
    );
    assert.match(synModeHtml, /dad-syn-stage/);
    assert.match(synModeHtml, /<linearGradient/);
    assert.match(synModeHtml, /dad-syn-arc/);
    assert.match(synModeHtml, /dad-syn-orb/);
    assert.match(synModeHtml, /data-role="subagent"/);
    assert.match(synModeHtml, /已归档 子代理 ×2/);

    // A quiet injection is a dedicated Chat row, not a second model message.
    const checkpointHtml = renderToStaticMarkup(React.createElement(loadedClientModule.CheckpointRow, {
      node: { data: { id: 'quiet-1', kind: 'patrol', round: 2, time: 1000, mode: 'inject', excerpt: '仍缺少回归证据' } },
      checkpointSessionId: 'sess-e2e',
      t: key => registeredDicts.zh[key],
    }));
    assert.match(checkpointHtml, /data-dad-checkpoint-id="quiet-1"/);
    assert.match(checkpointHtml, /data-dad-checkpoint-session="sess-e2e"/);
    assert.match(checkpointHtml, /定时巡检 · 第 2 次/);
    assert.match(checkpointHtml, /静默注入 · 未唤醒/);
    assert.match(checkpointHtml, /仍缺少回归证据/);

    // Verify top-level "督导" tab renders 4-dot guardrail strip, default-open aligned rule fields & bottom collapsible drawer
    const supHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'supervise',
      }),
    );
    assert.match(supHtml, /保护文件/);
    assert.match(supHtml, /改动范围/);
    assert.match(supHtml, /按要求实现/);
    assert.match(supHtml, /防反复试错/);
    assert.match(supHtml, /督导模型/);
    assert.match(supHtml, /aria-label="督导模型"/);
    assert.match(supHtml, /跟随主模型/);
    assert.match(supHtml, /本轮目标/);
    assert.match(supHtml, /保护文件（禁止修改，逗号分隔）/);
    assert.match(supHtml, /改动范围（可选，逗号分隔）/);
    assert.match(supHtml, /按要求实现（每行一条）/);
    assert.match(supHtml, /dad-sup-drawer-toggle/);
    assert.match(supHtml, /巡检记录 \(0\) · 测试记录 \(0\)/);

    // Verify Gear "预设" view renders domain-grouped roles & custom role creator
    const presetHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'bindings',
      }),
    );
    assert.match(presetHtml, /角色与模型预设/);
    assert.match(presetHtml, /通用主持与督导/);
    assert.match(presetHtml, /软件工程席位/);
    assert.match(presetHtml, /科研探索席位/);
    assert.match(presetHtml, /新增自定义席位/);

    assert.equal(registeredDicts?.zh?.tabTitle, '更好的自动化');
    assert.equal(registeredDicts?.zh?.subTabOrchestrate, '编排');
    assert.equal(registeredDicts?.zh?.subTabDebate, '协作');
    assert.equal(registeredDicts?.zh?.subTabAuto, '自动');
    assert.equal(registeredDicts?.zh?.subTabSupervise, '督导');
    assert.equal(registeredDicts?.zh?.presetsTitle, '角色与模型预设');
    assert.equal(registeredDicts?.zh?.immutableLabel, '保护文件（禁止修改，逗号分隔）');
    assert.equal(registeredDicts?.zh?.allowedLabel, '改动范围（可选，逗号分隔）');
    assert.equal(registeredDicts?.zh?.invariantsLabel, '按要求实现（每行一条）');
    assert.equal(registeredDicts?.zh?.handoffDeliveredBanner, '已将结论发送至主对话');

    // Verify structured Markdown blocks, neutral hairline tags + bright `.dad-sdot`, auto-resizing `<textarea>` composer, and `@mention` chips
    const mdCollabHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
        initialActiveDebate: {
          id: 'grp_md_1',
          sessionId: 'sess-e2e',
          topic: 'Markdown 结构化渲染与 Mention 验证',
          phase: 'completed',
          participants: [
            { id: 'architect', name: '架构师', avatar: 'A1' },
            { id: 'skeptic', name: '红队审视', avatar: 'S1', isSkeptic: true },
          ],
          messages: [
            {
              id: 'msg_md_1',
              roleId: 'architect',
              roleName: '架构师',
              isBlindOpening: true,
              text: '### 核心方案\n建议采用 **原子写入队列** 保护 `writeAtomicText` [Hypothesis] [Stance-Shift: 采纳边界回退]\n```js\nawait writeAtomicText(filePath, content);\n```',
              createdAt: '2026-11-29T12:00:00Z',
            },
            {
              id: 'msg_md_2',
              roleId: 'skeptic',
              roleName: '红队审视',
              isBlindOpening: false,
              text: '需补充并发锁释放超时边界。',
              createdAt: '2026-11-29T12:01:00Z',
            },
          ],
        },
      }),
    );
    assert.match(mdCollabHtml, /dad-back-list-btn/);
    assert.match(mdCollabHtml, /dad-msg-card"[^>]*data-accent="neutral"/);
    assert.match(mdCollabHtml, /dad-msg-card"[^>]*data-accent="warn"[^>]*data-alt="true"/);
    assert.match(mdCollabHtml, /dad-round-sep[^>]*><span>首轮独立盲审<\/span>/);
    assert.match(mdCollabHtml, /dad-round-sep[^>]*><span>自由交锋中<\/span>/);
    assert.match(mdCollabHtml, /data-kind="seq">#1<\/span>/);
    assert.match(mdCollabHtml, /data-kind="seq">#2<\/span>/);
    assert.match(mdCollabHtml, /dad-md-h/);
    assert.match(mdCollabHtml, /<strong>原子写入队列<\/strong>/);
    assert.match(mdCollabHtml, /dad-md-inline-code">writeAtomicText<\/code>/);
    assert.match(mdCollabHtml, /dad-inline-tag/);
    assert.match(mdCollabHtml, /Stance-Shift: 采纳边界回退/);
    assert.match(mdCollabHtml, /dad-md-codeblock/);
    assert.match(mdCollabHtml, /dad-composer-textarea/);
    assert.match(mdCollabHtml, />@架构师</);

    // Only the 4 shared minimalist signal-dot tokens (`#3b82f6`, `#22c55e`, `#fbbf24`, `#f43f5e`) are permitted; dead selectors must stay pruned
    const allowedDotHex = new Set(['#3b82f6', '#22c55e', '#fbbf24', '#f43f5e']);
    const unexpectedHex = ((clientCode + panelCode).match(/#[0-9a-f]{6}/gi) || []).filter(
      h => !allowedDotHex.has(h.toLowerCase()),
    );
    assert.deepEqual(unexpectedHex, []);
    assert.doesNotMatch(panelCode, /\.dad-btn-quiet|\.dad-scroll|\.dad-sec-title|\.dad-left-accent/);

    // Run `/debate handoff` and verify main session agent receives structured handoff execution prompt
    const handoffRes = await registeredCommands.get('debate').handler({
      agent: mockAgent,
      rawInput: 'handoff',
    });
    assert.equal(handoffRes.kind, 'success');
    assert.equal(steered.length, 1);
    assert.match(steered[0].content[0].text, /<debate_execution_handoff/);

    // Emit subagent & sidechat events and verify `/agents-debate/api/rpc` `overview` separates sidechats from subagents
    for (const fn of sessionListeners) {
      fn(sessionMap.get('sub-exp-1'), { type: 'turn/start', data: { turn: 1 } });
      fn(sessionMap.get('side-qa-1'), { type: 'turn/start', data: { turn: 1 } });
    }
    const rpcRoute = registeredRoutes.get('/agents-debate/api/rpc');
    let overviewStatus = 0;
    let overviewBody = '';
    const reqPayload = JSON.stringify({ action: 'overview', sessionId: 'sess-e2e' });
    const mockReq = {
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(reqPayload, 'utf8');
      },
    };
    const mockRes = {
      writeHead(status) { overviewStatus = status; },
      end(chunk) { overviewBody = String(chunk || ''); },
    };
    await rpcRoute.handler(mockReq, mockRes);
    assert.equal(overviewStatus, 200);
    const overviewJson = JSON.parse(overviewBody);
    assert.equal(overviewJson.ok, true);
    assert.equal(overviewJson.sessionOrchestration?.main?.id, 'sess-e2e');
    assert.equal(overviewJson.sessionOrchestration?.main?.title, '重构支付网关');
    assert.ok(overviewJson.sessionOrchestration?.main?.recentTools?.includes('read_file'));
    assert.equal(overviewJson.sessionOrchestration?.sidechats?.length, 1);
    assert.equal(overviewJson.sessionOrchestration?.sidechats?.[0]?.id, 'side-qa-1');
    assert.equal(overviewJson.sessionOrchestration?.sidechats?.[0]?.title, '核对幂等重试边界');
    assert.equal(overviewJson.sessionOrchestration?.sidechats?.[0]?.turnCount, 1);
    assert.equal(overviewJson.sessionOrchestration?.subagents?.length, 1);
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.id, 'sub-exp-1');
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.agentPreset, 'explore');
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.isTurnActive, true);
    assert.ok(overviewJson.sessionOrchestration?.events?.some(e => e.kind === 'handoff'));
    assert.ok(overviewJson.sessionOrchestration?.events?.some(e => e.kind === 'subagent-start'));
    assert.ok(overviewJson.sessionOrchestration?.events?.some(e => e.kind === 'sidechat-start' && e.unit === 'sidechat'));

    // Verify `/agents-debate/api/rpc` `sessions-list` returns current + hint main sessions while excluding subagents & sidechats
    let sessionsListStatus = 0;
    let sessionsListBody = '';
    const sessionsListPayload = JSON.stringify({
      action: 'sessions-list',
      sessionId: 'sess-e2e',
      clientHints: [
        { id: 'sess-peer-hint', title: '跨工作区协同会话', cwd: '/workspaces/peer-service', running: false, updatedAt: '2026-12-01T12:00:00Z' },
        { id: 'sub-exp-1', title: '子代理', cwd: tmpCwd, origin: 'subagent', parentId: 'sess-e2e' },
      ],
    });
    await rpcRoute.handler({
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(sessionsListPayload, 'utf8');
      },
    }, {
      writeHead(status) { sessionsListStatus = status; },
      end(chunk) { sessionsListBody = String(chunk || ''); },
    });
    assert.equal(sessionsListStatus, 200);
    const sessionsListJson = JSON.parse(sessionsListBody);
    assert.equal(sessionsListJson.ok, true);
    assert.ok(Array.isArray(sessionsListJson.candidateMainSessions));
    const candIds = sessionsListJson.candidateMainSessions.map(c => c.id);
    assert.ok(candIds.includes('sess-e2e'));
    assert.ok(candIds.includes('sess-peer-hint'));
    assert.ok(!candIds.includes('sub-exp-1'));
    assert.ok(!candIds.includes('side-qa-1'));
    const selfCand = sessionsListJson.candidateMainSessions.find(c => c.id === 'sess-e2e');
    assert.equal(selfCand?.isCurrent, true);
    assert.equal(selfCand?.isSameWorkspace, true);
    assert.ok(selfCand?.workspaceLabel);
    const peerCand = sessionsListJson.candidateMainSessions.find(c => c.id === 'sess-peer-hint');
    assert.equal(peerCand?.workspaceLabel, 'peer-service');
    assert.equal(peerCand?.isSameWorkspace, false);

    // 3. Verify Multi-Main-Session Convergence UI across Collaboration setup/dispatch & all 5 Orchestration views (Metro, Sequencer, Sun-Earth-Moon Synapse & Graph, List)
    const multiSessionCandidates = [
      { id: 'sess-e2e', title: '重构支付网关', workspaceKey: 'ws_a1b2c3d4e5', workspaceLabel: 'ws-gateway', isCurrent: true, isSameWorkspace: true, isLive: true, isTurnActive: false, turnCount: 3 },
      { id: 'sess-peer-be', title: '订单清算服务', workspaceKey: 'ws_f6e5d4c3b2', workspaceLabel: 'ws-OrderSvc', isCurrent: false, isSameWorkspace: false, isLive: false, isTurnActive: false, turnCount: 5 },
    ];
    const multiPickerHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
        defaultSetupMode: 'multi-session',
        initialCandidateMainSessions: multiSessionCandidates,
      }),
    );
    assert.match(multiPickerHtml, /\+ 引入已有主会话/);
    assert.match(multiPickerHtml, /\+ 红队审视员/);
    assert.match(multiPickerHtml, /选择参会主会话/);
    assert.match(multiPickerHtml, /当前工作区/);
    assert.match(multiPickerHtml, /其他工作区/);
    assert.match(multiPickerHtml, /订单清算服务/);

    // Verify CollaborationView session picker renders distinct loading, error-retry, cached-error, and empty states
    const zhLocale = JSON.parse(await readFile(path.join(pkgRoot, 'locale', 'zh.json'), 'utf8'));
    const tPicker = k => zhLocale.ui[k] ?? k;
    const baseCollabProps = {
      t: tPicker,
      busy: false,
      currentSessionId: 'sess-e2e',
      groupItems: [],
      setupOpen: true,
      setSetupOpen: () => {},
      setupMode: 'tasks',
      onSwitchSetupMode: () => {},
      taskRows: [{ id: 'r1', task: '', showModel: false, route: '' }],
      onUpdateTaskRow: () => {},
      onAddTaskRow: () => {},
      onRemoveTaskRow: () => {},
      onToggleLinkedSession: () => {},
      onRefreshCandidateSessions: () => {},
      defaultOpenSessionPicker: true,
      sharedGoalInput: '',
      setSharedGoalInput: () => {},
      setupMaxTurns: 6,
      setSetupMaxTurns: () => {},
      templates: [],
      templateId: '',
      onTemplateChange: () => {},
      visibleRoles: [],
      selectedRoleIds: [],
      onToggleParticipantRole: () => {},
      foldedCount: 0,
      showAllRoles: false,
      setShowAllRoles: () => {},
      settings: {},
      topicInput: '',
      setTopicInput: () => {},
      allModelOptions: [],
      canStartCollabSetup: false,
      onStartCollab: () => {},
    };
    const pickerLoadingHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.CollaborationView, {
        ...baseCollabProps,
        candidateMainSessions: [],
        candidateSessionsLoading: true,
        candidateSessionsError: '',
      }),
    );
    assert.match(pickerLoadingHtml, /正在加载主会话…/);
    assert.doesNotMatch(pickerLoadingHtml, /未发现可引入的主会话/);

    const pickerErrorHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.CollaborationView, {
        ...baseCollabProps,
        candidateMainSessions: [],
        candidateSessionsLoading: false,
        candidateSessionsError: 'HTTP 500',
      }),
    );
    assert.match(pickerErrorHtml, /主会话列表加载失败/);
    assert.match(pickerErrorHtml, /重试/);
    assert.doesNotMatch(pickerErrorHtml, /未发现可引入的主会话/);

    const pickerCachedErrorHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.CollaborationView, {
        ...baseCollabProps,
        candidateMainSessions: multiSessionCandidates,
        candidateSessionsLoading: false,
        candidateSessionsError: 'HTTP 503',
      }),
    );
    assert.match(pickerCachedErrorHtml, /主会话列表加载失败/);
    assert.match(pickerCachedErrorHtml, /订单清算服务/);

    const pickerEmptyHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.CollaborationView, {
        ...baseCollabProps,
        candidateMainSessions: [],
        candidateSessionsLoading: false,
        candidateSessionsError: '',
      }),
    );
    assert.match(pickerEmptyHtml, /未发现可引入的主会话/);

    const convergedDebateRecord = {
      id: 'grp_converged_1',
      sessionId: 'sess-e2e',
      mode: 'tasks',
      topic: '主会话会师 · 网关与清算契约对齐',
      phase: 'completed',
      turnCount: 4,
      maxTurns: 6,
      linkedSessionIds: ['sess-e2e', 'sess-peer-be', 'sess-peer-ml'],
      handoffReceipts: {
        'sess-e2e': { status: 'delivered', mode: 'steer', at: '2026-12-01T08:00:00Z' },
        'sess-peer-be': { status: 'queued', mode: 'pending-wake', pendingId: 'ph_demo_1', at: '2026-12-01T08:00:00Z' },
      },
      participants: [
        { id: 'agent1', name: '[ws-gateway] 重构支付网关', avatar: 'S1', linkedSessionId: 'sess-e2e', workspaceLabel: 'ws-gateway' },
        { id: 'agent2', name: '[ws-OrderSvc] 订单清算服务', avatar: 'S2', linkedSessionId: 'sess-peer-be', workspaceLabel: 'ws-OrderSvc' },
        { id: 'agent3', name: '[ws-risk] 风控评分模型', avatar: 'S3', linkedSessionId: 'sess-peer-ml', workspaceLabel: 'ws-risk' },
      ],
      messages: [
        { id: 'mc_1', roleId: 'agent1', roleName: '[ws-gateway] 重构支付网关', text: '网关侧已切换幂等键格式', createdAt: '2026-12-01T07:55:00Z' },
      ],
      synthesis: {
        recommendedDirection: '三端统一使用 v2 幂等键并在清算侧异步落库',
        preservedDissent: [],
        sessionActions: [
          { sessionId: 'sess-e2e', roleId: 'agent1', sessionTitle: '重构支付网关', workspaceLabel: 'ws-gateway', summary: '注入 X-Idempotency-V2 请求头' },
          { sessionId: 'sess-peer-be', roleId: 'agent2', sessionTitle: '订单清算服务', workspaceLabel: 'ws-OrderSvc', summary: '校验幂等键去重表并落库' },
        ],
      },
    };

    const multiDispatchHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
        initialActiveDebate: convergedDebateRecord,
        initialPendingHandoffs: [{ id: 'ph_demo_1', targetSessionId: 'sess-peer-be', debateId: 'grp_converged_1', summary: '校验幂等键去重表并落库' }],
      }),
    );
    assert.match(multiDispatchHtml, /分派至勾选会话 \(2\)/);
    assert.match(multiDispatchHtml, /仅移交当前会话/);
    assert.match(multiDispatchHtml, /各主会话专属待办与定向分派/);
    assert.match(multiDispatchHtml, /已送达/);
    assert.match(multiDispatchHtml, /待唤醒送达/);
    assert.match(multiDispatchHtml, />撤回</);
    assert.match(multiDispatchHtml, />复制</);

    const feLocalGroupSummary = {
      id: 'grp_local_gw_1',
      sessionId: 'sess-e2e',
      mode: 'free',
      topic: '网关熔断阈值会诊',
      phase: 'free_debate',
      running: true,
      turnCount: 2,
      maxTurns: 6,
      membersCount: 3,
      linkedSessionIds: [],
    };
    const beLocalGroupSummaries = [
      {
        id: 'grp_local_be_1',
        sessionId: 'sess-peer-be',
        mode: 'tasks',
        topic: '清算对账锁粒度评审',
        phase: 'free_debate',
        running: true,
        turnCount: 3,
        maxTurns: 6,
        membersCount: 3,
        linkedSessionIds: [],
      },
      {
        id: 'grp_local_be_2',
        sessionId: 'sess-peer-be',
        mode: 'free',
        topic: '死信队列重试策略',
        phase: 'completed',
        running: false,
        turnCount: 4,
        maxTurns: 4,
        membersCount: 2,
        linkedSessionIds: [],
      },
    ];

    const multiSessionOrch = {
      main: { id: 'sess-e2e', title: '重构支付网关', workspaceLabel: 'ws-gateway', isTurnActive: true, turnCount: 3, recentTools: ['edit_file'] },
      sidechats: [{ id: 'side-gw-1', parentSession: 'sess-e2e', title: '核对网关超时', isTurnActive: false, turnCount: 1 }],
      subagents: [{ id: 'sub-gw-1', parentSession: 'sess-e2e', agentPreset: 'explore', title: '扫描重试器', isTurnActive: true, turnCount: 1 }],
      peerMains: [
        {
          id: 'sess-peer-be',
          title: '订单清算服务',
          workspaceKey: 'ws_f6e5d4c3b2',
          workspaceLabel: 'ws-OrderSvc',
          isSameWorkspace: false,
          isLive: false,
          isTurnActive: false,
          turnCount: 5,
          linkedDebateIds: ['grp_converged_1'],
          handoffReceipt: { status: 'queued', mode: 'pending-wake', pendingId: 'ph_demo_1', summary: '校验幂等键去重表并落库' },
          companions: {
            triggers: [{ id: 'pat_be_1', kind: 'bot', title: '自动推进清算单测', enabled: true, runCount: 2, maxRuns: 8 }],
            sidechats: [{ id: 'side-be-1', parentSession: 'sess-peer-be', title: '核查幂等去重表索引', isTurnActive: false, turnCount: 2 }],
            subagents: [{ id: 'sub-be-1', parentSession: 'sess-peer-be', agentPreset: 'verifier', title: '对账回归', isTurnActive: false, turnCount: 2 }],
            groups: beLocalGroupSummaries,
            supervise: { active: true, lastVerdict: 'PASS' },
          },
        },
        {
          id: 'sess-peer-ml',
          title: '风控评分模型',
          workspaceKey: 'ws_1122334455',
          workspaceLabel: 'ws-risk',
          isSameWorkspace: false,
          isLive: true,
          isTurnActive: true,
          turnCount: 4,
          linkedDebateIds: ['grp_converged_1'],
          handoffReceipt: { status: 'delivered', mode: 'steer' },
          companions: {
            triggers: [],
            sidechats: [{ id: 'side-ml-1', parentSession: 'sess-peer-ml', title: '核查特征分布', isTurnActive: false, turnCount: 1 }],
            subagents: [],
            groups: [],
            supervise: { active: false, lastVerdict: 'IDLE' },
          },
        },
      ],
      events: [],
    };

    const convMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, feLocalGroupSummary],
        initialSessionOrch: multiSessionOrch,
      }),
    );
    assert.match(convMetroHtml, /data-multi-trunk="true"/);
    assert.match(convMetroHtml, /dad-metro-interchange-outer/);
    assert.match(convMetroHtml, /dad-metro-group-capsule/);
    assert.match(convMetroHtml, /dad-metro-group-tag-text[^>]*>群聊</);
    assert.match(convMetroHtml, />会话群聊</);
    assert.match(convMetroHtml, /dad-orch-pan-shell/);
    assert.match(convMetroHtml, /dad-wf-zoom-readout/);
    assert.match(convMetroHtml, /\[ws-OrderSvc\] 订单清算服务/);
    assert.match(convMetroHtml, /Bot · 自动推进清算单测/);
    assert.match(convMetroHtml, /↖ 核对网关超时/);
    assert.match(convMetroHtml, /↖ 核查幂等去重表索引/);
    assert.match(convMetroHtml, /↳ 对账回归/);
    assert.match(convMetroHtml, /网关熔断阈值会诊/);
    assert.match(convMetroHtml, /清算对账锁粒度评…|清算对账锁粒度评审/);
    assert.match(convMetroHtml, /死信队列重试策略/);
    assert.match(convMetroHtml, /汇聚 ×3/);
    assert.match(convMetroHtml, /data-corridor-id="sess-e2e"/);
    assert.match(convMetroHtml, /data-corridor-id="sess-peer-be"/);
    assert.match(convMetroHtml, /data-corridor-id="sess-peer-ml"/);

    // Verify buildOrchestrationModel backfills 2nd+ main session triggers from allTriggerItems AND builds participantSessions for converged hubs
    const multiModel = loadedClientModule.buildOrchestrationModel({
      t: tPicker,
      sessionId: 'sess-e2e',
      triggerItems: [
        { id: 'tr_self', sessionId: 'sess-e2e', isPatrol: true, isBot: true, topic: '网关自动推进', patrolEnabled: true, patrolRunCount: 1, patrolMaxRuns: 10 },
      ],
      allTriggerItems: [
        { id: 'tr_self', sessionId: 'sess-e2e', isPatrol: true, isBot: true, topic: '网关自动推进', patrolEnabled: true, patrolRunCount: 1, patrolMaxRuns: 10 },
        { id: 'tr_ml_backfill', sessionId: 'sess-peer-ml', isPatrol: true, isBot: false, topic: '风控定时巡检', patrolEnabled: true, patrolRunCount: 3, patrolMaxRuns: 12 },
      ],
      groupItems: [convergedDebateRecord, feLocalGroupSummary],
      mainInfo: multiSessionOrch.main,
      mainVerdict: 'PASS',
      mainStatusLabel: '运行中',
      sidechats: multiSessionOrch.sidechats,
      subagents: multiSessionOrch.subagents,
      peerMains: multiSessionOrch.peerMains,
      superviseState: { active: true, lastVerdict: 'PASS' },
      activeVerdict: 'PASS',
    });
    const mlSubsys = multiModel.orderedSubsystems.find(s => s.id === 'sess-peer-ml');
    assert.ok(mlSubsys?.triggers?.some(tr => tr.shortTitle === '风控定时巡检'), 'Peer session must backfill triggers from allTriggerItems');
    const convHubNode = multiModel.metroConvergedGroups.find(g => g.group?.id === 'grp_converged_1');
    assert.deepEqual(
      Array.from(convHubNode?.participantSessions || [], s => s.id),
      ['sess-e2e', 'sess-peer-be', 'sess-peer-ml'],
      'Converged hub must carry ordered participantSessions briefs for HUD linked-session chips',
    );
    const linkedChipsHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.LinkedSessionChips, {
        t: tPicker,
        sessions: convHubNode.participantSessions,
      }),
    );
    assert.match(linkedChipsHtml, /关联主会话/);
    assert.match(linkedChipsHtml, /\[ws-gateway\]/);
    assert.match(linkedChipsHtml, /重构支付网关/);
    assert.match(linkedChipsHtml, /\[ws-OrderSvc\]/);
    assert.match(linkedChipsHtml, /订单清算服务/);
    assert.match(linkedChipsHtml, /\[ws-risk\]/);
    assert.match(linkedChipsHtml, /风控评分模型/);

    // Verify bottom HUD is positioned as an independent bottom overlay (never shrinking canvas on hover)
    // and computeFitViewport centers content cleanly above the resting HUD safe inset
    assert.match(panelCode, /\.dad-hud-bar\s*\{[^}]*position:\s*absolute[^}]*inset-block-end:\s*0/);
    const fitWithoutInset = loadedClientModule.computeFitViewport({
      containerW: 720,
      containerH: 360,
      worldW: 900,
      worldH: 300,
      fitPadding: 12,
      fitBottomInset: 0,
    });
    const fitWithHudInset = loadedClientModule.computeFitViewport({
      containerW: 720,
      containerH: 360,
      worldW: 900,
      worldH: 300,
      fitPadding: 12,
      fitBottomInset: 56,
    });
    assert.ok(fitWithHudInset.y < fitWithoutInset.y, 'HUD bottom safe inset must shift resting diagram upward above the HUD');
    assert.ok(
      fitWithHudInset.y + 300 * fitWithHudInset.scale <= 360 - 56,
      'Fitted diagram bottom must stay clear of the 56px bottom HUD safe inset',
    );

    // Verify Option B centered subagent loop + Option A horizontal station ordering:
    // Main Hub < Subagent Loop Midpoint < Local Group Capsule < Supervisor Gate < Converged Hub!
    const mainHubMatch = /data-kind="main-hub"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)"/.exec(convMetroHtml);
    const subLoopMatch = /data-sub-loop="trapezoid"\s+data-left-x="(\d+(?:\.\d+)?)"\s+data-mid-x="(\d+(?:\.\d+)?)"\s+data-right-x="(\d+(?:\.\d+)?)"/.exec(convMetroHtml);
    const subStopMatch = /data-kind="subagent-loop-stop"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)"\s+cy="(\d+(?:\.\d+)?)"\s+r="6"/.exec(convMetroHtml);
    const localGrpMatch = /data-kind="local-group"[\s\S]*?<rect x="(\d+(?:\.\d+)?)"/.exec(convMetroHtml);
    const supGateMatch = /data-kind="supervise-gate"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)"/.exec(convMetroHtml);
    const convHubMatch = /data-kind="converged-hub"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)"/.exec(convMetroHtml);
    assert.ok(
      mainHubMatch && subLoopMatch && subStopMatch && localGrpMatch && supGateMatch && convHubMatch,
      'Metro must render main-hub, centered subagent trapezoid loop, local-group, supervise-gate, and converged-hub',
    );
    const subLeftX = Number(subLoopMatch[1]);
    const subMidX = Number(subLoopMatch[2]);
    const subRightX = Number(subLoopMatch[3]);
    const subStopCx = Number(subStopMatch[1]);
    assert.equal(subMidX, (subLeftX + subRightX) / 2, 'Subagent loop midpoint must sit dead-center on the trapezoid base');
    assert.equal(subStopCx, subMidX, 'Subagent station dot cx must sit at the exact center of the bypass loop');

    const xMain = Number(mainHubMatch[1]);
    const xLocalGrp = Number(localGrpMatch[1]);
    const xSupGate = Number(supGateMatch[1]);
    const xConvHub = Number(convHubMatch[1]);
    assert.ok(
      xMain < subMidX && subMidX < xLocalGrp && xLocalGrp < xSupGate && xSupGate < xConvHub,
      `Metro X order violated: main(${xMain}) < subagentMid(${subMidX}) < localGroup(${xLocalGrp}) < supervise(${xSupGate}) < convergedHub(${xConvHub})`,
    );

    // Verify archived subagents (> 2 completed) render clean `已完成` subtitle (NOT `已完成并合流 · #1`)
    // AND multiple converged group hubs place labels strictly to the RIGHT of rings with clean >= 64px vertical clearance!
    const secondConvergedDebate = {
      ...convergedDebateRecord,
      id: 'grp_converged_2',
      topic: '二期跨仓容灾演练会诊',
    };
    const multiHubAndArchiveOrch = {
      ...multiSessionOrch,
      subagents: [
        { id: 'sub-gw-done-1', parentSession: 'sess-e2e', agentPreset: 'explore', title: '子代理一', isTurnActive: false, turnCount: 1 },
        { id: 'sub-gw-done-2', parentSession: 'sess-e2e', agentPreset: 'explore', title: '子代理二', isTurnActive: false, turnCount: 1 },
        { id: 'sub-gw-done-3', parentSession: 'sess-e2e', agentPreset: 'explore', title: '子代理三', isTurnActive: false, turnCount: 1 },
      ],
    };
    const multiHubMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, secondConvergedDebate, feLocalGroupSummary],
        initialSessionOrch: multiHubAndArchiveOrch,
      }),
    );
    assert.match(multiHubMetroHtml, /↳ 已归档 子代理 ×1/);
    assert.doesNotMatch(multiHubMetroHtml, /已归档 子代理 ×1<\/text><text[^>]*>已完成并合流/);
    const hubRingMatches = [...multiHubMetroHtml.matchAll(/data-kind="converged-hub"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)" cy="(\d+(?:\.\d+)?)" r="14\.5"[\s\S]*?<rect x="(\d+(?:\.\d+)?)"[^>]*class="dad-metro-hub-pill"/g)];
    assert.equal(hubRingMatches.length, 2);
    const hubCys = hubRingMatches.map(m => Number(m[2]));
    assert.ok(Math.abs(hubCys[1] - hubCys[0]) >= 64, `Stacked right-labeled converged hubs must be >= 64px apart, got ${Math.abs(hubCys[1] - hubCys[0])}`);
    for (const m of hubRingMatches) {
      const ringCx = Number(m[1]);
      const pillX = Number(m[3]);
      assert.ok(pillX >= ringCx + 18, `Converged hub pill (x=${pillX}) must sit cleanly to the right of ring (cx=${ringCx})`);
    }

    // Verify Metro real-participant filtering + direct 45° diagonal entry (zero vertical bus) + cap-4 archive,
    // AND Starfield uncollapsed multi-star layout with shared-session gravitational intersection!
    const pairwiseDebateA = {
      ...convergedDebateRecord,
      id: 'grp_pair_ab',
      sessionId: 'sess-e2e',
      topic: '测试多会话主干汇聚功能',
      linkedSessionIds: ['sess-e2e', 'sess-peer-be'],
      participants: [
        { id: 'agent1', name: '[ws-gateway] 重构支付网关', avatar: 'S1', linkedSessionId: 'sess-e2e', workspaceLabel: 'ws-gateway' },
        { id: 'agent2', name: '[ws-OrderSvc] 订单清算服务', avatar: 'S2', linkedSessionId: 'sess-peer-be', workspaceLabel: 'ws-OrderSvc' },
      ],
    };
    const pairwiseDebateB = {
      ...convergedDebateRecord,
      id: 'grp_pair_bc',
      sessionId: 'sess-peer-be',
      topic: '仅测试功能，无需做任务',
      linkedSessionIds: ['sess-peer-be', 'sess-peer-ml'],
      participants: [
        { id: 'agent1', name: '[ws-OrderSvc] 订单清算服务', avatar: 'S1', linkedSessionId: 'sess-peer-be', workspaceLabel: 'ws-OrderSvc' },
        { id: 'agent2', name: '[ws-risk] 风控评分模型', avatar: 'S2', linkedSessionId: 'sess-peer-ml', workspaceLabel: 'ws-risk' },
      ],
    };
    const pairwiseOrch = {
      ...multiSessionOrch,
      peerMains: [
        { ...multiSessionOrch.peerMains[0], linkedDebateIds: ['grp_pair_ab', 'grp_pair_bc'] },
        { ...multiSessionOrch.peerMains[1], linkedDebateIds: ['grp_pair_bc'] },
      ],
    };
    const pairwiseMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialActiveDebate: pairwiseDebateA,
        initialRecentDebates: [pairwiseDebateA, pairwiseDebateB],
        initialSessionOrch: pairwiseOrch,
      }),
    );
    const direct45Paths = [...pairwiseMetroHtml.matchAll(/<path[^>]*d="([^"]+)"[^>]*data-route="direct-45"[^>]*data-source-corridor="([^"]+)"[^>]*data-target-hub="([^"]+)"[^>]*data-bend-x="(\d+(?:\.\d+)?)"/g)];
    assert.equal(direct45Paths.length, 4, `Expected exactly 4 real participant edges (2+2), got ${direct45Paths.length}`);
    const edgePairs = new Set(direct45Paths.map(m => `${m[2]}->${m[3]}`));
    assert.ok(edgePairs.has('sess-e2e->group:grp_pair_ab'));
    assert.ok(edgePairs.has('sess-peer-be->group:grp_pair_ab'));
    assert.ok(edgePairs.has('sess-peer-be->group:grp_pair_bc'));
    assert.ok(edgePairs.has('sess-peer-ml->group:grp_pair_bc'));
    assert.equal(edgePairs.has('sess-e2e->group:grp_pair_bc'), false, 'Non-participating corridor must NOT connect to unrelated hub');
    assert.equal(edgePairs.has('sess-peer-ml->group:grp_pair_ab'), false, 'Non-participating corridor must NOT connect to unrelated hub');
    const pairSupGateMatch = /data-kind="supervise-gate"[\s\S]*?<circle cx="(\d+(?:\.\d+)?)"/.exec(pairwiseMetroHtml);
    assert.ok(pairSupGateMatch);
    const pairSupX = Number(pairSupGateMatch[1]);
    for (const m of direct45Paths) {
      const dAttr = m[1];
      const bendX = Number(m[4]);
      const quadCount = (dAttr.match(/\bQ\b/g) || []).length;
      assert.ok(quadCount <= 1, `Direct 45° route must have at most 1 corner (no vertical bus), got ${quadCount} in "${dAttr}"`);
      if (quadCount === 1) {
        assert.ok(bendX >= pairSupX + 54, `Diagonal bendX (${bendX}) must stay clear of supervisor label (supX=${pairSupX})`);
      }
    }

    // Verify 5 completed converged groups: Metro caps at 4 + 1 bottom archive, while Starfield expands all 5 as Stars!
    const fiveConvergedDebates = [
      pairwiseDebateA,
      pairwiseDebateB,
      { ...convergedDebateRecord, id: 'grp_conv_3', topic: '跨仓契约联调三' },
      { ...convergedDebateRecord, id: 'grp_conv_4', topic: '鉴权压测复盘四' },
      { ...convergedDebateRecord, id: 'grp_conv_5', topic: '缓存失效排查五' },
    ];
    const fiveMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialActiveDebate: pairwiseDebateA,
        initialRecentDebates: fiveConvergedDebates,
        initialSessionOrch: pairwiseOrch,
      }),
    );
    const activeHubCountInFive = [...fiveMetroHtml.matchAll(/data-kind="converged-hub"(?![^>]*data-archived="true")/g)].length;
    const archivedHubMatches = [...fiveMetroHtml.matchAll(/data-kind="converged-hub"[^>]*data-archived="true"[\s\S]*?<circle cx="\d+(?:\.\d+)?" cy="(\d+(?:\.\d+)?)"/g)];
    assert.equal(activeHubCountInFive, 4, 'Metro must show at most 4 completed converged hubs');
    assert.equal(archivedHubMatches.length, 1, 'Metro must fold the 5th completed converged hub into 1 archive hub');
    assert.match(fiveMetroHtml, /已归档 汇聚 ×1/);
    const nonArchHubYs = [...fiveMetroHtml.matchAll(/data-kind="converged-hub"(?![^>]*data-archived="true")[\s\S]*?<circle cx="\d+(?:\.\d+)?" cy="(\d+(?:\.\d+)?)" r="14\.5"/g)]
      .map(m => Number(m[1]));
    assert.ok(Number(archivedHubMatches[0][1]) > Math.max(...nonArchHubYs), 'Archived convergence hub must sit at the bottom');

    const fiveSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialActiveDebate: pairwiseDebateA,
        initialRecentDebates: fiveConvergedDebates,
        initialSessionOrch: pairwiseOrch,
      }),
    );
    assert.match(fiveSynHtml, /data-star-count="5"/);
    assert.equal([...fiveSynHtml.matchAll(/data-sun="true"/g)].length, 5, 'Starfield must expand all 5 converged groups into 5 Stars without collapsing');
    assert.doesNotMatch(fiveSynHtml, /已归档 汇聚/);

    // Verify Starfield dual-star layout + shared-session gravitational intersection planet + drilled-in multi-group view
    const pairwiseSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialActiveDebate: pairwiseDebateA,
        initialRecentDebates: [pairwiseDebateA, pairwiseDebateB],
        initialSessionOrch: pairwiseOrch,
      }),
    );
    assert.match(pairwiseSynHtml, /data-star-count="2"/);
    assert.equal([...pairwiseSynHtml.matchAll(/data-sun="true"/g)].length, 2, 'Two converged groups must form 2 distinct Stars');
    assert.equal([...pairwiseSynHtml.matchAll(/data-planet="true"/g)].length, 3, 'Each participating main session must render once as a shared single planet');
    assert.match(pairwiseSynHtml, /data-session-id="sess-peer-be"[^>]*data-shared-stars="2"/);
    const planetSunArcs = [...pairwiseSynHtml.matchAll(/data-tier="planet"[^>]*data-owner-planet="([^"]+)"[^>]*data-target-sun="([^"]+)"/g)];
    assert.equal(planetSunArcs.length, 4, `Expected 4 planet->sun gravitational arcs (2+2), got ${planetSunArcs.length}`);
    const sunCoords = [...pairwiseSynHtml.matchAll(/data-tier="sun"[^>]*style="left:(\d+)px;top:(\d+)px"/g)]
      .map(m => ({ x: Number(m[1]), y: Number(m[2]) }));
    const planetCoords = [...pairwiseSynHtml.matchAll(/data-tier="planet"[^>]*style="left:(\d+)px;top:(\d+)px"/g)]
      .map(m => ({ x: Number(m[1]), y: Number(m[2]) }));
    assert.equal(sunCoords.length, 2);
    assert.equal(planetCoords.length, 3);
    for (let i = 0; i < planetCoords.length; i += 1) {
      for (let j = i + 1; j < planetCoords.length; j += 1) {
        const d = Math.hypot(planetCoords[i].x - planetCoords[j].x, planetCoords[i].y - planetCoords[j].y);
        assert.ok(d >= 120, `Planets must stay separated without overlap (got ${d.toFixed(1)}px)`);
      }
      for (const s of sunCoords) {
        const d = Math.hypot(planetCoords[i].x - s.x, planetCoords[i].y - s.y);
        assert.ok(d >= 110, `Planets must stay separated from stars (got ${d.toFixed(1)}px)`);
      }
    }

    const drilledSharedSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialFocusedDomainId: 'sess-peer-be',
        initialActiveDebate: pairwiseDebateA,
        initialRecentDebates: [pairwiseDebateA, pairwiseDebateB],
        initialSessionOrch: pairwiseOrch,
      }),
    );
    assert.match(drilledSharedSynHtml, /测试多会话主干汇聚功能/);
    assert.match(drilledSharedSynHtml, /仅测试功能，无需做任务/);

    // Verify double-click subagent sidebar opening prioritizes native `subagentchat` right-sidebar tab over `onSubagentJump`!
    const openedResources = [];
    const fallbackJumps = [];
    const mockSessionsForSub = {
      list: {
        getSnapshot: () => ({
          projectionsBySession: {
            'sess-e2e': {
              values: {
                subagentCatalog: [{ id: 'sub-gw-1', mode: 'continuable' }],
              },
            },
          },
        }),
      },
    };
    const openedOk = loadedClientModule.openSubagentInSidebar({
      clientSessionsSvc: mockSessionsForSub,
      clientSidebarRight: {
        openResource(uri, opts) { openedResources.push({ uri, opts }); },
      },
      clientSidebarRightTabs: {
        get: kind => (kind === 'subagentchat' ? { id: '@deepseek-ai/dsh-client-ui-subagent' } : undefined),
      },
      onSubagentJump(id) { fallbackJumps.push(id); },
      fallbackSessionId: 'sess-e2e',
      subagentId: 'sub-gw-1',
      parentSessionId: 'sess-e2e',
    });
    assert.equal(openedOk, true);
    assert.equal(fallbackJumps.length, 0, 'Must NOT hijack to Tasks list when subagentchat tab is available');
    assert.equal(openedResources.length, 1);
    assert.equal(
      openedResources[0].uri,
      'dsh-resource://subagentchat/session/sub-gw-1?parent=sess-e2e&mode=continuable',
    );
    assert.equal(openedResources[0].opts?.kind, 'subagentchat');
    assert.equal(openedResources[0].opts?.preferNewPane, undefined);

    // Verify canonical ordering & sidechat/group sync symmetry when viewing from peer session `sess-peer-be`!
    const peerPerspectiveOrch = {
      main: { id: 'sess-peer-be', title: '订单清算服务', workspaceLabel: 'ws-OrderSvc', isTurnActive: false, turnCount: 5 },
      sidechats: [{ id: 'side-be-1', parentSession: 'sess-peer-be', title: '核查幂等去重表索引', isTurnActive: false, turnCount: 2 }],
      subagents: [{ id: 'sub-be-1', parentSession: 'sess-peer-be', agentPreset: 'verifier', title: '对账回归', isTurnActive: false, turnCount: 2 }],
      peerMains: [
        {
          id: 'sess-e2e',
          title: '重构支付网关',
          workspaceLabel: 'ws-gateway',
          isLive: true,
          isTurnActive: true,
          turnCount: 3,
          linkedDebateIds: ['grp_converged_1'],
          companions: {
            triggers: [],
            sidechats: [{ id: 'side-gw-1', parentSession: 'sess-e2e', title: '核对网关超时', isTurnActive: false, turnCount: 1 }],
            subagents: [{ id: 'sub-gw-1', parentSession: 'sess-e2e', agentPreset: 'explore', title: '扫描重试器', isTurnActive: true, turnCount: 1 }],
            groups: [feLocalGroupSummary],
            supervise: { active: false, lastVerdict: 'IDLE' },
          },
        },
        multiSessionOrch.peerMains[1],
      ],
      events: [],
    };
    const peerPerspectiveMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-peer-be',
        defaultOrchMode: 'metro',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, ...beLocalGroupSummaries],
        initialSessionOrch: peerPerspectiveOrch,
      }),
    );
    assert.ok(
      convMetroHtml.indexOf('[ws-gateway]') < convMetroHtml.indexOf('[ws-OrderSvc]')
      && convMetroHtml.indexOf('[ws-OrderSvc]') < convMetroHtml.indexOf('[ws-risk]'),
    );
    assert.ok(
      peerPerspectiveMetroHtml.indexOf('[ws-gateway]') < peerPerspectiveMetroHtml.indexOf('[ws-OrderSvc]')
      && peerPerspectiveMetroHtml.indexOf('[ws-OrderSvc]') < peerPerspectiveMetroHtml.indexOf('[ws-risk]'),
      'Both participating sessions must see the exact same canonical corridor order',
    );
    assert.match(peerPerspectiveMetroHtml, /\[ws-OrderSvc\] 订单清算服务 · 当前/);
    assert.match(peerPerspectiveMetroHtml, /↖ 核对网关超时/);
    assert.match(peerPerspectiveMetroHtml, /网关熔断阈值会诊/);
    assert.match(peerPerspectiveMetroHtml, /死信队列重试策略/);

    // Verify Synapse Total Star Domain: caption-free colored moon dots + separated `伴生 ×M · 群聊 ×K` counts + rounded-square `data-group-moon="true"`
    const convSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, feLocalGroupSummary],
        initialSessionOrch: multiSessionOrch,
      }),
    );
    assert.match(convSynHtml, /data-sun-earth-moon="true"/);
    assert.match(convSynHtml, /data-sun="true"/);
    assert.match(convSynHtml, /data-planet="true"/);
    assert.match(convSynHtml, /data-moon="true"/);
    assert.match(convSynHtml, /data-group-moon="true"/);
    assert.match(convSynHtml, /dad-syn-moon-dot/);
    assert.match(convSynHtml, /dad-syn-planet-orbit/);
    assert.match(convSynHtml, /dad-syn-lunar-ring/);
    assert.match(convSynHtml, /伴生 ×2 · 群聊 ×1/);
    assert.match(convSynHtml, /伴生 ×4 · 群聊 ×2/);
    assert.match(convSynHtml, /伴生 ×1/);
    assert.doesNotMatch(convSynHtml, /dad-syn-moon-dot[\s\S]*?dad-syn-caption/);

    // Verify Synapse Drilled-in Single-Session Star Domain (`initialFocusedDomainId`): expands full separated captions + `data-group-sat="true"` + `← 返回总星域`
    const drilledSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialFocusedDomainId: 'sess-peer-be',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, feLocalGroupSummary],
        initialSessionOrch: multiSessionOrch,
      }),
    );
    assert.match(drilledSynHtml, /dad-syn-back-btn/);
    assert.match(drilledSynHtml, /← 返回总星域/);
    assert.match(drilledSynHtml, /data-group-sat="true"/);
    assert.match(drilledSynHtml, /侧边对话 · 核查幂等去重表索引/);
    assert.match(drilledSynHtml, /群聊 · 清算对账锁粒度评审/);
    assert.match(drilledSynHtml, /自动推进清算单测/);
    assert.match(drilledSynHtml, /对账回归/);
    assert.match(drilledSynHtml, /独立执行督导/);

    const convGraphHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'graph',
        initialActiveDebate: convergedDebateRecord,
        initialRecentDebates: [convergedDebateRecord, feLocalGroupSummary],
        initialSessionOrch: multiSessionOrch,
      }),
    );
    assert.match(convGraphHtml, /data-orbital="true"/);
    assert.match(convGraphHtml, /data-orbital-tier="sun"/);
    assert.match(convGraphHtml, /dad-wf-orbit-guide/);
    assert.match(convGraphHtml, /dad-wf-cluster-pod/);
    assert.match(convGraphHtml, /data-kind="peer-main"/);
    assert.match(convGraphHtml, /ws-OrderSvc · 订单清算服务/);
    assert.match(convGraphHtml, /侧边对话 · 核查幂等去重表索引/);
    assert.match(convGraphHtml, /群聊 · 网关熔断阈值会诊/);
    assert.match(convGraphHtml, /群聊 · 清算对账锁粒度评审/);
    assert.match(convGraphHtml, /群聊 · 死信队列重试策略/);

    // Verify B4 Neon Tube energized vs dimmed ("通电 vs 熄灯") state hierarchy across Metro & Synapse
    const doneConvergedDebate = {
      ...convergedDebateRecord,
      id: 'grp_conv_done',
      topic: '已小结跨会话复盘',
      phase: 'completed',
      running: false,
      turnCount: 6,
      maxTurns: 6,
    };
    const liveConvergedDebate = {
      ...convergedDebateRecord,
      id: 'grp_conv_live',
      topic: '进行中跨会话联调',
      phase: 'free_debate',
      running: true,
      turnCount: 3,
      maxTurns: 6,
    };
    const idleCurrentOrch = {
      ...multiSessionOrch,
      main: { ...multiSessionOrch.main, isTurnActive: false },
      peerMains: multiSessionOrch.peerMains.map(pm => ({
        ...pm,
        isTurnActive: false,
        linkedDebateIds: ['grp_conv_done', 'grp_conv_live'],
      })),
    };
    const neonMetroHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'metro',
        initialActiveDebate: liveConvergedDebate,
        initialRecentDebates: [liveConvergedDebate, doneConvergedDebate, feLocalGroupSummary],
        initialSessionOrch: idleCurrentOrch,
      }),
    );
    // Current online-idle session trunk must stay solid energized (no broken dashed animation), with white filament
    assert.match(
      neonMetroHtml,
      /class="dad-metro-track"[^>]*data-role="main"[^>]*data-trunk="true"[^>]*data-animated="false"[^>]*data-energized="true"[^>]*data-current-session="true"/,
      'Current idle main trunk must stay solid energized rather than animated dashed',
    );
    assert.match(neonMetroHtml, /class="dad-metro-filament"[^>]*data-role="main"[^>]*data-trunk="true"/);
    // Completed converged hub drops to muted low-power state; running converged hub stays live + energized + filament
    assert.match(
      neonMetroHtml,
      /data-kind="converged-hub"[^>]*data-role="collab"[^>]*data-state="muted"[^>]*>[\s\S]*?已小结跨会话复盘/,
      'Completed converged group hub must drop to muted low-power state',
    );
    assert.match(
      neonMetroHtml,
      /data-kind="converged-hub"[^>]*data-role="collab"[^>]*data-state="live"[^>]*data-energized="true"[^>]*>[\s\S]*?进行中跨会话联调/,
      'Live converged group hub must render energized neon state',
    );
    assert.match(
      neonMetroHtml,
      /class="dad-metro-track"[^>]*data-role="collab"[^>]*data-state="muted"[^>]*data-dashed="true"[^>]*data-target-hub="group:grp_conv_done"/,
      'Completed converged edge must render dashed low-power glass tube',
    );
    assert.match(
      neonMetroHtml,
      /class="dad-metro-track"[^>]*data-role="collab"[^>]*data-state="live"[^>]*data-dashed="false"[^>]*data-animated="true"[^>]*data-energized="true"[^>]*data-target-hub="group:grp_conv_live"/,
      'Running converged edge must render solid animated energized neon tube',
    );

    const neonSynHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultOrchMode: 'synapse',
        initialActiveDebate: liveConvergedDebate,
        initialRecentDebates: [liveConvergedDebate, doneConvergedDebate, feLocalGroupSummary],
        initialSessionOrch: idleCurrentOrch,
      }),
    );
    assert.match(neonSynHtml, /class="dad-syn-filament"/);
    assert.match(neonSynHtml, /data-tier="planet"[^>]*data-current-session="true"[^>]*data-energized="true"/);
    assert.match(neonSynHtml, /data-state="muted"[^>]*data-tier="sun"[^>]*data-sun-id="group:grp_conv_done"/);
    assert.match(neonSynHtml, /data-state="live"[^>]*data-tier="sun"[^>]*data-sun-id="group:grp_conv_live"[^>]*data-energized="true"/);

    // Metro subagent trapezoid loop: working subagent animates & energizes BOTH outbound and return tracks symmetrically;
    // completed subagent keeps solid muted return; errored subagent renders critical dashed return.
    const subStatesOrch = {
      main: { id: 'sess-sub-loop', title: '子代理流线验证', isTurnActive: true, turnCount: 2, recentTools: ['run_code'] },
      sidechats: [],
      subagents: [
        { id: 'sub-live-1', parentSession: 'sess-sub-loop', agentPreset: 'research', title: '运行中子代理', isTurnActive: true, turnCount: 1 },
        { id: 'sub-done-2', parentSession: 'sess-sub-loop', agentPreset: 'coder', title: '已完成子代理', isTurnActive: false, turnCount: 2, lastEndReason: 'normal' },
        { id: 'sub-err-3', parentSession: 'sess-sub-loop', agentPreset: 'tester', title: '异常子代理', isTurnActive: false, turnCount: 1, lastEndReason: 'error' },
      ],
      peerMains: [],
      canonicalMainSessions: [],
      events: [],
    };
    const subLoopHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-sub-loop',
        defaultOrchMode: 'metro',
        initialRecentDebates: [],
        initialSessionOrch: subStatesOrch,
      }),
    );
    assert.match(
      subLoopHtml,
      /class="dad-metro-track"[^>]*data-role="subagent"[^>]*data-state="live"[^>]*data-dashed="false"[^>]*data-animated="true"[^>]*data-energized="true"[^>]*data-sub-segment="outbound"/,
      'Running subagent outbound track must be animated and energized',
    );
    assert.match(
      subLoopHtml,
      /class="dad-metro-track"[^>]*data-role="subagent"[^>]*data-state="live"[^>]*data-dashed="false"[^>]*data-animated="true"[^>]*data-energized="true"[^>]*data-sub-segment="return"/,
      'Running subagent right-side return track must be symmetrically animated and energized',
    );
    const liveSubFilaments = subLoopHtml.match(/class="dad-metro-filament"[^>]*data-role="subagent"[^>]*data-state="live"[^>]*data-animated="true"/g) || [];
    assert.equal(liveSubFilaments.length, 2, 'Running subagent must render neon filaments on both outbound and return segments');
    assert.match(
      subLoopHtml,
      /class="dad-metro-track"[^>]*data-role="subagent"[^>]*data-state="muted"[^>]*data-dashed="false"[^>]*data-animated="false"[^>]*data-sub-segment="return"/,
      'Completed subagent return track must remain solid muted',
    );
    assert.match(
      subLoopHtml,
      /class="dad-metro-track"[^>]*data-role="subagent"[^>]*data-state="critical"[^>]*data-dashed="true"[^>]*data-animated="false"[^>]*data-sub-segment="return"/,
      'Errored subagent return track must render critical dashed line',
    );

    const stagesCss = await readFile(path.join(pkgRoot, 'src', 'styles-stages.css'), 'utf8');
    assert.match(stagesCss, /\.dad-metro-track\[data-animated="true"\][\s\S]*?stroke-dasharray:\s*5 4;/);
    assert.match(stagesCss, /\.dad-metro-filament\[data-animated="true"\][\s\S]*?stroke-dasharray:\s*5 4;/);
    assert.match(stagesCss, /\.dad-syn-arc\[data-animated="true"\][\s\S]*?stroke-dasharray:\s*5 4;/);
  } finally {
    await rm(tmpCwd, { recursive: true, force: true });
  }
});
