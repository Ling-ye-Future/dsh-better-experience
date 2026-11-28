import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DebateEngine, MAX_MENTION_HOPS } from '../src/debate-engine.js';
import { DEBATE_TEMPLATES, resolveDebateRoster } from '../src/roles-presets.js';

test('default debate roster and lineup templates prioritize code-project roles while retaining research presets', () => {
  assert.equal(DEBATE_TEMPLATES[0].id, 'code-architecture');
  assert.equal(DEBATE_TEMPLATES[0].domain, 'code');
  assert.equal(DEBATE_TEMPLATES.some(t => t.id === 'bug-clinic' && t.domain === 'code'), true);
  assert.equal(DEBATE_TEMPLATES.some(t => t.id === 'paper-optimization' && t.domain === 'research'), true);

  const defaultRoster = resolveDebateRoster({});
  assert.equal(defaultRoster.template.id, 'code-architecture');
  assert.deepEqual(
    defaultRoster.participants.map(p => p.id),
    ['architect', 'engineer', 'verifier', 'skeptic'],
  );
});

test('DebateEngine enforces blind Round 1 isolation, 2-hop @mention circuit breaker, layered memory, and empirical reopen', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-deb-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-deb-ws-'));
  await writeFile(path.join(cwd, 'model.py'), 'def loss_fn(pred, target):\n    return ((pred - target) ** 2).mean()\n', 'utf8');

  const capturedCalls = [];
  let moderatorTurnCalls = 0;
  let freeTurnStep = 0;

  const mockCtx = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    },
    llm: {
      async *stream({ system, messages }) {
        const userText = messages[0]?.content?.[0]?.text || '';
        capturedCalls.push({ system, userText });

        // 1. Evidence planner prompt
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries": [{"kind": "read", "path": "model.py", "startLine": 1, "endLine": 5}]}' };
          return;
        }

        // 2. Blind Round 1 speeches
        if (system.includes('物理盲审隔离锁')) {
          if (system.includes('Algorithm & Architecture Innovator')) {
            yield { delta: 'INNOVATOR_BLIND_UNIQUE_TOKEN: 建议改为 Huber Loss [Verified: model.py#L1-L2] [Hypothesis]' };
          } else if (system.includes('Adversarial Peer Reviewer')) {
            yield { delta: 'SKEPTIC_BLIND_UNIQUE_TOKEN: 需警惕异常值阈值超参敏感性 [Verified: model.py#L1-L2]' };
          } else {
            yield { delta: 'EMPIRICIST_BLIND_UNIQUE_TOKEN: 固定 lr 与 seed 做单变量对比 [Hypothesis]' };
          }
          return;
        }

        // 3. Synthesis prompt
        if (system.includes('反和稀泥终局收敛')) {
          yield {
            delta: JSON.stringify({
              recommendedDirection: '使用平滑 Huber Loss 并在相同学习率下做 3-seed 消融对比',
              evidenceSummary: ['model.py#L1-L2 当前使用纯 MSE'],
              preservedDissent: ['红队审稿人指出 delta 超参在分布偏移下可能导致梯度饱和'],
              falsificationCriteria: '若验证集 RMSE 改善不足 1.5% 则回退 MSE',
              draftContract: {
                objective: '单变量替换 MSE 为 Huber Loss',
                immutablePaths: ['eval.py'],
                allowedPaths: ['model.py'],
                lockedInvariants: ['固定 seed=42,43,44 且不改优化器'],
                falsificationRule: 'RMSE 劣化即回流会诊',
              },
            }),
          };
          return;
        }

        // 4. Moderator routing prompt
        if (system.includes('你是群组交锋调度器')) {
          moderatorTurnCalls += 1;
          if (moderatorTurnCalls === 1) {
            yield { delta: '{"action": "speak", "speakTo": "skeptic", "focusQuestion": "请质询 Huber Loss 的阈值风险"}' };
          } else {
            yield { delta: '{"action": "converge", "reason": "争点已充分交锋"}' };
          }
          return;
        }

        // 5. Stage 2 Free Debate turns (test 2-hop @mention direct routing + circuit breaker on hop 3!)
        freeTurnStep += 1;
        if (freeTurnStep === 1) {
          // Called via moderator #1 -> skeptic challenges @innovator (will trigger Hop 1)
          yield { delta: '请给出 delta 自适应估计方案，否则就是多引入超参作弊！ @innovator' };
        } else if (freeTurnStep === 2) {
          // Hop 1 (innovator) -> challenges @skeptic back (will trigger Hop 2)
          yield { delta: '可采用 batch MAD 中位数无参估计 [Hypothesis]，你认为还有泄漏吗？ @skeptic' };
        } else if (freeTurnStep === 3) {
          // Hop 2 (skeptic) -> tries @innovator a 3rd consecutive time (MUST hit 2-hop circuit breaker -> back to Moderator!)
          yield { delta: '小 batch 下 MAD 方差很大，仍需 EMA 平滑！ @innovator' };
        } else {
          yield { delta: '收到实验日志回流，确认小 batch 方差导致收敛抖动，建议加入 EMA 统计量 [Hypothesis]。' };
        }
      },
    },
  };

  try {
    const events = [];
    const engine = new DebateEngine({
      ctx: mockCtx,
      globalDir,
      onEvent: (_sid, ev) => events.push(ev),
    });

    const { record, completion } = await engine.startDebate({
      sessionId: 'sess-debate-1',
      cwd,
      topic: '优化 model.py 回归损失函数的鲁棒性',
      templateId: 'ablation-review', // empiricist, innovator, skeptic
      maxTurns: 6,
    });
    const finished = await completion;

    assert.equal(finished.phase, 'completed');
    assert.equal(finished.blindEntries.length, 3);

    // Verify Round 1 Physical Blind Isolation: NO blind call's userText contained any other role's blind token!
    const blindCalls = capturedCalls.filter(c => c.system.includes('物理盲审隔离锁'));
    assert.equal(blindCalls.length, 3);
    for (const call of blindCalls) {
      assert.doesNotMatch(call.userText, /INNOVATOR_BLIND_UNIQUE_TOKEN/);
      assert.doesNotMatch(call.userText, /SKEPTIC_BLIND_UNIQUE_TOKEN/);
      assert.doesNotMatch(call.userText, /EMPIRICIST_BLIND_UNIQUE_TOKEN/);
    }

    // Verify 2-Hop @mention routing & hard circuit breaker:
    // Turn 1: Moderator #1 -> skeptic (mentions @innovator)
    // Turn 2: Direct Hop 1 -> innovator (mentions @skeptic)
    // Turn 3: Direct Hop 2 -> skeptic (mentions @innovator)
    // Turn 4 check: Hop limit (MAX_MENTION_HOPS = 2) reached -> Moderator #2 called -> returns converge!
    assert.equal(MAX_MENTION_HOPS, 2);
    const stage2Msgs = finished.messages.filter(m => !m.isBlindOpening);
    assert.equal(stage2Msgs.length, 3);
    assert.equal(stage2Msgs[0].routingReason, 'moderator-disagreement');
    assert.equal(stage2Msgs[1].routingReason, 'mention-hop-1');
    assert.equal(stage2Msgs[1].roleId, 'innovator');
    assert.equal(stage2Msgs[2].routingReason, 'mention-hop-2');
    assert.equal(stage2Msgs[2].roleId, 'skeptic');
    assert.equal(moderatorTurnCalls, 2);

    // Verify No Stateless Amnesia: Turn 3 (skeptic's 2nd speech) still received its own Round 1 blind anchor!
    const freeDebatePrompts = capturedCalls.filter(c => c.userText.includes('你的首轮独立盲审底牌'));
    assert.ok(freeDebatePrompts.length >= 3);
    assert.match(freeDebatePrompts[2].userText, /SKEPTIC_BLIND_UNIQUE_TOKEN/);

    // Verify Dissent-Preserving Synthesis & Contract Draft
    assert.ok(finished.synthesis);
    assert.ok(finished.synthesis.preservedDissent.length >= 1);
    assert.match(finished.synthesis.preservedDissent[0], /梯度饱和/);
    assert.deepEqual(finished.synthesis.draftContract.immutablePaths, ['eval.py']);

    // Verify Post-Experiment Empirical Re-Deliberation Loop
    moderatorTurnCalls = 0; // Allow 1 round of diagnostic discussion then converge
    const reopened = await engine.reopenWithEmpiricalResult({
      cwd,
      sessionId: 'sess-debate-1',
      debateId: record.id,
      userNote: '实测 batch=8 时验证集 RMSE 反而恶化了 3%',
      logExcerpt: 'step=200 val_rmse=0.892 (baseline 0.865)',
      extraTurns: 2,
    });
    const afterReopen = await reopened.completion;
    assert.equal(afterReopen.phase, 'completed');
    assert.equal(afterReopen.reopenCount, 1);
    assert.ok(afterReopen.messages.some(m => m.roleId === 'empirical-feedback'));
    assert.ok(events.some(e => e.type === 'debate/stream' || e.type === 'debate/message'));
    assert.ok(events.some(e => e.type === 'debate/activity'));

    // Verify identity-free Task-Only Group Chat (`mode: 'tasks'`), custom turns, anytime continue, follow-up message, and delete!
    moderatorTurnCalls = 1; // converge right after 1st moderator check so turn budget stays crisp
    const taskDebate = await engine.startDebate({
      sessionId: 'sess-tasks-1',
      cwd,
      mode: 'tasks',
      agentTasks: [
        { task: '检查 model.py 损失实现细节' },
        { task: '核对数值稳定性与边界输入' },
      ],
      maxTurns: 3,
    });
    assert.equal(taskDebate.record.mode, 'tasks');
    assert.equal(taskDebate.record.maxTurns, 3);
    assert.deepEqual(taskDebate.record.participants.map(p => p.id), ['agent1', 'agent2']);
    assert.match(taskDebate.record.topic, /分工群聊/);

    const taskFinished = await taskDebate.completion;
    assert.equal(taskFinished.phase, 'completed');

    // Anytime continue without typing a prompt (`continueDebate`)
    moderatorTurnCalls = 0; // 1 turn then converge
    const continued = await engine.continueDebate({
      cwd,
      sessionId: 'sess-tasks-1',
      debateId: taskDebate.debateId,
      extraTurns: 2,
    });
    const afterContinue = await continued.completion;
    assert.equal(afterContinue.phase, 'completed');
    assert.ok(afterContinue.messages.some(m => m.roleId === 'system' && m.text.includes('续加 2 步')));

    // Follow-up user message after completion (`sendUserMessage`)
    const followUp = await engine.sendUserMessage({
      cwd,
      sessionId: 'sess-tasks-1',
      debateId: taskDebate.debateId,
      text: '@agent1 请确认输入为空张量时的行为',
      extraTurns: 1,
    });
    assert.equal(followUp.message.roleName, '我');
    const afterFollowUp = await followUp.completion;
    assert.equal(afterFollowUp.phase, 'completed');

    // Delete group chat (`deleteDebate`)
    const delOut = await engine.deleteDebate({
      cwd,
      sessionId: 'sess-tasks-1',
      debateId: taskDebate.debateId,
    });
    assert.equal(delOut.deletedId, taskDebate.debateId);
    assert.equal(delOut.recentDebates.some(d => d.id === taskDebate.debateId), false);
  } finally {
    await rm(globalDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});
