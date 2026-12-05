import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { tailExperimentLog } from '../src/evidence.js';
import { createHostRuntime, LiveSseHub } from '../src/host.js';
import { SessionLineageTracker } from '../src/host-session-projection.js';
import { DebateEngine } from '../src/debate-engine.js';
import { formatDebateMarkdown, readPendingHandoffs } from '../src/storage.js';
import {
  MAX_PENDING_PROMPT_WARNINGS,
  MAX_TURN_COMMANDS_RUN,
  MAX_TURN_TOUCHED_PATHS,
  SupervisorEngine,
} from '../src/supervisor-engine.js';

test('tailExperimentLog reads only the tail 64 KiB of a large log file and handles non-files cleanly', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-tail-64k-'));
  try {
    await mkdir(path.join(cwd, 'logs'), { recursive: true });
    // Build a >256 KiB log file with distinct markers at head vs tail.
    const headMarker = 'HEAD_MARKER_SHOULD_NOT_BE_READ\n';
    const fillerLine = `${'x'.repeat(120)}\n`;
    const filler = fillerLine.repeat(2400); // ~290 KiB
    const tailLines = [
      'TAIL_EPOCH_998 loss=0.112',
      'TAIL_EPOCH_999 loss=0.098',
      'TAIL_EPOCH_1000 val_acc=99.1%',
    ].join('\n');
    await writeFile(path.join(cwd, 'logs', 'huge.log'), `${headMarker}${filler}${tailLines}\n`, 'utf8');

    const res = await tailExperimentLog(cwd, { path: 'logs/huge.log', tailLines: 20 });
    assert.equal(res.ok, true);
    assert.match(res.content, /TAIL_EPOCH_1000 val_acc=99\.1%/);
    assert.doesNotMatch(res.content, /HEAD_MARKER_SHOULD_NOT_BE_READ/);

    // Verify we read at most 64 KiB (not all 2400+ lines of the file)
    const maxLineNo = Math.max(
      ...[...res.content.matchAll(/^L(\d+):/gm)].map(m => Number(m[1])),
    );
    assert.ok(maxLineNo > 0 && maxLineNo < 700, `Expected line numbering within 64 KiB tail window, got L${maxLineNo}`);

    const dirRes = await tailExperimentLog(cwd, { path: 'logs' });
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.error, 'not-a-file');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('LiveSseHub short-circuits publish before JSON.stringify when zero subscribers exist and prunes broken sockets', async () => {
  const hub = new LiveSseHub();
  assert.equal(hub.hasSubscribers('sess-a'), false);

  let serializedCount = 0;
  const trackedPayload = {
    type: 'test/event',
    toJSON() {
      serializedCount += 1;
      return { type: 'test/event' };
    },
  };

  // Zero subscribers -> must NOT invoke JSON.stringify / toJSON
  hub.publish('sess-a', { data: trackedPayload });
  assert.equal(serializedCount, 0);

  // Subscribe a healthy client on sess-a -> must serialize and write once
  const framesA = [];
  const unsubA = hub.subscribe('sess-a', {
    write(chunk) { framesA.push(chunk); },
    end() {},
  });
  assert.equal(hub.hasSubscribers('sess-a'), true);
  assert.equal(hub.hasSubscribers('sess-b'), false);

  hub.publish('sess-b', { data: trackedPayload });
  assert.equal(serializedCount, 0);

  hub.publish('sess-a', { data: trackedPayload });
  assert.equal(serializedCount, 1);
  assert.equal(framesA.length, 1);

  // Wildcard subscriber matches any session without double-writing to '*'
  const wildFrames = [];
  const unsubWild = hub.subscribe('*', {
    write(chunk) { wildFrames.push(chunk); },
    end() {},
  });
  assert.equal(hub.hasSubscribers('sess-b'), true);
  hub.publish('*', { type: 'ping' });
  assert.equal(wildFrames.length, 1);
  unsubWild();
  unsubA();
  assert.equal(hub.clientsBySession.size, 0);

  // Broken writer must be evicted AND empty Set deleted from clientsBySession
  hub.subscribe('sess-broken', {
    write() { throw new Error('EPIPE'); },
    end() {},
  });
  assert.equal(hub.hasSubscribers('sess-broken'), true);
  hub.publish('sess-broken', { type: 'boom' });
  assert.equal(hub.hasSubscribers('sess-broken'), false);
  assert.equal(hub.clientsBySession.has('sess-broken'), false);
});

test('Host runtime skips orchestration rebuild on zero SSE subscribers in publishOrchestrationCluster', async () => {
  let coldListCalls = 0;
  const mockCtx = {
    sessions: {
      get: () => null,
      values: () => [],
      list: async () => {
        coldListCalls += 1;
        return [];
      },
    },
  };
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-host-sse-'));
  const runtime = createHostRuntime(mockCtx, { globalDir });
  try {
    assert.equal(runtime.sseHub.hasSubscribers('sess-idle'), false);
    await runtime.publishOrchestrationCluster('sess-idle');
    assert.equal(coldListCalls, 0);
  } finally {
    runtime.clearClusterRefreshTimers();
    runtime.debateEngine.disposeAll();
    runtime.supervisorEngine.disposeAll();
    runtime.sseHub.closeAll();
    await rm(globalDir, { recursive: true, force: true });
  }
});

test('SupervisorEngine caps turnBuffer touchedPaths, commandsRun, and pendingPromptWarnings', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-sup-cap-'));
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-sup-cap-global-'));
  let activeCwd = '';
  const engine = new SupervisorEngine({
    ctx: {},
    globalDir,
    readDefaultStepAuditInterval: () => 20,
    resolveSessionCwd: async () => activeCwd,
  });

  try {
    const sid = 'sess-cap';
    await engine.setSupervisionActive(sid, true, {
      cwd,
      contractPatch: {
        objective: 'Keep bounds strict',
        allowedPaths: ['src/allowed/'],
        immutablePaths: [],
      },
    });
    const sessionNoCwd = { header: { id: sid, cwd: '' } };
    await engine.handleSessionEvent(sessionNoCwd, { type: 'turn/start', data: { turn: 1 } });

    const totalCalls = 100;
    for (let i = 0; i < totalCalls; i += 1) {
      await engine.handleSessionEvent(sessionNoCwd, {
        type: 'tool/call',
        data: {
          name: 'edit_and_run',
          args: {
            path: `src/allowed/file_${i}.js`,
            command: `node run_step_${i}.js`,
          },
        },
      });
    }

    const st = engine.sessions.get(sid);
    while (st.auditing) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(st.turnBuffer.touchedPaths.size, MAX_TURN_TOUCHED_PATHS);
    assert.equal(st.turnBuffer.commandsRun.length, MAX_TURN_COMMANDS_RUN);
    // Retains the most recent entries
    assert.equal(st.turnBuffer.touchedPaths.has(`src/allowed/file_${totalCalls - 1}.js`), true);
    assert.equal(st.turnBuffer.touchedPaths.has('src/allowed/file_0.js'), false);
    assert.equal(st.turnBuffer.commandsRun[st.turnBuffer.commandsRun.length - 1], `node run_step_${totalCalls - 1}.js`);

    // Trigger > MAX_PENDING_PROMPT_WARNINGS deterministic WARN audits via out-of-scope touched path
    activeCwd = cwd;
    const session = { header: { id: sid, cwd } };
    await engine.handleSessionEvent(session, { type: 'turn/start', data: { turn: 2 } });
    await engine.handleSessionEvent(session, {
      type: 'tool/call',
      data: { name: 'edit_file', args: { path: 'outside/violation.js' } },
    });
    for (let i = 0; i < MAX_PENDING_PROMPT_WARNINGS + 10; i += 1) {
      const audit = await engine.auditNow(sid, { cwd, trigger: 'manual' });
      assert.equal(audit.verdict, 'WARN');
    }

    assert.equal(st.pendingPromptWarnings.length, MAX_PENDING_PROMPT_WARNINGS);
    const consumed = engine.consumePromptWarnings(sid);
    assert.equal(consumed.length, MAX_PENDING_PROMPT_WARNINGS);
    assert.equal(st.pendingPromptWarnings.length, 0);
  } finally {
    engine.disposeAll();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('DebateEngine emits incremental delta on debate/stream and deduplicates Round 1 text without breaking markdown export', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-debate-delta-'));
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-debate-delta-global-'));
  const streamEvents = [];

  const mockCtx = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ system }) {
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries":[]}' };
          return;
        }
        if (system.includes('物理盲审隔离锁') || system.includes('核查方案')) {
          yield { delta: 'PART_ONE_' };
          await new Promise(r => setTimeout(r, 105));
          yield { delta: 'PART_TWO_' };
          await new Promise(r => setTimeout(r, 105));
          yield { delta: 'PART_THREE' };
          return;
        }
        if (system.includes('终局收敛') || system.includes('群小结')) {
          yield { delta: '{"consensus":["达成一致"],"actionPlan":["落地优化"]}' };
          return;
        }
        yield { delta: '{"action":"converge","reason":"done"}' };
      },
    },
  };

  const engine = new DebateEngine({
    ctx: mockCtx,
    globalDir,
    onEvent: (_sid, ev) => {
      if (ev.type === 'debate/stream') streamEvents.push(ev);
    },
  });

  try {
    const started = await engine.startDebate({
      sessionId: 'sess-delta',
      cwd,
      mode: 'tasks',
      topic: '增量流测试',
      agentTasks: [{ name: '甲', task: '核查方案' }],
      maxTurns: 1,
      enableEvidence: false,
    });
    const finished = await started.completion;

    assert.ok(streamEvents.length >= 2, 'Expected multiple debate/stream frames');
    assert.ok(streamEvents.every(ev => typeof ev.delta === 'string' && ev.text === undefined));
    const reconstructed = streamEvents.map(ev => ev.delta).join('');
    assert.equal(reconstructed, 'PART_ONE_PART_TWO_PART_THREE');

    // blindEntries stores lightweight summary while full text lives in messages & renders in markdown
    assert.equal(finished.blindEntries.length, 1);
    assert.equal(finished.blindEntries[0].text, undefined);
    assert.equal(typeof finished.blindEntries[0].summary, 'string');
    const md = formatDebateMarkdown(finished);
    assert.match(md, /PART_ONE_PART_TWO_PART_THREE/);
  } finally {
    engine.disposeAll();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('SessionLineageTracker throttles lightweight tool/call publishes and resets across turns', async () => {
  const tracker = new SessionLineageTracker(64, { toolPublishThrottleMs: 40 });
  const mainSession = { header: { id: 'sess-tool-throttle', origin: 'main', title: '工具节流测试' } };

  const startRes = tracker.observe(mainSession, { type: 'turn/start', data: { turn: 1 } });
  assert.equal(startRes.shouldPublish, true);

  // First non-gate tool call publishes immediately as lightweight (no disk cluster refresh needed)
  const firstTool = tracker.observe(mainSession, { type: 'tool/call', data: { name: 'read_file' } });
  assert.equal(firstTool.shouldPublish, true);
  assert.equal(firstTool.lightweight, true);

  // Immediate subsequent tool call within throttle window is coalesced (recentTools still updated)
  const secondTool = tracker.observe(mainSession, { type: 'tool/call', data: { name: 'edit_file' } });
  assert.equal(secondTool.shouldPublish, false);
  assert.deepEqual(tracker.nodes.get('sess-tool-throttle')?.recentTools, ['read_file', 'edit_file']);

  // Gate tool bypasses throttle and requests full (non-lightweight) publish
  const gateTool = tracker.observe(mainSession, { type: 'tool/call', data: { name: 'ask_user_question' } });
  assert.equal(gateTool.shouldPublish, true);
  assert.equal(gateTool.lightweight, false);

  // After throttle window elapses, next distinct tool publishes lightweight update again
  await new Promise(r => setTimeout(r, 50));
  const afterWindow = tracker.observe(mainSession, { type: 'tool/call', data: { name: 'run_command' } });
  assert.equal(afterWindow.shouldPublish, true);
  assert.equal(afterWindow.lightweight, true);

  // Turn end resets lastToolPublishAt so the next turn's first tool publishes immediately
  tracker.observe(mainSession, { type: 'turn/end', data: { reason: { kind: 'normal' } } });
  tracker.observe(mainSession, { type: 'turn/start', data: { turn: 2 } });
  const nextTurnTool = tracker.observe(mainSession, { type: 'tool/call', data: { name: 'grep_search' } });
  assert.equal(nextTurnTool.shouldPublish, true);
  assert.equal(nextTurnTool.lightweight, true);
});

test('Host runtime exposes synchronous hasPendingHandoffsForSession fast-path guard', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-handoff-guard-'));
  try {
    const runtime = createHostRuntime({ sessions: { get: () => null } }, { globalDir });
    assert.equal(typeof runtime.hasPendingHandoffsForSession, 'function');
    assert.equal(runtime.hasPendingHandoffsForSession(''), false);
    // Before cache hydration, guard conservatively returns true so cold pending handoffs are never missed
    assert.equal(runtime.hasPendingHandoffsForSession('sess-no-pending'), true);
    await readPendingHandoffs({ globalDir });
    // After cache hydration with zero queued items, hot-path guard short-circuits synchronously to false
    assert.equal(runtime.hasPendingHandoffsForSession('sess-no-pending'), false);
    runtime.clearClusterRefreshTimers();
    runtime.debateEngine.disposeAll();
    runtime.supervisorEngine.disposeAll();
  } finally {
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
