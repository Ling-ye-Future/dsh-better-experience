import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  apply as applyHost,
  createPlanStore,
  createTrailSseHub,
  createWorkTrailTracker,
} from '../src/host.js';
import {
  getSessionTrailState,
  getSessionTrailStateCount,
  resetTrailStore,
  startTrailLiveBridge,
  updateSessionTrailState,
} from '../src/client-trail-store.js';

test('plan-store enforces LRU cache cap, cleans writeQueue tails, serializes via withSessionLock, and writes only changed walkthrough markdown files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-plan-p1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = createPlanStore({ storeDir: dir, maxCacheSessions: 3 });

  // 1. LRU cache bound + writeQueue cleanup
  for (let i = 1; i <= 5; i += 1) {
    const sid = `sess-${i}`;
    const rec = await store.load(sid);
    rec.walkthroughs.push({
      id: `wt-${i}`,
      turn: 1,
      title: `Turn ${i}`,
      files: [],
      commands: [],
      summaryMarkdown: `# Turn ${i}`,
    });
    await store.save(sid, rec);
  }
  assert.equal(store.cacheSize(), 3, 'cache must remain bounded to maxCacheSessions');
  assert.equal(store.pendingWriteCount(), 0, 'writeQueue must delete settled tail entries');

  // 2. withSessionLock serializes concurrent async mutations per session
  const order = [];
  await Promise.all([
    store.withSessionLock('sess-lock', async () => {
      order.push('a-start');
      await new Promise(r => setTimeout(r, 25));
      order.push('a-end');
    }),
    store.withSessionLock('sess-lock', async () => {
      order.push('b-start');
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);

  // 3. Incremental walkthrough markdown persistence skips rewriting unchanged .md files
  const rec = await store.load('sess-inc');
  rec.walkthroughs.push({
    id: 'wt-1',
    turn: 1,
    title: 'First Turn',
    files: [{ action: 'NEW', path: 'src/a.js' }],
    commands: [],
    summaryMarkdown: '# First Turn\n\nDone.',
  });
  await store.save('sess-inc', rec);

  const turn1Path = path.join(dir, 'sess-inc', 'turn-1.md');
  const firstStat = await stat(turn1Path);

  await new Promise(r => setTimeout(r, 40));

  const rec2 = await store.load('sess-inc');
  rec2.walkthroughs.push({
    id: 'wt-2',
    turn: 2,
    title: 'Second Turn',
    files: [{ action: 'MODIFY', path: 'src/b.js' }],
    commands: [],
    summaryMarkdown: '# Second Turn\n\nUpdated.',
  });
  await store.save('sess-inc', rec2);

  const secondStat = await stat(turn1Path);
  const turn2Stat = await stat(path.join(dir, 'sess-inc', 'turn-2.md'));
  assert.equal(secondStat.mtimeMs, firstStat.mtimeMs, 'unchanged turn-1.md must not be rewritten on save');
  assert.ok(turn2Stat.size > 0, 'new turn-2.md must be written');
});

test('work-trail serializes rapid concurrent session events, caps mid-turn files/commands at 200, and cleans up on session/delete', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-trail-p1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = createPlanStore({ storeDir: dir });
  const tracker = createWorkTrailTracker({ store, isWalkthroughEnabled: () => true });
  const session = { header: { id: 'sess-race', cwd: '/workspace/demo' } };

  // Fire rapid unawaited events in arrival order: exit_plan_mode + plan/mode(false) + implementation turn + turn/end
  await Promise.all([
    tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: true } }),
    tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 1 } }),
    tracker.observeSessionEvent(session, {
      type: 'tool/call',
      data: {
        callId: 'c-plan-1',
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan: '# Serialized Plan\n\nStep 1' }),
      },
    }),
    tracker.observeSessionEvent(session, { type: 'tool/result', data: { callId: 'c-plan-1', result: { approved: true } } }),
    tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 1 } }),
    tracker.observeSessionEvent(session, { type: 'plan/mode', data: { active: false } }),
    tracker.observeSessionEvent(session, { type: 'turn/start', data: { turn: 2 } }),
    tracker.observeSessionEvent(session, {
      type: 'tool/call',
      data: { callId: 'c-edit-1', name: 'edit_file', args: { path: 'src/app.js' } },
    }),
    tracker.observeSessionEvent(session, { type: 'tool/result', data: { callId: 'c-edit-1', isError: false } }),
    tracker.observeSessionEvent(session, { type: 'turn/end', data: { turn: 2 } }),
  ]);

  const loaded = await store.load('sess-race');
  assert.equal(loaded.planCycles.length, 1);
  assert.equal(loaded.planCycles[0].status, 'closed');
  assert.equal(loaded.walkthroughs.length, 1);
  assert.deepEqual(loaded.walkthroughs[0].planRef, {
    cycleId: 'cycle-1',
    rev: 1,
    title: 'Serialized Plan',
    callId: 'c-plan-1',
  });

  // Cap mid-turn files & commands at 200 entries
  const capSession = { header: { id: 'sess-cap', cwd: '/workspace/demo' } };
  await tracker.observeSessionEvent(capSession, { type: 'turn/start', data: { turn: 1 } });
  for (let i = 0; i < 230; i += 1) {
    await tracker.observeSessionEvent(capSession, {
      type: 'tool/call',
      data: { callId: `f-${i}`, name: 'edit_file', args: { path: `src/file-${i}.js` } },
    });
    await tracker.observeSessionEvent(capSession, {
      type: 'tool/call',
      data: { callId: `c-${i}`, name: 'run_command', args: { command: `echo ${i}` } },
    });
    await tracker.observeSessionEvent(capSession, { type: 'tool/result', data: { callId: `f-${i}`, isError: false } });
    await tracker.observeSessionEvent(capSession, { type: 'tool/result', data: { callId: `c-${i}`, exitCode: 0 } });
  }
  await tracker.observeSessionEvent(capSession, { type: 'turn/end', data: { turn: 1 } });
  const capped = await store.load('sess-cap');
  assert.equal(capped.walkthroughs.length, 1);
  assert.equal(capped.walkthroughs[0].files.length, 200, 'mid-turn file list must be capped at 200');

  // Cleanup on session/delete
  await tracker.observeSessionEvent(capSession, { type: 'session/delete', data: {} });
  const afterDel = await store.load('sess-cap');
  assert.equal(afterDel.walkthroughs.length, 0);
});

test('createTrailSseHub cleans up listeners and timers when res.write throws', () => {
  const hub = createTrailSseHub({ heartbeatMs: 5000 });
  const req = new EventEmitter();
  const res = new EventEmitter();
  let failWrites = false;
  res.writeHead = () => res;
  res.write = () => {
    if (failWrites) throw new Error('broken pipe');
    return true;
  };
  res.end = () => {};

  hub.attach(req, res, 'sess-sse');
  assert.equal(hub.size(), 1);
  assert.equal(req.listenerCount('close'), 1);
  assert.equal(res.listenerCount('close'), 1);

  failWrites = true;
  hub.publish({ type: 'plan/revision', sessionId: 'sess-sse', planCycles: [] });
  assert.equal(hub.size(), 0, 'failed write must remove subscriber immediately');
  assert.equal(req.listenerCount('close'), 0, 'failed write must detach req close listener');
  assert.equal(res.listenerCount('close'), 0, 'failed write must detach res close listener');
  hub.closeAll();
});

test('client-trail-store bounds sessionStates to 64, scopes EventSource by active session, and resyncs on reconnect', async (t) => {
  resetTrailStore();
  for (let i = 1; i <= 70; i += 1) {
    updateSessionTrailState(`s-${i}`, { walkthroughs: [{ id: `w-${i}` }] });
  }
  assert.equal(getSessionTrailStateCount(), 64, 'sessionStates must stay bounded at 64');
  assert.equal(getSessionTrailState('s-1').walkthroughs.length, 0, 'oldest session evicted');
  assert.equal(getSessionTrailState('s-70').walkthroughs.length, 1, 'newest session retained');

  const prevEventSource = globalThis.EventSource;
  const prevFetch = globalThis.fetch;
  const openedSources = [];
  const fetchBodies = [];

  class FakeEventSource {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.listeners = new Map();
      this.closed = false;
      openedSources.push(this);
    }
    addEventListener(type, fn) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, payload) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload);
    }
    close() {
      this.closed = true;
    }
  }

  globalThis.EventSource = FakeEventSource;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    fetchBodies.push(body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        walkthroughs: [{ id: `synced-${body.sessionId}`, turn: 1, title: 'Synced' }],
        planCycles: [],
      }),
    };
  };
  t.after(() => {
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    resetTrailStore();
  });

  let mountedSid = 'sess-A';
  const mountedListeners = new Set();
  const scope = {
    sidebarRight: {
      mounted: {
        getSnapshot: () => mountedSid,
        subscribe(fn) {
          mountedListeners.add(fn);
          return () => mountedListeners.delete(fn);
        },
      },
    },
  };

  const stop = startTrailLiveBridge(scope, {});
  assert.equal(openedSources.length, 1);
  assert.equal(openedSources[0].url, '/better-plan/api/stream?sessionId=sess-A');
  assert.deepEqual(openedSources[0].opts, { withCredentials: true });

  // Simulate SSE disconnect + reconnect -> triggers state resync
  openedSources[0].emit('error', {});
  openedSources[0].emit('open', {});
  await new Promise(r => setTimeout(r, 15));
  assert.equal(fetchBodies.length, 1);
  assert.equal(fetchBodies[0].sessionId, 'sess-A');
  assert.equal(getSessionTrailState('sess-A').walkthroughs[0]?.id, 'synced-sess-A');

  // Switch active session -> closes old EventSource, opens scoped EventSource for sess-B, and resyncs
  mountedSid = 'sess-B';
  for (const fn of mountedListeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(openedSources[0].closed, true);
  assert.equal(openedSources.length, 2);
  assert.equal(openedSources[1].url, '/better-plan/api/stream?sessionId=sess-B');
  assert.equal(getSessionTrailState('sess-B').walkthroughs[0]?.id, 'synced-sess-B');

  stop();
  assert.equal(openedSources[1].closed, true);
});

test('grill-host performToggle handles liveId consistently when agent.session.header.id differs from request sessionId', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-grill-p1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const routes = new Map();
  const snapshotQueries = [];
  const executed = [];
  const liveSession = { header: { id: 'live-sess-1' } };
  const mockAgent = { session: liveSession };

  const mockCtx = {
    connection: { admit: () => ({ peer: {} }) },
    sessions: { get: id => (id === 'live-sess-1' ? liveSession : undefined) },
    agents: { get: id => (id === 'alias-sess' ? mockAgent : undefined) },
    sessionProjections: {
      register() {},
      snapshot(session) {
        snapshotQueries.push(session?.header?.id);
        return { values: { plan: { active: false, pending: false }, grill: { active: false, pending: false } } };
      },
    },
    commands: {
      register: () => () => {},
      async execute(_agent, cmd) {
        executed.push(cmd);
        return { result: { kind: 'success' } };
      },
    },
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

  applyHost(mockCtx, { __storeDirForTests: dir });
  let status = 0;
  let body = '';
  await routes.get('/grill-me/api/toggle')(
    {
      method: 'POST',
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield JSON.stringify({ sessionId: 'alias-sess', target: 'grill', active: true });
      },
    },
    { writeHead(code) { status = code; }, end(text) { body = String(text || ''); } },
  );

  assert.equal(status, 200);
  assert.equal(JSON.parse(body).ok, true);
  assert.deepEqual(executed, ['/grill-me']);
  assert.ok(snapshotQueries.length >= 2);
  assert.ok(snapshotQueries.every(id => id === 'live-sess-1'), 'all snapshot reads must use liveId consistently');
});
