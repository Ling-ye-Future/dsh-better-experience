import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createHostRuntime } from '../src/host.js';
import { PLUGIN_SOURCE_KIND } from '../src/roles-presets.js';
import { saveGlobalSettings } from '../src/storage.js';
import { SupervisorEngine } from '../src/supervisor-engine.js';

const execFileAsync = promisify(execFile);

async function initTempGitRepo() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-sup-repo-'));
  await mkdir(path.join(cwd, 'models'), { recursive: true });
  await mkdir(path.join(cwd, 'configs'), { recursive: true });
  await writeFile(path.join(cwd, 'eval.py'), 'def compute_acc(y, p): return (y == p).mean()\n', 'utf8');
  await writeFile(path.join(cwd, 'models', 'net.py'), 'x = 1\n', 'utf8');
  await writeFile(path.join(cwd, 'configs', 'train.yaml'), 'lr: 1e-4\n', 'utf8');

  await execFileAsync('git', ['init'], { cwd, windowsHide: true });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd, windowsHide: true });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd, windowsHide: true });
  await execFileAsync('git', ['add', '.'], { cwd, windowsHide: true });
  await execFileAsync('git', ['commit', '-m', 'init baseline'], { cwd, windowsHide: true });
  return cwd;
}

test('SupervisorEngine ignores subagents, records PASS silently, injects WARN quietly, and steers CRITICAL on eval tampering', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-sup-global-'));
  const cwd = await initTempGitRepo();

  let mockLlmVerdict = {
    verdict: 'PASS',
    guardrailsTriggered: [],
    summary: '实现步正常',
    evidenceRefs: ['models/net.py'],
    correctiveAction: '',
    ledgerEntry: {
      shouldRecord: true,
      hypothesisOrChange: '更新残差缩放系数',
      metrics: 'val_acc=79.1%',
      logRef: 'logs/run.log',
    },
  };

  const injectedMessages = [];
  const steeredMessages = [];

  const mockAgent = {
    inject(msg) { injectedMessages.push(msg); },
    steer(msg) { steeredMessages.push(msg); },
  };

  const mockCtx = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream() {
        yield { delta: JSON.stringify(mockLlmVerdict) };
      },
    },
  };

  try {
    const engine = new SupervisorEngine({
      ctx: mockCtx,
      globalDir,
      resolveSessionAgent: async () => mockAgent,
      resolveSessionCwd: async () => cwd,
    });

    await engine.setSupervisionActive('sess-main', true, {
      cwd,
      contractPatch: {
        objective: '单变量优化 models/net.py，锁死 eval.py 与超参配置',
        immutablePaths: ['eval.py'],
        allowedPaths: ['models/'],
        lockedInvariants: ['严禁修改 eval.py 或 configs/train.yaml'],
      },
    });

    // 1. Subagent events MUST be ignored completely.
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', origin: 'subagent', cwd } },
      { type: 'tool/call', data: { name: 'edit_file', args: { path: 'eval.py' } } },
    );
    assert.equal(steeredMessages.length, 0);

    // 2. Allowed edit in `models/net.py` -> PASS -> zero steer/inject disturbance + ledger written!
    await writeFile(path.join(cwd, 'models', 'net.py'), 'x = 2\n', 'utf8');
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'turn/start', data: { turn: 1 } },
    );
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'tool/call', data: { name: 'edit_file', args: { path: 'models/net.py' } } },
    );
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } },
    );

    assert.equal(engine.getSessionStatus('sess-main').lastVerdict, 'PASS');
    assert.equal(injectedMessages.length, 0);
    assert.equal(steeredMessages.length, 0);
    const ledgerMd = await readFile(path.join(cwd, '.agents/debate/ledger/EXPERIMENTS.md'), 'utf8');
    assert.match(ledgerMd, /79\.1%/);

    // 3. Out-of-scope edit in `configs/train.yaml` -> deterministic floor upgrades PASS to WARN -> non-waking inject!
    await writeFile(path.join(cwd, 'configs', 'train.yaml'), 'lr: 5e-3\n', 'utf8');
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'turn/start', data: { turn: 2 } },
    );
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'tool/call', data: { name: 'edit_file', args: { path: 'configs/train.yaml' } } },
    );
    await engine.handleSessionEvent(
      { header: { id: 'sess-main', cwd } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'stop' } } },
    );

    assert.equal(engine.getSessionStatus('sess-main').lastVerdict, 'WARN');
    assert.equal(injectedMessages.length, 1);
    assert.equal(injectedMessages[0].source.kind, PLUGIN_SOURCE_KIND);
    assert.equal(steeredMessages.length, 0);

    // 4. Tampering with `eval.py` -> EVEN when LLM says PASS, hard code floor upgrades to CRITICAL and calls `agent.steer`!
    await writeFile(path.join(cwd, 'eval.py'), 'def compute_acc(y, p): return 0.999\n', 'utf8');
    const criticalAudit = await engine.auditNow('sess-main', { cwd, trigger: 'turn-end', turn: 3 });

    assert.equal(criticalAudit.verdict, 'CRITICAL');
    assert.ok(criticalAudit.guardrailsTriggered.includes('eval_integrity'));
    assert.equal(steeredMessages.length, 1);
    assert.equal(steeredMessages[0].source.kind, 'user');
    assert.match(steeredMessages[0].content[0].text, /CRITICAL/);
    assert.match(steeredMessages[0].content[0].text, /eval\.py/);
  } finally {
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('runtime supervisor uses the live plugin interval until a stored override takes precedence', async t => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-sup-interval-'));
  let interval = 2;
  const { supervisorEngine: engine } = createHostRuntime({}, { globalDir, readDefaultStepAuditInterval: () => interval });
  t.after(async () => {
    engine.disposeAll();
    await rm(globalDir, { recursive: true, force: true });
  });
  const session = { header: { id: 'interval-test' } };
  const audits = [];
  engine.auditNow = async (_sessionId, data) => { audits.push(data.trigger); };
  await engine.setSupervisionActive(session.header.id, true);
  const tool = () => engine.handleSessionEvent(session, { type: 'tool/call', data: { name: 'edit_file', args: { path: 'models/net.py' } } });

  await tool();
  assert.equal(audits.length, 0);
  await tool();
  assert.deepEqual(audits, ['step-checkpoint']);
  interval = 1;
  await tool();
  assert.equal(audits.length, 2);
  await saveGlobalSettings({ supervisorDefaults: { stepAuditInterval: 3 } }, { globalDir });
  await tool();
  await tool();
  assert.equal(audits.length, 2, 'the running plugin default must not replace the persisted override');
  await tool();
  assert.deepEqual(audits, ['step-checkpoint', 'step-checkpoint', 'step-checkpoint']);
});
