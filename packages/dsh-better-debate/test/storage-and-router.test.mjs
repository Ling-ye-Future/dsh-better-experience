import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  listAvailableCatalog,
  resolveRoleModelRoute,
} from '../src/model-router.js';
import {
  appendAuditRecord,
  appendLedgerEntry,
  readActiveContract,
  readAuditRecords,
  readDebateRecord,
  readGlobalSettings,
  readLedgerEntries,
  saveActiveContract,
  saveDebateRecord,
  saveGlobalSettings,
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
        evidenceSummary: ['models/attn.py#L12-L30'],
        preservedDissent: ['红队提示长序列下门控方差偏大'],
        falsificationCriteria: 'PPL 未降低超 0.2 则放弃',
      },
    });
    const loadedDebate = await readDebateRecord(cwd, 'debate_test_1');
    assert.equal(loadedDebate.topic, '改进稀疏注意力收敛速度');
    const debateMd = await readFile(debateRes.mdPath, 'utf8');
    assert.match(debateMd, /保留的少数派异议/);
  } finally {
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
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
