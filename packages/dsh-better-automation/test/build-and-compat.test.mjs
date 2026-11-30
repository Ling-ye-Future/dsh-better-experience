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
  assert.match(clientCode, /\.dad-select\s*\{\s*background:\s*var\(--dsw-alias-bg-layer-1\)/);
  assert.match(clientCode, /body\[data-ds-dark-theme\].*\.dad-select\s*\{\s*color-scheme:\s*dark/);
  assert.match(clientCode, /\.dad-select option,\s*\.dad-select optgroup/);
  let loadedClientModule = null;
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:4321/' },
      __ModuleLoader__: {
        load(spec) {
          assert.equal(spec.id, '@local/dsh-better-automation');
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

  // Verify standalone capsule renders alarm clock icon with "更好的自动化" tooltip and yields cleanly when Suite Composer Hub is active
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(loadedClientModule.SuperviseCapsuleControl, {
      sessionId: 'sess-e2e',
      openWorkbench: () => {},
      useProjection: () => ({ active: true }),
    }),
  );
  assert.match(standaloneHtml, /dad-capsule-btn/);
  assert.match(standaloneHtml, /title="更好的自动化"/);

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
    ]);
    const sessionListeners = [];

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
    assert.ok(registeredCommands.has('debate'));
    assert.ok(registeredCommands.has('supervise'));
    assert.ok(registeredRoutes.has('/agents-debate/api/rpc'));
    assert.ok(registeredRoutes.has('/agents-debate/api/stream'));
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
    assert.match(defaultPanelHtml, /title="角色与模型预设"/);
    assert.match(defaultPanelHtml, /dad-orch-shell/);
    assert.match(defaultPanelHtml, /dad-wf-shell/);
    assert.match(defaultPanelHtml, /dad-wf-edges/);
    assert.match(defaultPanelHtml, /dad-wf-node/);
    assert.match(defaultPanelHtml, />流图</);
    assert.match(defaultPanelHtml, />列表</);
    assert.match(defaultPanelHtml, /主对话/);
    assert.match(defaultPanelHtml, /独立执行督导/);
    assert.match(defaultPanelHtml, />事件流</);

    // Verify "协作" tab hosts pure multi-agent setup ("自由分工 | 预设阵容") without single-agent Patrol clutter
    const collabHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'debate',
      }),
    );
    assert.match(collabHtml, />自由分工</);
    assert.match(collabHtml, />预设阵容</);
    assert.match(collabHtml, /交锋步数上限/);
    assert.doesNotMatch(collabHtml, />定时巡检</);
    assert.doesNotMatch(collabHtml, /科研群聊与督导/);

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
        initialCustomNodePos: { 'v:main:hub': { x: 48, y: 164 } },
      }),
    );
    assert.match(draggedOrchHtml, /left:48px;top:164px/);
    assert.match(draggedOrchHtml, />重排</);
    assert.match(draggedOrchHtml, /dad-wf-node-open/);

    const negOrchHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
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
    assert.match(autoLiveHtml, /dad-msg-folded">首轮核对日志与待办</);
    assert.match(autoLiveHtml, /dad-msg-folded">次轮继续跟进冒烟状态</);
    assert.match(autoLiveHtml, /dad-msg-text">末轮展开显示完整结论与建议</);
    assert.doesNotMatch(autoLiveHtml, /── 第 1 次自动推进/);
    assert.doesNotMatch(autoLiveHtml, /已完成核查/);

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

    const orchListHtml = renderToStaticMarkup(
      React.createElement(loadedClientModule.DebateWorkbenchPanel, {
        sessionId: 'sess-e2e',
        defaultSubTab: 'orchestrate',
        defaultOrchMode: 'list',
      }),
    );
    assert.match(orchListHtml, /上游触发/);
    assert.match(orchListHtml, /会话枢纽/);
    assert.match(orchListHtml, /协作与督导/);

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
              text: '### 核心方案\n建议采用 **原子写入队列** 保护 `writeAtomicText` [Hypothesis] [Stance-Shift: 采纳边界回退]\n```js\nawait writeAtomicText(filePath, content);\n```',
              createdAt: '2026-11-29T12:00:00Z',
            },
          ],
        },
      }),
    );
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
    const unexpectedHex = (clientCode.match(/#[0-9a-f]{6}/gi) || []).filter(
      h => !allowedDotHex.has(h.toLowerCase()),
    );
    assert.deepEqual(unexpectedHex, []);
    assert.doesNotMatch(clientCode, /\.dad-btn-quiet|\.dad-scroll|\.dad-sec-title|\.dad-left-accent/);

    // Run `/debate handoff` and verify main session agent receives structured handoff execution prompt
    const handoffRes = await registeredCommands.get('debate').handler({
      agent: mockAgent,
      rawInput: 'handoff',
    });
    assert.equal(handoffRes.kind, 'success');
    assert.equal(steered.length, 1);
    assert.match(steered[0].content[0].text, /<debate_execution_handoff/);

    // Emit subagent event and verify `/agents-debate/api/rpc` `overview` returns full-link sessionOrchestration
    for (const fn of sessionListeners) {
      fn(sessionMap.get('sub-exp-1'), { type: 'turn/start', data: { turn: 1 } });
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
    assert.equal(overviewJson.sessionOrchestration?.subagents?.length, 1);
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.id, 'sub-exp-1');
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.agentPreset, 'explore');
    assert.equal(overviewJson.sessionOrchestration?.subagents?.[0]?.isTurnActive, true);
    assert.ok(overviewJson.sessionOrchestration?.events?.some(e => e.kind === 'handoff'));
    assert.ok(overviewJson.sessionOrchestration?.events?.some(e => e.kind === 'subagent-start'));
  } finally {
    await rm(tmpCwd, { recursive: true, force: true });
  }
});
