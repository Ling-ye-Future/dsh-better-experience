import assert from 'node:assert/strict';
import test from 'node:test';

import {
  discoverColdSubtreeSessions,
  listCandidateMainSessions,
  resolveWorkspaceMeta,
} from '../src/session-bridge.js';

test('listCandidateMainSessions discovers live, cold, registry, and hint sessions without throwing and matches resolveWorkspaceMeta', async () => {
  const wsGateway = '/workspaces/payment-gateway';
  const wsOrders = '/workspaces/order-settlement';
  const wsUnregistered = '/workspaces/risk-engine';

  const liveMain = {
    header: { id: 'sess-current', cwd: wsGateway, title: '支付网关主会话', createdAt: '2026-12-01T10:00:00Z' },
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'message/append', data: { message: { role: 'user', content: '排查幂等键逻辑' } } },
      { type: 'turn/end', data: { reason: 'completed' } },
    ],
  };
  const liveSameWsPeer = {
    header: { id: 'sess-peer-same', cwd: wsGateway, createdAt: '2026-12-01T11:00:00Z' },
    title: '网关灰度放量',
    snapshotEvents: () => [],
  };
  const liveSubagent = {
    header: { id: 'sess-sub-1', cwd: wsGateway, origin: 'subagent', parentSession: 'sess-current' },
    snapshotEvents: () => [],
  };
  const liveSubagentByParentSessionId = {
    header: { id: 'sess-sub-2', cwd: wsGateway, parentSessionId: 'sess-current' },
    snapshotEvents: () => [],
  };
  const liveSidechat = {
    header: { id: 'sess-side-1', cwd: wsGateway, title: 'Side: 临时核对' },
    snapshotEvents: () => [],
  };

  const sessionsMap = new Map([
    [liveMain.header.id, liveMain],
    [liveSameWsPeer.header.id, liveSameWsPeer],
    [liveSubagent.header.id, liveSubagent],
    [liveSubagentByParentSessionId.header.id, liveSubagentByParentSessionId],
    [liveSidechat.header.id, liveSidechat],
  ]);

  let registryListCalls = 0;
  const registryRecords = [
    {
      id: 'gw',
      path: wsGateway,
      title: 'Gateway Core',
      sessions: ['sess-current'],
    },
    {
      id: 'orders',
      path: wsOrders,
      // Path-like name must be sanitized to leaf name, matching resolveWorkspaceMeta
      name: wsOrders,
      sessions: ['sess-cold-orders', 'sess-cold-sub'],
    },
  ];

  const persistedStats = new Map([
    ['sess-cold-orders', { header: { id: 'sess-cold-orders', cwd: wsOrders, title: '清算对账任务', createdAt: '2026-12-01T09:00:00Z' } }],
    ['sess-cold-sub', { header: { id: 'sess-cold-sub', cwd: wsOrders, parentSessionId: 'sess-cold-orders', title: '子代理排查' } }],
  ]);

  const ctx = {
    get(name) {
      if (name === 'sessions') return sessionsMap;
      if (name === 'workspaceRegistry') {
        return {
          list() {
            registryListCalls += 1;
            return registryRecords;
          },
        };
      }
      if (name === 'sessionPersistence') {
        return {
          async stat(id) {
            return persistedStats.get(id) ?? null;
          },
        };
      }
      return undefined;
    },
  };

  const candidates = await listCandidateMainSessions(ctx, {
    currentSessionId: 'sess-current',
    currentCwd: wsGateway,
    clientHints: [
      {
        id: 'sess-hint-unreg',
        title: '风控规则调优',
        cwd: wsUnregistered,
        running: false,
        updatedAt: '2026-12-02T08:00:00Z',
      },
      {
        id: 'sess-hint-sub',
        title: '忽略子代理',
        cwd: wsUnregistered,
        parentSessionId: 'sess-hint-unreg',
      },
      {
        id: 'sess-hint-side',
        title: 'Side: 忽略侧聊',
        cwd: wsUnregistered,
      },
    ],
  });

  // Single registry.list() read per listCandidateMainSessions invocation
  assert.equal(registryListCalls, 1);

  const ids = candidates.map(c => c.id);
  assert.deepEqual(ids, [
    'sess-current',
    'sess-peer-same',
    'sess-hint-unreg',
    'sess-cold-orders',
  ]);

  // Verify subagents and sidechats are excluded
  assert.ok(!ids.includes('sess-sub-1'));
  assert.ok(!ids.includes('sess-sub-2'));
  assert.ok(!ids.includes('sess-side-1'));
  assert.ok(!ids.includes('sess-cold-sub'));
  assert.ok(!ids.includes('sess-hint-sub'));
  assert.ok(!ids.includes('sess-hint-side'));

  const byId = new Map(candidates.map(c => [c.id, c]));

  // Current session picks up registry title (not just name)
  assert.equal(byId.get('sess-current').isCurrent, true);
  assert.equal(byId.get('sess-current').isSameWorkspace, true);
  assert.equal(byId.get('sess-current').workspaceLabel, 'Gateway Core');
  assert.equal(byId.get('sess-current').turnCount, 1);

  // Same-workspace live peer not listed in rec.sessions still resolves registry title via normalized cwd
  assert.equal(byId.get('sess-peer-same').isSameWorkspace, true);
  assert.equal(byId.get('sess-peer-same').workspaceLabel, 'Gateway Core');

  // Unregistered workspace derives clean leaf name without throwing
  assert.equal(byId.get('sess-hint-unreg').isSameWorkspace, false);
  assert.equal(byId.get('sess-hint-unreg').workspaceLabel, 'risk-engine');
  assert.equal(byId.get('sess-hint-unreg').updatedAt, '2026-12-02T08:00:00Z');

  // Cold persisted session sanitizes path-like registry name to leaf name, matching resolveWorkspaceMeta
  const expectedColdWs = resolveWorkspaceMeta(ctx, { sessionId: 'sess-cold-orders', cwd: wsOrders });
  assert.equal(byId.get('sess-cold-orders').workspaceLabel, expectedColdWs.workspaceLabel);
  assert.equal(byId.get('sess-cold-orders').workspaceLabel, 'order-settlement');
  assert.equal(byId.get('sess-cold-orders').title, '清算对账任务');
});

test('discoverColdSubtreeSessions distributes inspection budget across workspaces newest-first without starving peer sidechats', async () => {
  const wsOne = '/workspaces/alpha';
  const wsTwo = '/workspaces/beta';

  const oldWsOneSessions = Array.from({ length: 45 }, (_, idx) => `old-alpha-${idx + 1}`);
  const wsOneSessions = [...oldWsOneSessions, 'root-alpha', 'side-alpha-newest'];
  const wsTwoSessions = ['root-beta', 'side-beta-cold', 'sub-beta-cold'];

  const headers = new Map([
    ...oldWsOneSessions.map(id => [id, { id, cwd: wsOne, origin: 'main', title: id }]),
    ['root-alpha', { id: 'root-alpha', cwd: wsOne, origin: 'main', title: 'Alpha Main' }],
    ['side-alpha-newest', { id: 'side-alpha-newest', cwd: wsOne, origin: 'subagent', parentSession: 'root-alpha', title: 'Side: Alpha 旁路核对' }],
    ['root-beta', { id: 'root-beta', cwd: wsTwo, origin: 'main', title: 'Beta Main' }],
    ['side-beta-cold', { id: 'side-beta-cold', cwd: wsTwo, origin: 'subagent', parentSessionId: 'root-beta', title: 'Side: Beta 独立侧聊' }],
    ['sub-beta-cold', { id: 'sub-beta-cold', cwd: wsTwo, origin: 'subagent', parentSessionId: 'root-beta', agentPreset: 'explore', title: 'Beta 扫描子代理' }],
  ]);

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          list: () => [
            { id: 'ws1', path: wsOne, sessions: wsOneSessions },
            { id: 'ws2', path: wsTwo, sessions: wsTwoSessions },
          ],
        };
      }
      if (name === 'sessionPersistence') {
        return {
          async stat(id) {
            const h = headers.get(id);
            return h ? { header: h } : null;
          },
          async open(id) {
            const h = headers.get(id);
            return {
              header: h || null,
              async read() { return { events: [] }; },
              async close() {},
            };
          },
        };
      }
      return undefined;
    },
  };

  const found = await discoverColdSubtreeSessions(ctx, ['root-alpha', 'root-beta']);
  const foundIds = new Set(found.map(f => f.id));
  assert.equal(foundIds.has('side-alpha-newest'), true);
  assert.equal(foundIds.has('side-beta-cold'), true);
  assert.equal(foundIds.has('sub-beta-cold'), true);

  const betaSide = found.find(f => f.id === 'side-beta-cold');
  assert.equal(betaSide?.isSidechat, true);
  assert.equal(betaSide?.parentSession, 'root-beta');
  assert.equal(betaSide?.title, 'Beta 独立侧聊');
});
