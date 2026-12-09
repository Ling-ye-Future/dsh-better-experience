import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DebateEngine } from '../src/debate-engine.js';
import {
  inspectGitDiff,
  inspectProcessList,
  parseSafeProcessRows,
  resolveSafeWorkspacePath,
} from '../src/evidence.js';
import { createHostRuntime, LiveSseHub } from '../src/host.js';
import {
  appendAuditRecord,
  appendLedgerEntry,
  consumePendingHandoffsForSession,
  enqueuePendingHandoff,
  mayHavePendingHandoffs,
  readAuditRecords,
  readGlobalSettings,
  readLedgerEntries,
  readPendingHandoffs,
  removePendingHandoff,
  saveGlobalSettings,
} from '../src/storage.js';
import { SupervisorEngine } from '../src/supervisor-engine.js';

const execFileAsync = promisify(execFile);
const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(pkgRoot, 'package.json'));

test('DebateEngine uses resolveSessionCwdWithColdFallback safely, prevents unhandled rejections on detached runs, and bounds patrolRecords', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-deb-global-'));
  const cwdA = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-deb-a-'));
  const cwdB = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-deb-b-'));
  await writeFile(path.join(cwdB, 'linked-note.txt'), 'LINKED_EVIDENCE_OK\n', 'utf8');

  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Detached background failure must NOT trigger unhandledRejection, while awaiting completion still rejects
    const errorEvents = [];
    const failingCtx = {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      llm: {
        async *stream() {
          throw new Error('Synthetic LLM outage');
        },
      },
    };
    const failEngine = new DebateEngine({
      ctx: failingCtx,
      globalDir,
      onEvent: (_sid, ev) => {
        if (ev.type === 'debate/error') errorEvents.push(ev);
      },
    });

    const detached = await failEngine.startDebate({
      sessionId: 'sess-detached-fail',
      cwd: cwdA,
      mode: 'tasks',
      topic: 'detached failure test',
      agentTasks: [{ name: 'A', task: 'check' }],
      maxTurns: 1,
      enableEvidence: false,
    });
    // Intentionally do NOT await detached.completion! Wait for lifecycle to settle.
    await new Promise(r => setTimeout(r, 80));
    assert.equal(detached.record.phase, 'error');
    assert.match(detached.record.lastError, /Synthetic LLM outage/);
    assert.equal(errorEvents.length, 1);
    assert.equal(unhandled.length, 0, 'Detached failed debate must not trigger unhandledRejection');

    // Explicit await on completion still rejects cleanly
    const awaited = await failEngine.startDebate({
      sessionId: 'sess-awaited-fail',
      cwd: cwdA,
      mode: 'tasks',
      topic: 'awaited failure test',
      agentTasks: [{ name: 'A', task: 'check' }],
      maxTurns: 1,
      enableEvidence: false,
    });
    await assert.rejects(() => awaited.completion, /Synthetic LLM outage/);

    // 2. Linked session evidence planning resolves cold cwd via resolveSessionCwdWithColdFallback (no ReferenceError)
    const evidenceCtx = {
      sessions: { get: () => null },
      workspaceRegistry: {
        list: () => [{ path: cwdB, sessions: ['sess-linked-cold'] }],
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      llm: {
        async *stream({ system }) {
          if (system.includes('只读取证规划器')) {
            yield { delta: '{"queries":[{"kind":"read","path":"linked-note.txt","startLine":1,"endLine":5}]}' };
            return;
          }
          if (system.includes('极简群小结')) {
            yield { delta: '{"recommendedDirection":"ok","preservedDissent":[]}' };
            return;
          }
          yield { delta: '已核对 [Verified: linked-note.txt#L1-L1]' };
        },
      },
    };
    const evEngine = new DebateEngine({ ctx: evidenceCtx, globalDir });
    const linkedRun = await evEngine.startDebate({
      sessionId: 'sess-main-ev',
      cwd: cwdA,
      mode: 'tasks',
      topic: 'linked session evidence fallback',
      agentTasks: [{ name: 'Peer', task: 'inspect note', linkedSessionId: 'sess-linked-cold' }],
      maxTurns: 1,
      enableEvidence: true,
    });
    const linkedDone = await linkedRun.completion;
    assert.equal(linkedDone.phase, 'completed');
    assert.ok(linkedDone.messages.some(m => m.evidence?.some(e => e.path === 'linked-note.txt')));

    // 3. patrolRecords Map is bounded via setBoundedMap (<= 256)
    const boundEngine = new DebateEngine({ ctx: evidenceCtx, globalDir });
    for (let i = 0; i < 270; i += 1) {
      await boundEngine.startDebate({
        sessionId: `sess-bound-${i}`,
        cwd: '',
        mode: 'tasks',
        agentTasks: [{ name: 'Bot', task: `goal-${i}` }],
        patrol: { enabled: true, trigger: 'turn_end', maxRuns: 2 },
        runImmediately: false,
        enableEvidence: false,
      });
    }
    assert.equal(boundEngine.patrolRecords.size, 256);

    failEngine.disposeAll();
    evEngine.disposeAll();
    boundEngine.disposeAll();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwdA, { recursive: true, force: true });
    await rm(cwdB, { recursive: true, force: true });
  }
});

test('Evidence sandbox blocks symlink-to-sensitive targets, validates git diff targetPaths, and sanitizes process_list output', async () => {
  const rootParent = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-ev-'));
  const cwd = path.join(rootParent, 'repo');
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, '.env'), 'SECRET=topsecret\n', 'utf8');
  await writeFile(path.join(cwd, 'safe.txt'), 'v1\n', 'utf8');

  try {
    // 1. Symlink pointing to .env inside workspace must be blocked AFTER realpath
    let symlinkCreated = false;
    try {
      await symlink(path.join(cwd, '.env'), path.join(cwd, 'harmless-link.txt'));
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks.
    }
    if (symlinkCreated) {
      const symRes = await resolveSafeWorkspacePath(cwd, 'harmless-link.txt');
      assert.equal(symRes.ok, false);
      assert.equal(symRes.error, 'sensitive-file-blocked');
    }

    // 2. inspectGitDiff validates LLM-supplied targetPaths
    await execFileAsync('git', ['init'], { cwd, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd, windowsHide: true });
    await execFileAsync('git', ['add', 'safe.txt'], { cwd, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd, windowsHide: true });
    await writeFile(path.join(cwd, 'safe.txt'), 'v2\n', 'utf8');

    const blockedDiff = await inspectGitDiff(cwd, { targetPaths: ['../outside.txt', '.env'] });
    assert.equal(blockedDiff.ok, false);
    assert.match(blockedDiff.error, /path-traversal-blocked|sensitive-file-blocked/);

    const mixedDiff = await inspectGitDiff(cwd, { targetPaths: ['../outside.txt', '.env', 'safe.txt'] });
    assert.equal(mixedDiff.ok, true);
    assert.match(mixedDiff.content, /v2/);
    assert.doesNotMatch(mixedDiff.content, /topsecret/);

    // 3. inspectProcessList filter sanitization & safe field extraction (no CLI secrets)
    const badFilterNewline = await inspectProcessList({ filter: 'node\nwhoami' });
    assert.equal(badFilterNewline.ok, false);
    assert.equal(badFilterNewline.error, 'invalid-process-filter');

    const badFilterSymbols = await inspectProcessList({ filter: '$$$;;;' });
    assert.equal(badFilterSymbols.ok, false);
    assert.equal(badFilterSymbols.error, 'invalid-process-filter');

    const unixRows = parseSafeProcessRows(
      '1234 Sl 01:20 /usr/bin/python3 --api-key=mock-credential-123\n5678 R 00:05 node server.js --token=mock-tok\n',
      false,
    );
    assert.deepEqual(unixRows, [
      { pid: '1234', name: 'python3', status: 'Sl' },
      { pid: '5678', name: 'node', status: 'R' },
    ]);

    const winRows = parseSafeProcessRows(
      '"node.exe","4321","Console","1","45,000 K"\r\n"python.exe","8765","Console","1","80,000 K"\r\n',
      true,
    );
    assert.deepEqual(winRows, [
      { pid: '4321', name: 'node.exe', status: 'running' },
      { pid: '8765', name: 'python.exe', status: 'running' },
    ]);
  } finally {
    await rm(rootParent, { recursive: true, force: true });
  }
});

test('Storage serializes concurrent read-modify-write paths and invalidates mayHavePendingHandoffs cache on external disk changes', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-st-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-st-ws-'));

  try {
    // 1. Concurrent saveGlobalSettings preserves disjoint updates
    await Promise.all([
      saveGlobalSettings({ roleBindings: { skeptic: { provider: 'p1', model: 'm1' } } }, { globalDir }),
      saveGlobalSettings({ roleBindings: { innovator: { provider: 'p2', model: 'm2' } } }, { globalDir }),
      saveGlobalSettings({ supervisorDefaults: { stepAuditInterval: 9 } }, { globalDir }),
    ]);
    const finalSettings = await readGlobalSettings({ globalDir });
    assert.deepEqual(finalSettings.roleBindings.skeptic, { provider: 'p1', model: 'm1' });
    assert.deepEqual(finalSettings.roleBindings.innovator, { provider: 'p2', model: 'm2' });
    assert.equal(finalSettings.supervisorDefaults.stepAuditInterval, 9);

    // 2. Concurrent pending handoffs enqueue / remove / consume never drop updates
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => enqueuePendingHandoff({
        targetSessionId: `sess-q-${idx % 2}`,
        debateId: `deb-${idx}`,
        prompt: `prompt-${idx}`,
      }, { globalDir })),
    );
    const queuedAll = await readPendingHandoffs({ globalDir });
    assert.equal(queuedAll.length, 8);

    const [consumed0, removedOne] = await Promise.all([
      consumePendingHandoffsForSession('sess-q-0', { globalDir }),
      removePendingHandoff({ targetSessionId: 'sess-q-1', debateId: 'deb-1' }, { globalDir }),
    ]);
    assert.equal(consumed0.length, 4);
    assert.equal(removedOne, true);
    const remaining = await readPendingHandoffs({ globalDir });
    assert.equal(remaining.length, 3);

    // 3. mayHavePendingHandoffs invalidates stale in-memory cache when file changes externally on disk
    assert.equal(mayHavePendingHandoffs('sess-external', { globalDir }), false);
    const pendingPath = path.join(globalDir, 'pending-handoffs.json');
    await writeFile(
      pendingPath,
      JSON.stringify({
        version: 1,
        items: [{ id: 'ph_ext_1', targetSessionId: 'sess-external', debateId: 'd1', prompt: 'run external' }],
      }, null, 2),
      'utf8',
    );
    assert.equal(mayHavePendingHandoffs('sess-external', { globalDir }), true);
    const reloadedPending = await readPendingHandoffs({ globalDir });
    assert.equal(reloadedPending.length, 1);
    assert.equal(reloadedPending[0].targetSessionId, 'sess-external');

    // 4. Concurrent appendAuditRecord & appendLedgerEntry keep all records & valid EXPERIMENTS.md
    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => appendAuditRecord(cwd, 'sess-conc', { verdict: 'PASS', summary: `audit-${i}` })),
      ...Array.from({ length: 6 }, (_, i) => appendLedgerEntry(cwd, { turn: i + 1, hypothesisOrChange: `step-${i}`, metrics: `ok-${i}` })),
    ]);
    const audits = await readAuditRecords(cwd, 'sess-conc', 20);
    assert.equal(audits.length, 6);
    const ledger = await readLedgerEntries(cwd, 20);
    assert.equal(ledger.length, 6);
    const md = await readFile(path.join(cwd, '.agents', 'debate', 'ledger', 'EXPERIMENTS.md'), 'utf8');
    for (let i = 0; i < 6; i += 1) {
      assert.match(md, new RegExp(`step-${i}`));
    }
  } finally {
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('SupervisorEngine serializes handleSessionEvent per sessionId and queues urgent immutable audits without overlapping st.auditing', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-sup-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-sup-ws-'));

  let inFlightLlm = 0;
  let maxConcurrentLlm = 0;
  let releaseFirstAudit;
  const firstAuditStarted = new Promise(resolve => { releaseFirstAudit = resolve; });
  let unblockFirstAudit;
  const firstAuditGate = new Promise(resolve => { unblockFirstAudit = resolve; });
  let llmCallCount = 0;

  const mockCtx = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream() {
        llmCallCount += 1;
        inFlightLlm += 1;
        maxConcurrentLlm = Math.max(maxConcurrentLlm, inFlightLlm);
        try {
          if (llmCallCount === 1) {
            releaseFirstAudit();
            await firstAuditGate;
          }
          yield { delta: '{"verdict":"PASS","guardrailsTriggered":[],"summary":"ok"}' };
        } finally {
          inFlightLlm -= 1;
        }
      },
    },
  };

  const audits = [];
  const engine = new SupervisorEngine({
    ctx: mockCtx,
    globalDir,
    readDefaultStepAuditInterval: () => 5,
    resolveSessionCwd: async () => cwd,
    onEvent: (_sid, ev) => {
      if (ev.type === 'supervise/audit') audits.push(ev.audit);
    },
  });

  try {
    await engine.setSupervisionActive('sess-race', true, {
      cwd,
      contractPatch: {
        objective: 'Protect eval.py',
        immutablePaths: ['eval.py'],
        allowedPaths: ['src/'],
      },
    });

    // 1. Urgent immutable hit during active audit must NOT bypass st.auditing; it queues and runs cleanly after
    const firstPromise = engine.auditNow('sess-race', { cwd, trigger: 'manual' });
    await firstAuditStarted;

    // Trigger urgent audit while first is still inside LLM call
    const urgentRet = await engine.auditNow('sess-race', {
      cwd,
      trigger: 'immutable-path-guard',
      urgentImmutableHits: ['eval.py'],
    });
    assert.equal(urgentRet, null, 'Urgent audit during active audit returns lastAudit instead of overlapping');
    assert.equal(maxConcurrentLlm, 1, 'Audits must never overlap concurrently');

    unblockFirstAudit();
    await firstPromise;

    // Wait for queued urgent audit triggered in finally to complete
    const deadline = Date.now() + 2000;
    while (audits.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(maxConcurrentLlm, 1, 'Queued urgent audit must execute strictly after first audit finishes');
    assert.equal(audits.length, 2);
    assert.equal(audits[1].verdict, 'CRITICAL');
    assert.equal(audits[1].trigger, 'immutable-path-guard');

    // 2. Rapid synchronous turn/start -> tool/call -> turn/end events serialize on st.turnBuffer
    const session = { header: { id: 'sess-race', cwd } };
    const p1 = engine.handleSessionEvent(session, { type: 'turn/start', data: { turn: 9 } });
    const p2 = engine.handleSessionEvent(session, { type: 'tool/call', data: { name: 'edit_file', args: { path: 'outside/foo.js' } } });
    const p3 = engine.handleSessionEvent(session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'stop' } } });
    await Promise.all([p1, p2, p3]);

    const lastAudit = audits[audits.length - 1];
    assert.equal(lastAudit.trigger, 'turn-end');
    assert.equal(lastAudit.verdict, 'WARN');
    assert.ok(lastAudit.summary.includes('outside/foo.js'));
  } finally {
    engine.disposeAll();
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('LiveSseHub cleans up heartbeat timer & listeners on write error, and host-runtime bounds/clears pendingColdDiscoverySessions', async () => {
  const hub = new LiveSseHub({ heartbeatMs: 25 });
  const req = new EventEmitter();
  const res = new EventEmitter();
  let failWrite = false;
  let writes = 0;
  let closeCalled = 0;
  res.writeHead = () => {};
  res.write = () => {
    writes += 1;
    if (failWrite) throw new Error('EPIPE');
  };
  res.end = () => {};

  hub.attach(req, res, {
    sessionId: 'sess-sse-leak',
    initialFrames: ['data: {"type":"connected"}\n\n'],
    onClose: () => { closeCalled += 1; },
  });
  assert.equal(hub.hasSubscribers('sess-sse-leak'), true);
  assert.equal(req.listenerCount('close'), 1);
  assert.equal(res.listenerCount('close'), 1);
  assert.equal(res.listenerCount('error'), 1);

  failWrite = true;
  hub.publish('sess-sse-leak', { type: 'ping' });
  assert.equal(hub.hasSubscribers('sess-sse-leak'), false);
  assert.equal(hub.clientsBySession.size, 0);
  assert.equal(closeCalled, 1);
  assert.equal(req.listenerCount('close'), 0);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('error'), 0);

  const writesAfterFailure = writes;
  await new Promise(r => setTimeout(r, 70));
  assert.equal(writes, writesAfterFailure, 'Heartbeat timer must be cleared after write failure');

  // Host runtime bounds pendingColdDiscoverySessions and clears it in disposeAll()
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-p1-rt-'));
  const runtime = createHostRuntime({ sessions: { get: () => null } }, { globalDir });
  try {
    for (let i = 0; i < 270; i += 1) {
      await runtime.buildSessionOrchestration(`sess-cold-${i}`, {
        recentDebates: [],
        skipColdDiscovery: true,
      });
    }
    assert.equal(runtime.hasPendingColdDiscovery('sess-cold-0'), false, 'Oldest pending cold discovery session should be evicted');
    assert.equal(runtime.hasPendingColdDiscovery('sess-cold-269'), true);
    runtime.disposeAll();
    assert.equal(runtime.hasPendingColdDiscovery('sess-cold-269'), false, 'disposeAll must clear pendingColdDiscoverySessions');
  } finally {
    runtime.disposeAll();
    await rm(globalDir, { recursive: true, force: true });
  }
});

test('Client workbench tab forwards tabProps.tab.subTab deep-link and listens to dsh-better-automation:navigate CustomEvent', async () => {
  const clientCode = await readFile(path.join(pkgRoot, 'lib', 'client.js'), 'utf8');
  const panelCode = await readFile(path.join(pkgRoot, 'lib', 'client.panel.js'), 'utf8');
  assert.match(panelCode, /dsh-better-automation:navigate/);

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
  const clientRequire = Object.assign(modName => requireFromRoot(modName), {
    async: Object.assign(async spec => loadChunkSync(spec), { getSync: loadChunkSync }),
  });
  const sandbox = {
    window: {
      location: { href: 'http://127.0.0.1:4321/' },
      addEventListener() {},
      removeEventListener() {},
      __ModuleLoader__: {
        load(spec) {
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

  let registeredSidebarTab = null;
  loadedClientModule.apply({
    effect(fn) { fn(); },
    locale: {
      register() { return () => {}; },
      bind: () => (k => k),
    },
    slots: {
      inject(_name, cb) { cb(); },
      register() {},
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

  assert.ok(registeredSidebarTab);
  const deepLinkedEl = registeredSidebarTab.component({
    scope: { sessionId: 'sess-deep-1' },
    tab: { type: 'agents-debate:workbench', subTab: 'supervise' },
  });
  const html = renderToStaticMarkup(deepLinkedEl);
  assert.match(html, /aria-label="督导模型"|supervisorModelLabel|dad-sup-drawer-toggle/);
});
