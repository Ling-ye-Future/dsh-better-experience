import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  getCachedCatalogSnapshot,
  listAvailableCatalog,
  resolveRoleModelRoute,
} from '../src/model-router.js';
import { discoverColdSubtreeSessions } from '../src/session-bridge.js';
import {
  extractRecordMilestones,
  isDebatePhaseRunning,
  summarizeDebateRecord,
} from '../src/record-summary.js';
import {
  appendAuditRecord,
  appendLedgerEntry,
  listDebateRecords,
  mayHavePendingHandoffs,
  normalizeSupervisionContract,
  readActiveContract,
  readAuditRecords,
  readDebateRecord,
  readGlobalSettings,
  readLedgerEntries,
  readPendingHandoffs,
  saveActiveContract,
  saveDebateRecord,
  saveGlobalSettings,
  writeAtomicText,
} from '../src/storage.js';

test('Dual-layer storage persists global bindings and workspace research artifacts atomically', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-ws-'));

  try {
    const savedSettings = await saveGlobalSettings({
      roleBindings: {
        skeptic: { provider: 'chatgpt', model: 'gpt-5' },
        innovator: null,
      },
      supervisorDefaults: {
        stepAuditInterval: 6,
        autoInterruptOnCritical: true,
      },
    }, { globalDir });

    assert.deepEqual(savedSettings.roleBindings.skeptic, { provider: 'chatgpt', model: 'gpt-5' });
    assert.equal(savedSettings.roleBindings.innovator, null);
    assert.equal(savedSettings.supervisorDefaults.stepAuditInterval, 6);
    assert.equal(savedSettings.supervisorDefaults.autoInterruptOnCritical, true);

    const reloaded = await readGlobalSettings({ globalDir });
    assert.deepEqual(reloaded.roleBindings.skeptic, { provider: 'chatgpt', model: 'gpt-5' });

    const { contract, mdPath } = await saveActiveContract(cwd, {
      objective: '验证低秩注意力消融增益',
      immutablePaths: ['eval.py', 'splits/'],
      lockedInvariants: ['固定 lr=2e-4, seed=42'],
    });
    assert.equal(contract.objective, '验证低秩注意力消融增益');
    const contractMd = await readFile(mdPath, 'utf8');
    assert.match(contractMd, /eval\.py/);

    const loadedContract = await readActiveContract(cwd);
    assert.equal(loadedContract.id, contract.id);

    await appendAuditRecord(cwd, 'sess-1', {
      verdict: 'PASS',
      summary: '巡检正常',
      guardrailsTriggered: [],
    });
    const audits = await readAuditRecords(cwd, 'sess-1');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].verdict, 'PASS');

    await appendLedgerEntry(cwd, {
      turn: 3,
      hypothesisOrChange: '引入温度缩放因子 tau=0.07',
      metrics: 'Top-1=81.4% (+0.6%)',
      verdict: 'PASS',
      logRef: 'logs/exp1.log',
    });
    const ledger = await readLedgerEntries(cwd);
    assert.equal(ledger.length, 1);
    assert.match(ledger[0].metrics, /81\.4%/);

    const debateRes = await saveDebateRecord(cwd, {
      id: 'debate_test_1',
      topic: '改进稀疏注意力收敛速度',
      phase: 'completed',
      templateId: 'paper-optimization',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      blindEntries: [{ roleId: 'innovator', roleName: '创新者', roleBadge: 'INNOV', text: '主张动态门控 [Hypothesis]' }],
      messages: [],
      synthesis: {
        recommendedDirection: '先跑 10 epoch 小规模验证',
        preservedDissent: ['红队提示长序列下门控方差偏大'],
      },
    });
    const loadedDebate = await readDebateRecord(cwd, 'debate_test_1');
    assert.equal(loadedDebate.topic, '改进稀疏注意力收敛速度');
    const debateMd = await readFile(debateRes.mdPath, 'utf8');
    assert.match(debateMd, /## 三、群小结/);
    assert.match(debateMd, /待留意的分歧与风险/);
  } finally {
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Supervisor settings keep interval defaults live and preserve explicit stored values', async t => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-interval-settings-'));
  t.after(() => rm(globalDir, { recursive: true, force: true }));
  const file = path.join(globalDir, 'settings.json');
  const load = async defaultStepAuditInterval => (await readGlobalSettings({ globalDir, defaultStepAuditInterval })).supervisorDefaults.stepAuditInterval;
  const stored = async () => JSON.parse(await readFile(file, 'utf8')).supervisorDefaults;
  const options = { globalDir, defaultStepAuditInterval: 7 };

  assert.equal(await load(), 4);
  assert.equal(await load(7), 7);
  assert.equal(await load(7.5), 4);
  assert.equal(await load(21), 4);
  const written = await saveGlobalSettings({ roleBindings: { skeptic: null } }, options);
  assert.equal(written.supervisorDefaults.stepAuditInterval, 7);
  assert.equal(Object.hasOwn(await stored(), 'stepAuditInterval'), false);
  await saveGlobalSettings({ supervisorDefaults: { autoInterruptOnCritical: true } }, options);
  assert.equal(Object.hasOwn(await stored(), 'stepAuditInterval'), false);
  assert.equal(await load(9), 9);

  await writeFile(file, JSON.stringify({ supervisorDefaults: { stepAuditInterval: 4 } }));
  assert.equal(await load(9), 4, 'legacy persisted 4 is not the absence of an override');
  await saveGlobalSettings({ supervisorDefaults: { stepAuditInterval: 0, autoSteerOnCritical: false } }, options);
  assert.deepEqual(await stored(), { stepAuditInterval: 4, autoInterruptOnCritical: false, autoSteerOnCritical: false });
  await saveGlobalSettings({ supervisorDefaults: { stepAuditInterval: 20 } }, options);
  assert.equal(await load(7), 20);

  await writeFile(file, JSON.stringify({ supervisorDefaults: { stepAuditInterval: '9' } }));
  assert.equal(await load(7), 7);
  await saveGlobalSettings({ customRoles: [] }, options);
  assert.equal(Object.hasOwn(await stored(), 'stepAuditInterval'), false);
});

test('Manual Role-Model Router enforces pinned bindings and strictly follows main session when unbound', async () => {
  const mockCtx = {
    sessions: {
      get(id) {
        if (id === 'sess-active') {
          return {
            snapshotEvents: () => [
              {
                type: 'request/header',
                data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } },
              },
            ],
          };
        }
        return { snapshotEvents: () => [] };
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    },
    llm: {
      listProviders: async () => [
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'expensive-cloud', name: 'Expensive Cloud' },
      ],
      listModels: async (provider) => (
        provider === 'deepseek'
          ? [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
          : [{ id: 'ultra-expensive-v9', name: 'Ultra V9' }]
      ),
    },
  };

  const settings = {
    roleBindings: {
      skeptic: { provider: 'trae', model: 'claude-4-sonnet' },
      innovator: null,
    },
  };

  const skepticRoute = resolveRoleModelRoute(mockCtx, 'sess-active', 'skeptic', settings);
  assert.deepEqual(skepticRoute, {
    provider: 'trae',
    model: 'claude-4-sonnet',
    source: 'pinned',
  });

  // Unbound role MUST follow main session (`deepseek/deepseek-chat`) and NEVER touch `expensive-cloud`!
  const innovatorRoute = resolveRoleModelRoute(mockCtx, 'sess-active', 'innovator', settings);
  assert.deepEqual(innovatorRoute, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    source: 'session-follow',
  });

  // Blank session without request/header falls back to default selection.
  const blankRoute = resolveRoleModelRoute(mockCtx, 'sess-blank', 'innovator', settings);
  assert.deepEqual(blankRoute, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    source: 'default-follow',
  });

  const catalog = await listAvailableCatalog(mockCtx, 'sess-active');
  assert.equal(catalog.providers.length, 2);
  assert.equal(catalog.mainRoute.model, 'deepseek-chat');
});

test('Storage serializes concurrent atomic writes, cleans stale .tmp-* files, preserves cleared contract arrays, and shares record-summary extraction', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-atomic-ws-'));
  try {
    const targetFile = path.join(cwd, 'nested', 'concurrent.json');
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) => writeAtomicText(targetFile, JSON.stringify({ seq: idx }))),
    );
    const finalParsed = JSON.parse(await readFile(targetFile, 'utf8'));
    assert.equal(finalParsed.seq, 11);
    const dirEntries = await readdir(path.dirname(targetFile));
    assert.deepEqual(dirEntries, ['concurrent.json']);

    // Stale `.tmp-*` older than 60s is ignored and cleaned during `listDebateRecords`, while fresh `.tmp-*` is ignored without deleting in-flight writes
    const debatesDir = path.join(cwd, '.agents', 'debate', 'debates');
    await mkdir(debatesDir, { recursive: true });
    const staleTmp = path.join(debatesDir, 'debate_1.json.tmp-stale');
    const freshTmp = path.join(debatesDir, 'debate_1.json.tmp-fresh');
    await writeFile(staleTmp, '{}', 'utf8');
    await writeFile(freshTmp, '{}', 'utf8');
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    await utimes(staleTmp, twoMinutesAgo, twoMinutesAgo);

    await saveDebateRecord(cwd, {
      id: 'debate_summary_check',
      topic: '核对共享摘要提取',
      phase: 'paused',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [
        { id: 'sys_1', roleId: 'system', milestoneKind: 'dispatch-main', text: '第 1 次推进：已向主对话派发下一步任务' },
      ],
      synthesis: {
        recommendedDirection: '采用共享 record-summary 模块',
        preservedDissent: ['注意兼容旧字段 consensus'],
      },
    });

    const listed = await listDebateRecords(cwd);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'debate_summary_check');
    const remainingFiles = await readdir(debatesDir);
    assert.equal(remainingFiles.includes('debate_1.json.tmp-stale'), false);
    assert.equal(remainingFiles.includes('debate_1.json.tmp-fresh'), true);

    // Explicit `[]` or cleared `""` preserves empty `immutablePaths` & `lockedInvariants` instead of falling back to defaults!
    const normEmptyArr = normalizeSupervisionContract(
      { objective: '允许修改测试目录', immutablePaths: [], lockedInvariants: [] },
      { immutablePaths: ['tests/'], lockedInvariants: ['old rule'] },
    );
    assert.deepEqual(normEmptyArr.immutablePaths, []);
    assert.deepEqual(normEmptyArr.lockedInvariants, []);

    const { contract: savedCleared } = await saveActiveContract(cwd, {
      objective: '清空红线测试',
      immutablePaths: '',
      lockedInvariants: '',
    });
    assert.deepEqual(savedCleared.immutablePaths, []);
    assert.deepEqual(savedCleared.lockedInvariants, []);

    // Shared `record-summary.js` extracts `recommendedDirection` + `preservedDissent` and excludes `'paused'` from `running`
    assert.equal(isDebatePhaseRunning('paused'), false);
    assert.equal(isDebatePhaseRunning('free_debate'), true);
    const summary = summarizeDebateRecord(listed[0]);
    assert.equal(summary.running, false);
    assert.ok(summary.milestones.some(m => m.kind === 'summary' && m.text.includes('采用共享 record-summary 模块')));
    assert.ok(summary.milestones.some(m => m.kind === 'dispatch-main'));

    const legacyMilestones = extractRecordMilestones({
      id: 'legacy_1',
      topic: '旧记录兼容',
      messages: [],
      synthesis: { consensus: '旧版共识文本' },
    });
    assert.equal(legacyMilestones[0]?.text, '[群小结] 旧版共识文本');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Performance guards: catalog timeout/TTL cache, cold subtree negative cache without full-log fallthrough, and pending handoffs fast path', async () => {
  // 1. Catalog per-provider timeout + TTL cache + zero-probe snapshot
  let listProviderCalls = 0;
  let fastModelCalls = 0;
  const mockLlm = {
    listProviders: () => {
      listProviderCalls += 1;
      return [
        { provider: 'fast', name: 'Fast' },
        { provider: 'hung', name: 'Hung' },
      ];
    },
    listModels: (provider) => {
      if (provider === 'fast') {
        fastModelCalls += 1;
        return [{ id: 'fast-1', name: 'Fast 1' }];
      }
      return new Promise(() => {}); // Intentionally hangs forever
    },
  };
  const mockCtx = { llm: mockLlm, sessions: { get: () => null } };

  // Snapshot before probe must NOT call listProviders
  const coldSnap = getCachedCatalogSnapshot(mockCtx, '');
  assert.equal(coldSnap.providersLoaded, false);
  assert.equal(listProviderCalls, 0);

  const started = Date.now();
  const cat1 = await listAvailableCatalog(mockCtx, '', { providerTimeoutMs: 40, ttlMs: 60_000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `hung provider should time out quickly, took ${elapsed}ms`);
  assert.equal(cat1.providers.length, 2);
  assert.equal(cat1.providers.find(p => p.provider === 'fast')?.models.length, 1);
  assert.equal(cat1.providers.find(p => p.provider === 'hung')?.models.length, 0);
  assert.equal(listProviderCalls, 1);
  assert.equal(fastModelCalls, 1);

  // Second call within TTL hits cache without re-probing
  const cat2 = await listAvailableCatalog(mockCtx, '', { providerTimeoutMs: 40, ttlMs: 60_000 });
  assert.equal(listProviderCalls, 1);
  assert.equal(fastModelCalls, 1);
  assert.equal(cat2.providersLoaded, true);

  // Snapshot after probe is warm
  const warmSnap = getCachedCatalogSnapshot(mockCtx, '');
  assert.equal(warmSnap.providersLoaded, true);
  assert.equal(warmSnap.providers.length, 2);

  // 2. Cold subtree discovery negative cache & no full-log open() when stat() returns null
  let statCalls = 0;
  let openCalls = 0;
  const mockPersistence = {
    stat: async (sid) => {
      statCalls += 1;
      if (sid === 'missing-cold') return null;
      return { header: { id: sid, origin: 'main' } };
    },
    open: async () => {
      openCalls += 1;
      throw new Error('should never open full cold log on null/main stat');
    },
  };
  const coldCtx = {
    sessions: { get: () => null },
    sessionPersistence: mockPersistence,
    workspaceRegistry: {
      list: () => [{ path: '/ws', sessions: ['root-1', 'missing-cold', 'other-main'] }],
    },
  };
  const firstDiscover = await discoverColdSubtreeSessions(coldCtx, ['root-1']);
  assert.deepEqual(firstDiscover, []);
  assert.equal(statCalls, 2);
  assert.equal(openCalls, 0);

  // Second call skips cached non-subagent / missing sessions
  const secondDiscover = await discoverColdSubtreeSessions(coldCtx, ['root-1']);
  assert.deepEqual(secondDiscover, []);
  assert.equal(statCalls, 2);
  assert.equal(openCalls, 0);

  // 3. Zero-I/O pending handoffs fast check
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-ph-fast-'));
  try {
    assert.equal(mayHavePendingHandoffs('sess-x', { globalDir }), true);
    const items = await readPendingHandoffs({ globalDir });
    assert.deepEqual(items, []);
    assert.equal(mayHavePendingHandoffs('sess-x', { globalDir }), false);
  } finally {
    await rm(globalDir, { recursive: true, force: true });
  }
});
