import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DebateEngine, MAX_MENTION_HOPS } from '../src/debate-engine.js';
import { createHostRuntime } from '../src/host.js';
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

        // 3. Concise synthesis prompt (no contract draft bloat)
        if (system.includes('极简群小结')) {
          yield {
            delta: JSON.stringify({
              recommendedDirection: '使用平滑 Huber Loss 并在相同学习率下做 3-seed 消融对比',
              preservedDissent: ['红队审稿人指出 delta 超参在分布偏移下可能导致梯度饱和'],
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

    // Verify Concise Dissent-Preserving Summary WITHOUT Contract Bloat
    assert.ok(finished.synthesis);
    assert.ok(finished.synthesis.preservedDissent.length >= 1);
    assert.match(finished.synthesis.preservedDissent[0], /梯度饱和/);
    assert.equal(finished.synthesis.draftContract, undefined);
    assert.equal(finished.synthesis.falsificationCriteria, undefined);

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

    // Follow-up user message after completion (`sendUserMessage`) MUST NOT redundantly re-run full synthesis!
    const synthCallsBeforeFollowUp = capturedCalls.filter(c => c.system.includes('极简群小结')).length;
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
    const synthCallsAfterFollowUp = capturedCalls.filter(c => c.system.includes('极简群小结')).length;
    assert.equal(synthCallsAfterFollowUp, synthCallsBeforeFollowUp);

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

test('Scheduled Patrol runs streamlined single-agent check (2 LLM calls/tick), autonomously messages main session without contract bloat, and auto-stops on DONE', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-patrol-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-patrol-ws-'));
  await writeFile(path.join(cwd, 'run.log'), 'step=10 loss=0.45\n', 'utf8');

  let currentRoundScenario = 'PROGRESSING';
  let mainTurnBusy = false;
  let llmCalls = 0;
  const steeredMessages = [];
  const injectedMessages = [];

  const mockMainAgent = {
    steer(msg) { steeredMessages.push(msg); },
    inject(msg) { injectedMessages.push(msg); },
  };

  const mockCtx = {
    sessions: {
      get: () => ({
        header: { id: 'sess-patrol', cwd },
        snapshotEvents: () => (
          mainTurnBusy
            ? [{ type: 'turn/start', data: { turn: 2 } }]
            : [
              { type: 'turn/start', data: { turn: 1 } },
              { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
            ]
        ),
      }),
    },
    agents: {
      get: () => mockMainAgent,
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ system }) {
        llmCalls += 1;
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries": [{"kind": "file_stat", "path": "run.log"}]}' };
          return;
        }
        if (system.includes('极简群小结') || system.includes('你是群组交锋调度器')) {
          throw new Error('Patrol MUST NOT invoke heavy moderator routing or synthesis LLM!');
        }
        if (currentRoundScenario === 'PROGRESSING') {
          yield {
            delta: '核查正常：训练日志持续刷新中 [Verified: run.log]。\n```json\n{"verdict":"PROGRESSING","notifyMain":false,"messageToMain":""}\n```',
          };
        } else if (currentRoundScenario === 'ANOMALY') {
          yield {
            delta: '核查异常：主对话提前停止，最终产物尚未生成 [Verified: run.log]。\n```json\n{"verdict":"ANOMALY","notifyMain":true,"messageToMain":"训练脚本已停但未输出最终模型权重，请检查 run.log 并继续完成导出。"}\n```',
          };
        } else if (currentRoundScenario === 'FOLLOWUP') {
          yield {
            delta: '已按要求核实日志并同步提醒主对话检查权重保存逻辑 [Verified: run.log]。\n```json\n{"verdict":"PROGRESSING","notifyMain":true,"messageToMain":"请顺便确认最佳 checkpoint 是否已保存。"}\n```',
          };
        } else {
          yield {
            delta: '核查达标：最终产物与测试均已完成 [Verified: run.log]。\n```json\n{"verdict":"DONE","notifyMain":false,"messageToMain":""}\n```',
          };
        }
      },
    },
  };

  const runtime = createHostRuntime(mockCtx, { globalDir });
  const { debateEngine: engine, supervisorEngine } = runtime;

  try {
    // Round 1: PROGRESSING -> single patrol agent, exactly 2 LLM calls (planner + speech), clean bubble text, 0 main session disturbance
    const started = await engine.startDebate({
      sessionId: 'sess-patrol',
      cwd,
      topic: '监控长任务产物生成',
      patrol: {
        enabled: true,
        intervalMinutes: 10,
        maxRuns: 5,
      },
    });
    const r1 = await started.completion;
    assert.equal(r1.participants.length, 1);
    assert.equal(llmCalls, 2);
    assert.equal(r1.patrol.runCount, 1);
    assert.equal(r1.patrol.lastVerdict, 'PROGRESSING');
    assert.equal(r1.patrol.enabled, true);
    assert.equal(r1.synthesis, null);
    assert.equal(steeredMessages.length, 0);
    assert.equal(engine.patrolTimers.has(started.debateId), true);

    const r1AgentMsgs = r1.messages.filter(m => m.roleId !== 'system');
    assert.equal(r1AgentMsgs.length, 1);
    assert.doesNotMatch(r1AgentMsgs[0].text, /notifyMain|```json/);
    assert.match(r1AgentMsgs[0].text, /Verified: run\.log/);

    // Round 2 (timer/manual tick while main session is IDLE): ANOMALY + notifyMain=true -> wakes main session directly WITHOUT turning on SupervisorEngine!
    currentRoundScenario = 'ANOMALY';
    llmCalls = 0;
    const tick2 = await engine.continueDebate({
      cwd,
      sessionId: 'sess-patrol',
      debateId: started.debateId,
      extraTurns: 1,
      isPatrolTick: true,
    });
    const r2 = await tick2.completion;
    assert.equal(llmCalls, 2);
    assert.equal(r2.patrol.runCount, 2);
    assert.equal(r2.patrol.lastVerdict, 'ANOMALY');
    assert.equal(steeredMessages.length, 1);
    assert.match(steeredMessages[0].content[0].text, /训练脚本已停但未输出最终模型权重/);
    assert.doesNotMatch(steeredMessages[0].content[0].text, /<debate_execution_handoff/);
    assert.equal(supervisorEngine.isSessionSupervised('sess-patrol'), false);

    // User follow-up while main session is BUSY -> 1 direct reply + quiet `inject` delivery without waking/interrupting!
    currentRoundScenario = 'FOLLOWUP';
    mainTurnBusy = true;
    llmCalls = 0;
    const follow = await engine.sendUserMessage({
      cwd,
      sessionId: 'sess-patrol',
      debateId: started.debateId,
      text: '帮我再提醒主对话确认一下最佳 checkpoint 保存没',
    });
    await follow.completion;
    assert.equal(llmCalls, 2);
    assert.equal(injectedMessages.length, 1);
    assert.match(injectedMessages[0].content[0].text, /确认最佳 checkpoint/);

    // Round 3: DONE -> automatically disables timer and writes clean chronological Markdown!
    currentRoundScenario = 'DONE';
    mainTurnBusy = false;
    const tick3 = await engine.continueDebate({
      cwd,
      sessionId: 'sess-patrol',
      debateId: started.debateId,
      extraTurns: 1,
      isPatrolTick: true,
    });
    const r3 = await tick3.completion;
    assert.equal(r3.patrol.runCount, 3);
    assert.equal(r3.patrol.lastVerdict, 'DONE');
    assert.equal(r3.patrol.enabled, false);
    assert.equal(engine.patrolTimers.has(started.debateId), false);

    const patrolMd = await readFile(path.join(cwd, '.agents/debate/debates', `${started.debateId}.md`), 'utf8');
    assert.match(patrolMd, /# 定时巡检记录/);
    assert.match(patrolMd, /## 巡检时间线/);
    assert.doesNotMatch(patrolMd, /首轮物理盲审|反和稀泥终局收敛|少数派异议/);

    // Verify new defaults (60 min, 15 runs) and unlimited manual upper bounds (e.g. 50000 min > 32-bit ms limit, 99999 runs)
    const defaultPatrol = await engine.startDebate({
      sessionId: 'sess-patrol-def',
      cwd,
      topic: '默认参数校验',
      patrol: { enabled: true },
      runImmediately: false,
    });
    assert.equal(defaultPatrol.record.patrol.intervalMinutes, 60);
    assert.equal(defaultPatrol.record.patrol.maxRuns, 15);

    const hugePatrol = await engine.startDebate({
      sessionId: 'sess-patrol-huge',
      cwd,
      topic: '无上限超长巡检校验',
      patrol: { enabled: true, intervalMinutes: 50_000, maxRuns: 99_999 },
      runImmediately: false,
    });
    assert.equal(hugePatrol.record.patrol.intervalMinutes, 50_000);
    assert.equal(hugePatrol.record.patrol.maxRuns, 99_999);
    assert.equal(engine.patrolTimers.has(hugePatrol.debateId), true);
  } finally {
    engine.disposeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Auto-Advance Bot triggers on turn/end, yields on ask_user/plan/aborted gates, and dispatches tasks to Main Session or Group Chat', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-bot-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-bot-ws-'));
  await writeFile(path.join(cwd, 'api.js'), 'export const v = 1;\n', 'utf8');

  let sessionEvents = [];
  let botScenario = 'MAIN_NEXT';
  let capturedBotPrompts = [];
  const steeredMain = [];

  const mockSession = {
    header: { id: 'sess-bot', cwd },
    snapshotEvents: () => sessionEvents,
  };

  const mockCtx = {
    sessions: {
      get: () => mockSession,
    },
    agents: {
      get: () => ({
        steer(msg) {
          steeredMain.push(msg);
          sessionEvents.push({ type: 'agent/inbox/spliced', seq: 301, data: { target: 'next-step', inserted: [msg] } });
        },
      }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ system, messages }) {
        const userText = messages[0]?.content?.[0]?.text || '';
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries": []}' };
          return;
        }
        if (userText.includes('自动推进总目标与准则')) {
          capturedBotPrompts.push(`${system}\n${userText}`);
          if (botScenario === 'MAIN_NEXT') {
            yield {
              delta: '主对话已完成核心路由，下一步按建议补齐单元测试。\n```json\n{"verdict":"PROGRESSING","target":"main","message":"请按你提出的下一步第 1 项，为 api.js 编写边界单元测试并运行验证。"}\n```',
            };
          } else if (botScenario === 'GROUP_DISPATCH') {
            yield {
              delta: '当前存在缓存一致性架构取舍，先派发到群聊由多角色评估。\n```json\n{"verdict":"PROGRESSING","target":"group","message":"请评估 api.js 引入本地缓存后的失效边界与并发一致性风险"}\n```',
            };
          } else {
            yield {
              delta: '全部步骤及单测均已验证通过，任务收官。\n```json\n{"verdict":"DONE","target":"none","message":""}\n```',
            };
          }
          return;
        }
        if (system.includes('物理盲审隔离锁')) {
          yield { delta: '群成员独立评估：建议采用写穿失效策略 [Verified: api.js#L1-L1]' };
          return;
        }
        if (system.includes('你是群组交锋调度器')) {
          yield { delta: '{"action": "converge", "reason": "群内评估完成"}' };
          return;
        }
        if (system.includes('反和稀泥终局收敛')) {
          yield {
            delta: JSON.stringify({
              recommendedDirection: '采用写穿缓存方案',
              evidenceSummary: ['api.js'],
              preservedDissent: [],
              falsificationCriteria: '并发测试失败即回退',
            }),
          };
          return;
        }
        yield { delta: '收到 Bot 任务，补充评估结论。' };
      },
    },
  };

  const runtime = createHostRuntime(mockCtx, { globalDir });
  const { debateEngine: engine } = runtime;
  engine.turnEndDebounceMs = 20;

  const afterEvent = (matches, emitTurnEnd) => {
    const before = engine.onEvent;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for the bot event')), 5_000);
      engine.onEvent = (sessionId, event) => {
        before(sessionId, event);
        if (matches(event)) resolve();
      };
      emitTurnEnd();
    }).finally(() => {
      clearTimeout(timer);
      engine.onEvent = before;
    });
  };

  try {
    // Pre-create an existing ordinary group chat in workspace to verify targeted group dispatch
    const groupStarted = await engine.startDebate({
      sessionId: 'sess-bot',
      cwd,
      mode: 'tasks',
      agentTasks: [
        { task: '负责接口架构审查' },
        { task: '负责测试与边界核对' },
      ],
      maxTurns: 2,
    });
    await groupStarted.completion;

    // Start Auto-Advance Bot in standby mode (runImmediately: false) waiting for main session turn/end
    const botStarted = await engine.startDebate({
      sessionId: 'sess-bot',
      cwd,
      patrol: {
        enabled: true,
        trigger: 'turn_end',
        targetChannel: 'main',
        maxRuns: 5,
      },
      runImmediately: false,
    });
    assert.equal(botStarted.record.patrol.trigger, 'turn_end');
    assert.equal(engine.getLiveSessionSummary('sess-bot').patrolActive, true);
    const turnEnd = turn => ({ type: 'turn/end', data: { turn, reason: { kind: 'normal' } } });
    const trigger = event => () => engine.observeSessionEvent(mockSession, event);
    const waitForYield = event => afterEvent(e => e.debateId === botStarted.debateId
      && e.type === 'debate/message' && e.message.milestoneKind === 'yield', trigger(event));
    const finishBotTurn = async event => {
      await afterEvent(e => e.debateId === botStarted.debateId && e.type === 'debate/state' && e.phase === 'blind_round', trigger(event));
      const running = engine.activeRuns.get(botStarted.debateId);
      assert.ok(running?.promise, 'the bot announced a running turn');
      await running.promise;
    };

    // 1. Gate test A: Main session calls `ask_user_question` via PTC `run_code` -> Bot MUST yield!
    sessionEvents = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { name: 'run_code', args: { code: 'return await tools.ask_user_question({ questions: [] })' } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
    ];
    engine.observeSessionEvent(mockSession, sessionEvents[0]);
    engine.observeSessionEvent(mockSession, sessionEvents[1]);
    await waitForYield(sessionEvents[2]);
    assert.equal(steeredMain.length, 0);
    assert.ok(botStarted.record.messages.some(m => m.text.includes('等待你的回答')));

    // 2. Gate test B: User manually stops turn (`aborted`) -> Bot MUST yield!
    engine.observeSessionEvent(mockSession, { type: 'turn/start', data: { turn: 2 } });
    await waitForYield({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } });
    assert.equal(steeredMain.length, 0);

    // 3. Normal turn/end with long reply + trailing "下一步建议" -> Bot captures tail & dispatches next task to Main Session!
    const longPrefix = '已完成阶段一重构。\n'.repeat(40);
    const tailNextStep = '### 下一步建议\n1. 为 api.js 编写边界单元测试\n2. 更新接口文档';
    sessionEvents = [
      { type: 'turn/start', data: { turn: 3 } },
      {
        type: 'response/message',
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `${longPrefix}\n${tailNextStep}` }],
          },
        },
      },
      { type: 'turn/end', data: { turn: 3, reason: { kind: 'normal' } } },
    ];
    engine.observeSessionEvent(mockSession, sessionEvents[0]);
    await finishBotTurn(sessionEvents[2]);

    assert.equal(steeredMain.length, 1);
    assert.match(capturedBotPrompts[0], /为 api\.js 编写边界单元测试/);
    assert.match(steeredMain[0].content[0].text, /\[自动推进 Bot · 第 1 步任务安排\]/);
    assert.match(steeredMain[0].content[0].text, /编写边界单元测试/);
    const botDispatchMsg = botStarted.record.messages.find(m => m.milestoneKind === 'dispatch-main');
    assert.ok(botDispatchMsg?.mainCheckpoint, 'dispatch-main checkpoint metadata must be persisted on summary message');
    assert.equal(botDispatchMsg.mainCheckpoint.round, 1);
    assert.equal(botDispatchMsg.mainCheckpoint.isBot, true);
    assert.equal(botDispatchMsg.mainCheckpoint.mode, 'steer');
    assert.equal(botDispatchMsg.mainCheckpoint.messageId, steeredMain[0].id);
    assert.equal(botDispatchMsg.mainCheckpoint.eventSeq, 301);
    assert.equal(steeredMain[0].source['better-automation-checkpoint'].kind, 'bot');
    assert.equal(steeredMain[0].source.kind, 'user');
    assert.equal(botDispatchMsg.mainCheckpoint.header, '[自动推进 Bot · 第 1 步任务安排]');
    assert.match(botDispatchMsg.mainCheckpoint.excerpt, /编写边界单元测试/);
    assert.equal(botDispatchMsg.mainCheckpoint.turnBefore, 3);

    // 4. Switch Bot targetChannel to `group` -> next turn/end dispatches task to the Group Chat (with BOT sender badge) and does NOT steer Main Session!
    await engine.updatePatrol({
      cwd,
      sessionId: 'sess-bot',
      debateId: botStarted.debateId,
      patch: { targetChannel: 'group', targetDebateId: groupStarted.debateId },
    });
    botScenario = 'GROUP_DISPATCH';
    engine.observeSessionEvent(mockSession, { type: 'turn/start', data: { turn: 4 } });
    await finishBotTurn(turnEnd(4));

    assert.equal(steeredMain.length, 1); // Main session NOT steered!
    const updatedGroup = await engine.getSessionDebateSnapshot(cwd, 'sess-bot', groupStarted.debateId);
    assert.ok(updatedGroup.messages.some(m => m.roleBadge === 'BOT' && m.text.includes('失效边界')));
    const updatedBot = await engine.getSessionDebateSnapshot(cwd, 'sess-bot', botStarted.debateId);
    assert.ok(updatedBot.messages.some(m => m.linkedDebateId === groupStarted.debateId));

    // 5. DONE verdict -> automatically disables Bot!
    botScenario = 'DONE';
    engine.observeSessionEvent(mockSession, { type: 'turn/start', data: { turn: 5 } });
    await finishBotTurn(turnEnd(5));
    const finalBot = await engine.getSessionDebateSnapshot(cwd, 'sess-bot', botStarted.debateId);
    assert.equal(finalBot.patrol.lastVerdict, 'DONE');
    assert.equal(finalBot.patrol.enabled, false);
    assert.equal(engine.getLiveSessionSummary('sess-bot').patrolActive, false);
  } finally {
    engine.disposeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('DebateEngine guards synchronous re-entrancy, re-hydrates overdue timer patrols, and preserves patrol enabled state on empty/transient LLM errors', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-reent-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-reent-ws-'));

  let mode = 'EMPTY';
  let slowSpeechDelayMs = 0;

  const mockCtx = {
    sessions: {
      get: () => ({
        header: { id: 'sess-reent', cwd },
        snapshotEvents: () => [],
      }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ system }) {
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries": []}' };
          return;
        }
        if (slowSpeechDelayMs > 0) {
          await new Promise(r => setTimeout(r, slowSpeechDelayMs));
        }
        if (mode === 'EMPTY') {
          yield { delta: '   ' };
          return;
        }
        if (mode === 'THROW') {
          throw new Error('Upstream 503 overloaded');
        }
        yield {
          delta: '核查正常推进。\n```json\n{"verdict":"PROGRESSING","notifyMain":false,"messageToMain":""}\n```',
        };
      },
    },
  };

  let engine = new DebateEngine({ ctx: mockCtx, globalDir });
  try {
    // 1. Empty patrol LLM output treats tick as warning without burning `runCount` or marking `PROGRESSING`
    const started = await engine.startDebate({
      sessionId: 'sess-reent',
      cwd,
      topic: '核查瞬时抖动恢复',
      patrol: { enabled: true, trigger: 'timer', intervalMinutes: 5, maxRuns: 1 },
      runImmediately: true,
    });
    const rEmpty = await started.completion;
    assert.equal(rEmpty.patrol.runCount, 0);
    assert.equal(rEmpty.patrol.enabled, true);
    assert.notEqual(rEmpty.patrol.lastVerdict, 'PROGRESSING');

    // 2. Transient LLM failure on the final allowed run (`maxRuns: 1`) MUST NOT permanently disable `patrol.enabled`!
    mode = 'THROW';
    const tickErr = await engine.continueDebate({
      cwd,
      sessionId: 'sess-reent',
      debateId: started.debateId,
      extraTurns: 1,
      isPatrolTick: true,
    });
    await assert.rejects(() => tickErr.completion, /Upstream 503/);
    const rErr = await engine.getSessionDebateSnapshot(cwd, 'sess-reent', started.debateId);
    assert.equal(rErr.phase, 'error');
    assert.equal(rErr.patrol.runCount, 0);
    assert.equal(rErr.patrol.enabled, true);

    // 3. Synchronous TOCTOU `pendingLocks` coalesces duplicate patrol ticks (`skippedBusy: true`) and rejects concurrent user `continueDebate`
    mode = 'OK';
    slowSpeechDelayMs = 40;
    const [tickA, tickB] = await Promise.all([
      engine.continueDebate({ cwd, sessionId: 'sess-reent', debateId: started.debateId, extraTurns: 1, isPatrolTick: true }),
      engine.continueDebate({ cwd, sessionId: 'sess-reent', debateId: started.debateId, extraTurns: 1, isPatrolTick: true }),
    ]);
    assert.equal([tickA, tickB].filter(r => r.skippedBusy).length, 1);
    await tickA.completion;
    await tickB.completion;

    const grpForLock = await engine.startDebate({
      sessionId: 'sess-reent',
      cwd,
      mode: 'tasks',
      agentTasks: [{ task: '检查并发重入锁' }],
      maxTurns: 1,
    });
    await grpForLock.completion;
    const [contA, contB] = await Promise.allSettled([
      engine.continueDebate({ cwd, sessionId: 'sess-reent', debateId: grpForLock.debateId, extraTurns: 1, isPatrolTick: false }),
      engine.continueDebate({ cwd, sessionId: 'sess-reent', debateId: grpForLock.debateId, extraTurns: 1, isPatrolTick: false }),
    ]);
    assert.equal([contA, contB].filter(r => r.status === 'fulfilled').length, 1);
    assert.equal([contA, contB].filter(r => r.status === 'rejected').length, 1);
    for (const r of [contA, contB]) {
      if (r.status === 'fulfilled') await r.value.completion;
    }
    slowSpeechDelayMs = 0;

    // 4. Re-hydration after Host restart re-arms active timer patrols from disk
    const persisted = await engine.startDebate({
      sessionId: 'sess-reent',
      cwd,
      topic: '重启后恢复定时巡检',
      patrol: { enabled: true, trigger: 'timer', intervalMinutes: 15, maxRuns: 5 },
      runImmediately: false,
    });
    assert.equal(engine.patrolTimers.has(persisted.debateId), true);
    engine.disposeAll();
    assert.equal(engine.patrolTimers.size, 0);

    engine = new DebateEngine({ ctx: mockCtx, globalDir });
    await engine.rehydrateWorkspacePatrols(cwd, 'sess-reent');
    assert.equal(engine.patrolTimers.has(persisted.debateId), true);
  } finally {
    engine.disposeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Scheduled Patrol records busy inject mainCheckpoint and extractRecordMilestones exposes checkpoint for timeline', async () => {
  const { extractRecordMilestones } = await import('../src/record-summary.js');
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-patrol-ckpt-global-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'dad-patrol-ckpt-ws-'));
  const injected = [];

  const mockCtx = {
    sessions: {
      get: () => ({
        header: { id: 'sess-patrol-ckpt', cwd },
        snapshotEvents: () => [
          { type: 'turn/start', data: { turn: 2 } },
          { type: 'assistant/message', data: { id: 'msg_asst_anchor_2' } },
          ...injected.map(msg => ({ type: 'agent/inbox/spliced', seq: 201, data: { target: 'next-step', inserted: [msg] } })),
        ],
      }),
    },
    agents: {
      get: () => ({
        inject(msg) { injected.push(msg); },
      }),
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ system }) {
        if (system.includes('只读取证规划器')) {
          yield { delta: '{"queries": []}' };
          return;
        }
        yield {
          delta: '检测到测试进程卡住，提醒主对话检查超时配置。\n```json\n{"verdict":"ANOMALY","notifyMain":true,"messageToMain":"请检查 worker 超时参数并重启卡住的子任务。"}\n```',
        };
      },
    },
  };

  const runtime = createHostRuntime(mockCtx, { globalDir });
  try {
    const started = await runtime.debateEngine.startDebate({
      sessionId: 'sess-patrol-ckpt',
      cwd,
      topic: '巡检后台构建进度',
      patrol: { enabled: true, trigger: 'timer', intervalMinutes: 10, maxRuns: 4 },
      runImmediately: true,
    });
    const rec = await started.completion;
    assert.equal(injected.length, 1);
    const ckptMsg = rec.messages.find(m => m.milestoneKind === 'dispatch-main');
    assert.ok(ckptMsg?.mainCheckpoint);
    assert.equal(ckptMsg.mainCheckpoint.isBot, false);
    assert.equal(ckptMsg.mainCheckpoint.mode, 'inject');
    assert.equal(ckptMsg.mainCheckpoint.eventSeq, 201);
    assert.equal(injected[0].source['better-automation-checkpoint'].mode, 'inject');
    assert.notEqual(injected[0].source.kind, 'user');
    assert.equal(ckptMsg.mainCheckpoint.anchorMessageId, 'msg_asst_anchor_2');
    assert.equal(ckptMsg.mainCheckpoint.turnBefore, 2);
    assert.equal(ckptMsg.mainCheckpoint.header, '[定时巡检 · 第 1 次巡检跟进提醒]');

    const milestones = extractRecordMilestones(rec);
    const dispatchMilestone = milestones.find(m => m.kind === 'dispatch-main');
    assert.ok(dispatchMilestone?.mainCheckpoint);
    assert.equal(dispatchMilestone.mainCheckpoint.anchorMessageId, 'msg_asst_anchor_2');
  } finally {
    runtime.debateEngine.disposeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Multi-main-session orchestration discovers hot/cold cross-workspace sessions, isolates per-seat evidence & routes, mirrors records without path leaks, and flushes cold handoffs on wake', async () => {
  const globalDir = await mkdtemp(path.join(os.tmpdir(), 'dad-multisess-global-'));
  const baseTmp = await mkdtemp(path.join(os.tmpdir(), 'dad-multisess-root-'));
  const wsFrontend = path.join(baseTmp, 'ws-frontend');
  const wsBackend = path.join(baseTmp, 'ws-backend');
  await rm(wsFrontend, { recursive: true, force: true });
  await rm(wsBackend, { recursive: true, force: true });
  await writeFile(path.join(baseTmp, '.keep'), '', 'utf8');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(wsFrontend, 'src'), { recursive: true });
  await mkdir(path.join(wsBackend, 'api'), { recursive: true });
  await writeFile(path.join(wsFrontend, 'src', 'ui.ts'), 'export const payloadVersion = "v2";\n', 'utf8');
  await writeFile(path.join(wsBackend, 'api', 'routes.ts'), 'export const acceptVersion = "v2";\n', 'utf8');

  const steeredFrontend = [];
  const steeredBackend = [];
  let backendAgentOnline = false;

  const liveSessions = new Map([
    ['sess-fe', {
      header: { id: 'sess-fe', cwd: wsFrontend, origin: 'main', createdAt: '2026-11-30T08:00:00Z' },
      title: '前端表单状态重构',
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { content: '请重构提交载荷为 v2 结构' } },
        { type: 'request/header', data: { header: { config: { provider: 'openai', model: 'gpt-4.1' } } } },
        {
          type: 'response/message',
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: '已在 src/ui.ts 定义 payloadVersion = v2。' }],
            },
          },
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
      ],
    }],
    ['sub-fe-1', {
      header: {
        id: 'sub-fe-1',
        cwd: wsFrontend,
        origin: 'subagent',
        parentSession: 'sess-fe',
        agentPreset: 'explore',
        delegationDepth: 1,
      },
      title: '扫描组件引用',
      snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
    }],
  ]);

  const coldBackendHeader = {
    id: 'sess-be',
    cwd: wsBackend,
    origin: 'main',
    title: '后端鉴权与路由升级',
    createdAt: '2026-11-30T07:30:00Z',
  };
  const coldBackendEvents = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: '升级 /api/submit 兼容 v2 载荷并校验签名' } },
    { type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'claude-sonnet-4' } } } },
    {
      type: 'response/message',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '已在 api/routes.ts 切换 acceptVersion = v2。' }],
        },
      },
    },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
  ];

  const capturedRoutesAndPrompts = [];
  let modStep = 0;

  const mockCtx = {
    sessions: {
      get: id => liveSessions.get(id),
      values: () => liveSessions.values(),
    },
    sessionPersistence: {
      async stat(id) {
        if (id === 'sess-be') return { header: coldBackendHeader };
        if (id === 'side-ignored') return { header: { id: 'side-ignored', cwd: wsBackend, origin: 'subagent', parentSession: 'sess-be', title: 'Side: 临时旁路问答' } };
        return null;
      },
      async open(id, mode) {
        assert.equal(mode, 'read');
        if (id === 'sess-be') {
          return {
            header: coldBackendHeader,
            async read() {
              return { events: coldBackendEvents };
            },
            async close() {},
          };
        }
        if (id === 'side-ignored') {
          return {
            header: { id: 'side-ignored', cwd: wsBackend, origin: 'subagent', parentSession: 'sess-be', title: 'Side: 临时旁路问答' },
            async read() {
              return {
                events: [
                  { type: 'turn/start', data: { turn: 1 } },
                  { type: 'turn/end', data: { turn: 1, reason: { kind: 'normal' } } },
                ],
              };
            },
            async close() {},
          };
        }
        throw new Error('unknown cold session');
      },
    },
    workspaceRegistry: {
      list: () => [
        { id: 'reg-fe', path: wsFrontend, name: 'ws-frontend', sessions: ['sess-fe'] },
        { id: 'reg-be', path: wsBackend, name: 'ws-backend', sessions: ['sess-be', 'side-ignored'] },
      ],
    },
    agents: {
      get(id) {
        if (id === 'sess-fe') {
          return {
            session: liveSessions.get('sess-fe'),
            steer(msg) { steeredFrontend.push(msg); },
          };
        }
        if (id === 'sess-be' && backendAgentOnline) {
          return {
            session: { header: coldBackendHeader },
            steer(msg) { steeredBackend.push(msg); },
          };
        }
        return null;
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    llm: {
      async *stream({ provider, model, system, messages }) {
        const userText = messages[0]?.content?.[0]?.text || '';
        capturedRoutesAndPrompts.push({ route: `${provider}/${model}`, system, userText });

        if (system.includes('只读取证规划器')) {
          if (system.includes('你是「[ws-frontend]')) {
            yield { delta: '{"queries": [{"kind": "read", "path": "src/ui.ts", "startLine": 1, "endLine": 5}]}' };
          } else {
            yield { delta: '{"queries": [{"kind": "read", "path": "api/routes.ts", "startLine": 1, "endLine": 5}]}' };
          }
          return;
        }

        if (system.includes('物理盲审隔离锁')) {
          if (system.includes('（@agent1）')) {
            yield { delta: '前端已将提交协议升级为 v2 [Verified: src/ui.ts#L1-L1]，请后端确认路由兼容 @agent2' };
          } else {
            yield { delta: '后端路由已支持 v2 校验 [Verified: api/routes.ts#L1-L1]，建议补充错误码枚举 [Hypothesis]' };
          }
          return;
        }

        if (system.includes('你是群组交锋调度器')) {
          modStep += 1;
          if (modStep === 1) {
            yield { delta: '{"action": "speak", "speakTo": "agent2", "focusQuestion": "请对齐 v2 错误码结构"}' };
          } else {
            yield { delta: '{"action": "converge", "reason": "前后端接口契约已对齐"}' };
          }
          return;
        }

        if (system.includes('极简群小结')) {
          yield {
            delta: JSON.stringify({
              recommendedDirection: '前后端统一使用 payloadVersion=v2 并对齐 422 字段校验错误码',
              preservedDissent: ['需在灰度阶段保留 v1 兜底解析 24 小时'],
              sessionActions: [
                { sessionId: 'sess-fe', roleId: 'agent1', summary: '在 src/ui.ts 补充 422 字段级错误提示映射' },
                { sessionId: 'sess-be', roleId: 'agent2', summary: '在 api/routes.ts 输出标准 422 错误码并保留 v1 兼容分支' },
              ],
            }),
          };
          return;
        }

        yield { delta: '同意统一采用 422 错误结构 [Verified: api/routes.ts#L1-L1]。' };
      },
    },
  };

  const sseBySession = new Map();
  const runtime = createHostRuntime(mockCtx, { globalDir });
  runtime.sseHub.subscribe('sess-fe', { write() {}, end() {} });
  runtime.sseHub.subscribe('sess-be', { write() {}, end() {} });
  const origPublish = runtime.sseHub.publish.bind(runtime.sseHub);
  runtime.sseHub.publish = (sid, ev) => {
    const arr = sseBySession.get(sid) || [];
    arr.push(ev);
    sseBySession.set(sid, arr);
    origPublish(sid, ev);
  };

  try {
    // Pre-create a companion scheduled patrol on cold backend session to verify companion discovery on peerMains!
    await runtime.debateEngine.startDebate({
      sessionId: 'sess-be',
      cwd: wsBackend,
      topic: '巡检后端压测日志',
      patrol: { enabled: true, trigger: 'timer', intervalMinutes: 30, maxRuns: 8 },
      runImmediately: false,
    });

    // 1. Candidate main session discovery: includes hot same-ws + cold cross-ws, excludes subagents & Side: chats, leaks zero paths
    const candidates = await runtime.listSessionsForOrchestration({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
    });
    assert.deepEqual(candidates.map(c => c.id), ['sess-fe', 'sess-be']);
    assert.equal(candidates[0].isCurrent, true);
    assert.equal(candidates[0].isSameWorkspace, true);
    assert.equal(candidates[0].workspaceLabel, 'ws-frontend');
    assert.equal(candidates[1].isSameWorkspace, false);
    assert.equal(candidates[1].isLive, false);
    assert.equal(candidates[1].workspaceLabel, 'ws-backend');
    assert.match(candidates[0].workspaceKey, /^ws_[0-9a-f]{10}$/);
    assert.equal(JSON.stringify(candidates).includes(wsFrontend), false);
    assert.equal(JSON.stringify(candidates).includes(wsBackend), false);

    // 2. Start multi-main-session group chat with blank optional task prompts
    const started = await runtime.debateEngine.startDebate({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
      mode: 'tasks',
      agentTasks: [
        {
          linkedSessionId: 'sess-fe',
          sessionTitle: candidates[0].title,
          workspaceKey: candidates[0].workspaceKey,
          workspaceLabel: candidates[0].workspaceLabel,
          task: '',
        },
        {
          linkedSessionId: 'sess-be',
          sessionTitle: candidates[1].title,
          workspaceKey: candidates[1].workspaceKey,
          workspaceLabel: candidates[1].workspaceLabel,
          task: '',
        },
      ],
      maxTurns: 4,
    });
    const finished = await started.completion;
    assert.equal(finished.phase, 'completed');
    assert.deepEqual(finished.linkedSessionIds, ['sess-fe', 'sess-be']);
    assert.equal(finished.synthesis?.sessionActions?.length, 2);

    // Verify per-seat linked session context injection & automatic model-route following
    const blindSpeeches = capturedRoutesAndPrompts.filter(c => c.system.includes('物理盲审隔离锁'));
    assert.equal(blindSpeeches.length, 2);
    const feSpeech = blindSpeeches.find(c => c.system.includes('（@agent1）'));
    const beSpeech = blindSpeeches.find(c => c.system.includes('（@agent2）'));
    assert.ok(feSpeech && beSpeech);
    assert.match(feSpeech.system, /<linked_session_context>[\s\S]*payloadVersion = v2/);
    assert.match(beSpeech.system, /<linked_session_context>[\s\S]*acceptVersion = v2/);
    assert.equal(feSpeech.route, 'openai/gpt-4.1');
    assert.equal(beSpeech.route, 'anthropic/claude-sonnet-4');

    // Verify cross-workspace citation tags & multi-session SSE fan-out
    assert.ok(finished.verifiedPathRegistry.includes('ws-frontend:src/ui.ts'));
    assert.ok(finished.verifiedPathRegistry.includes('ws-backend:api/routes.ts'));
    assert.ok((sseBySession.get('sess-fe') || []).some(e => e.type === 'debate/message'));
    assert.ok((sseBySession.get('sess-be') || []).some(e => e.type === 'debate/message'));

    // Verify mirrored persistence across BOTH workspaces + global converged mirror & strict zero host path leakage!
    const feJsonRaw = await readFile(path.join(wsFrontend, '.agents/debate/debates', `${started.debateId}.json`), 'utf8');
    const beJsonRaw = await readFile(path.join(wsBackend, '.agents/debate/debates', `${started.debateId}.json`), 'utf8');
    const globalMirrorRaw = await readFile(path.join(globalDir, 'converged-debates', `${started.debateId}.json`), 'utf8');
    const feMdRaw = await readFile(path.join(wsFrontend, '.agents/debate/debates', `${started.debateId}.md`), 'utf8');
    assert.equal(feJsonRaw, beJsonRaw);
    assert.equal(feJsonRaw, globalMirrorRaw);
    for (const rawContent of [feJsonRaw, globalMirrorRaw, feMdRaw]) {
      assert.equal(rawContent.includes(wsFrontend), false, 'Persisted artifact must NEVER contain local workspace path');
      assert.equal(rawContent.includes(wsBackend), false, 'Persisted artifact must NEVER contain peer workspace path');
      assert.equal(rawContent.includes(baseTmp), false, 'Persisted artifact must NEVER contain parent temp path');
      assert.equal(rawContent.includes(globalDir), false, 'Persisted artifact must NEVER contain globalDir path');
    }
    assert.match(feMdRaw, /各参会主会话专属执行事项/);

    // Enable supervision on `sess-fe` so we can verify cross-session supervision state symmetry as well
    await runtime.supervisorEngine.setSupervisionActive('sess-fe', true, {
      cwd: wsFrontend,
      contractPatch: { objective: '保持前端接口向后兼容' },
    });

    // 3. Multi-target handoff: live `sess-fe` steers immediately; cold `sess-be` queues into `pending-handoffs.json`
    const handoffOut = await runtime.handoffDebateToSession({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
      debateId: started.debateId,
      targetSessionIds: ['sess-fe', 'sess-be'],
    });
    assert.equal(handoffOut.deliveredCount, 1);
    assert.equal(handoffOut.queuedCount, 1);
    assert.equal(steeredFrontend.length, 1);
    assert.equal(steeredBackend.length, 0);
    assert.match(steeredFrontend[0].content[0].text, /本主会话专属执行事项[\s\S]*422 字段级错误提示映射/);
    assert.equal(handoffOut.pendingHandoffs.length, 1);
    assert.equal(handoffOut.pendingHandoffs[0].targetSessionId, 'sess-be');

    // Create single-session group chats on BOTH `sess-fe` (1 group) and `sess-be` (2 groups) to verify cross-session group sync!
    const feLocalGroup = await runtime.debateEngine.startDebate({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
      mode: 'free',
      topic: '前端组件表单校验会诊',
      maxTurns: 2,
    });
    await feLocalGroup.completion;
    const beLocalGroup1 = await runtime.debateEngine.startDebate({
      sessionId: 'sess-be',
      cwd: wsBackend,
      mode: 'free',
      topic: '后端鉴权幂等策略会诊',
      maxTurns: 2,
    });
    await beLocalGroup1.completion;
    const beLocalGroup2 = await runtime.debateEngine.startDebate({
      sessionId: 'sess-be',
      cwd: wsBackend,
      mode: 'free',
      topic: '后端限流降级评审',
      maxTurns: 2,
    });
    await beLocalGroup2.completion;

    // Verify canonical & symmetric `buildSessionOrchestration` across BOTH sessions (identical order & companion snapshots, zero paths!)
    const orchFromFe = await runtime.buildSessionOrchestration('sess-fe', { cwd: wsFrontend });
    const orchFromBe = await runtime.buildSessionOrchestration('sess-be', { cwd: wsBackend });

    assert.deepEqual(orchFromFe.canonicalMainSessions.map(u => u.id), ['sess-fe', 'sess-be']);
    assert.deepEqual(orchFromBe.canonicalMainSessions.map(u => u.id), ['sess-fe', 'sess-be']);
    assert.deepEqual(orchFromFe.canonicalMainSessions.map(u => u.isCurrent), [true, false]);
    assert.deepEqual(orchFromBe.canonicalMainSessions.map(u => u.isCurrent), [false, true]);
    assert.deepEqual(
      orchFromFe.canonicalMainSessions.map(u => u.workspaceLabel),
      orchFromBe.canonicalMainSessions.map(u => u.workspaceLabel),
    );
    assert.equal(orchFromFe.peerMains.length, 1);
    assert.equal(orchFromFe.peerMains[0].id, 'sess-be');
    assert.equal(orchFromFe.peerMains[0].handoffReceipt?.status, 'queued');
    assert.equal(orchFromFe.peerMains[0].companions?.triggers?.length, 1);
    // Cold `Side: 临时旁路问答` on `sess-be` is discovered and synced to `sess-fe`!
    assert.equal(orchFromFe.peerMains[0].companions?.sidechats?.length, 1);
    assert.equal(orchFromFe.peerMains[0].companions?.sidechats?.[0]?.id, 'side-ignored');
    assert.equal(orchFromFe.peerMains[0].companions?.sidechats?.[0]?.title, '临时旁路问答');
    assert.equal(orchFromFe.peerMains[0].companions?.sidechats?.[0]?.turnCount, 1);
    // Both single-session group chats on `sess-be` are synced to `sess-fe` (excluding the converged hub)!
    assert.equal(orchFromFe.peerMains[0].companions?.groups?.length, 2);
    assert.deepEqual(
      orchFromFe.peerMains[0].companions.groups.map(g => g.id).sort(),
      [beLocalGroup1.debateId, beLocalGroup2.debateId].sort(),
    );
    assert.equal(JSON.stringify(orchFromFe).includes(wsBackend), false);

    assert.equal(orchFromBe.peerMains.length, 1);
    assert.equal(orchFromBe.peerMains[0].id, 'sess-fe');
    assert.equal(orchFromBe.peerMains[0].companions?.subagents?.length, 1);
    assert.equal(orchFromBe.peerMains[0].companions?.groups?.length, 1);
    assert.equal(orchFromBe.peerMains[0].companions?.groups?.[0]?.id, feLocalGroup.debateId);
    assert.equal(orchFromBe.peerMains[0].companions?.supervise?.active, true);
    assert.equal(orchFromBe.peerMains[0].companions?.supervise?.contractObjective, '保持前端接口向后兼容');
    assert.equal(JSON.stringify(orchFromBe).includes(wsFrontend), false);

    // Canonical symmetry check: `canonicalMainSessions` companions (`sidechats` & `groups`) match 100% between both windows!
    assert.deepEqual(
      orchFromFe.canonicalMainSessions.map(u => u.companions.sidechats.map(s => s.id)),
      orchFromBe.canonicalMainSessions.map(u => u.companions.sidechats.map(s => s.id)),
    );
    assert.deepEqual(
      orchFromFe.canonicalMainSessions.map(u => u.companions.groups.map(g => g.id)),
      orchFromBe.canonicalMainSessions.map(u => u.companions.groups.map(g => g.id)),
    );

    // Cross-workspace local group snapshot lookup: `sess-fe` can open `sess-be`'s single-session group chat without path leaks!
    const crossLoadedBeGroup = await runtime.resolveDebateSnapshotAcrossCluster(wsFrontend, 'sess-fe', beLocalGroup1.debateId);
    assert.equal(crossLoadedBeGroup?.id, beLocalGroup1.debateId);
    assert.equal(crossLoadedBeGroup?.topic, '后端鉴权幂等策略会诊');
    assert.equal(JSON.stringify(crossLoadedBeGroup).includes(wsBackend), false);

    // Client-reported companion hints propagate immediately across converged sessions!
    const orchWithHint = await runtime.buildSessionOrchestration('sess-fe', {
      cwd: wsFrontend,
      clientCompanionHints: [
        { id: 'side-fe-hint-1', parentSession: 'sess-fe', isSidechat: true, title: 'Side: 即时前端旁路草稿', isTurnActive: true },
      ],
    });
    assert.ok(orchWithHint.sidechats.some(s => s.id === 'side-fe-hint-1' && s.title === '即时前端旁路草稿'));
    const orchBeAfterHint = await runtime.buildSessionOrchestration('sess-be', { cwd: wsBackend });
    assert.ok(orchBeAfterHint.peerMains[0].companions.sidechats.some(s => s.id === 'side-fe-hint-1'));

    // Updating a single-session group chat on `sess-be` triggers cluster SSE `orchestration/session` broadcast to `sess-fe`!
    sseBySession.set('sess-fe', []);
    const beExtraGroup = await runtime.debateEngine.startDebate({
      sessionId: 'sess-be',
      cwd: wsBackend,
      mode: 'free',
      topic: '后端慢查询索引评估',
      maxTurns: 2,
    });
    await beExtraGroup.completion;
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.ok(
      (sseBySession.get('sess-fe') || []).some(e => e.type === 'orchestration/session'),
      'Single-session group chat state change on peer session must broadcast orchestration/session to converged cluster',
    );

    // 4. Cancel pending handoff, then re-queue and verify auto-flush when cold `sess-be` wakes up!
    const canceled = await runtime.cancelPendingHandoff({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
      targetSessionId: 'sess-be',
      debateId: started.debateId,
    });
    assert.equal(canceled.removed, true);
    assert.equal(canceled.pendingHandoffs.length, 0);
    assert.equal(canceled.activeDebate?.handoffReceipts?.['sess-be'], undefined);

    // Re-dispatch to cold `sess-be`, then bring `sess-be` agent online and flush!
    await runtime.handoffDebateToSession({
      sessionId: 'sess-fe',
      cwd: wsFrontend,
      debateId: started.debateId,
      targetSessionIds: ['sess-be'],
    });
    backendAgentOnline = true;
    const flushed = await runtime.flushPendingHandoffsForSession('sess-be');
    assert.equal(flushed.length, 1);
    assert.equal(steeredBackend.length, 1);
    assert.match(steeredBackend[0].content[0].text, /标准 422 错误码并保留 v1 兼容分支/);

    const updatedInBe = JSON.parse(
      await readFile(path.join(wsBackend, '.agents/debate/debates', `${started.debateId}.json`), 'utf8'),
    );
    assert.equal(updatedInBe.handoffReceipts?.['sess-be']?.status, 'delivered');
    assert.equal(updatedInBe.handoffReceipts?.['sess-be']?.flushedFromQueue, true);
  } finally {
    runtime.debateEngine.disposeAll();
    runtime.supervisorEngine.disposeAll();
    runtime.sseHub.closeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Same-workspace multi-main-session orchestration preserves 2nd+ session upstream triggers & sidechats beyond 15 workspace records', async () => {
  const baseTmp = await mkdtemp(path.join(os.tmpdir(), 'dad-samews-multi-'));
  const globalDir = path.join(baseTmp, 'global-data');
  const wsShared = path.join(baseTmp, 'shared-repo');
  await mkdir(path.join(wsShared, '.agents', 'debate', 'debates'), { recursive: true });
  await mkdir(globalDir, { recursive: true });

  const persistedHeaders = new Map([
    ['sess-main-1', { id: 'sess-main-1', cwd: wsShared, origin: 'main', title: '主会话一 · 接口重构' }],
    ['sess-main-2', { id: 'sess-main-2', cwd: wsShared, origin: 'main', title: '主会话二 · 数据迁移' }],
    ['side-main-1', { id: 'side-main-1', cwd: wsShared, origin: 'subagent', parentSession: 'sess-main-1', title: 'Side: 主一旁路核对' }],
    ['side-main-2', { id: 'side-main-2', cwd: wsShared, origin: 'subagent', parentSessionId: 'sess-main-2', title: 'Side: 主二迁移核查' }],
  ]);

  const liveSessions = new Map([
    ['sess-main-1', { header: persistedHeaders.get('sess-main-1'), snapshotEvents: () => [] }],
    ['sess-main-2', { header: persistedHeaders.get('sess-main-2'), snapshotEvents: () => [] }],
    ['side-main-1', { header: persistedHeaders.get('side-main-1'), snapshotEvents: () => [] }],
  ]);

  const ctx = {
    get(name) {
      if (name === 'sessions') return liveSessions;
      if (name === 'workspaceRegistry') {
        return {
          list: () => [{ id: 'shared', path: wsShared, title: 'SharedRepo', sessions: [...persistedHeaders.keys()] }],
        };
      }
      if (name === 'sessionPersistence') {
        return {
          async stat(id) {
            const h = persistedHeaders.get(id);
            return h ? { header: h } : null;
          },
          async open(id) {
            const h = persistedHeaders.get(id);
            return { header: h || null, async read() { return { events: [] }; }, async close() {} };
          },
        };
      }
      return undefined;
    },
  };

  const runtime = createHostRuntime(ctx, { globalDir });
  try {
    const { saveDebateRecord } = await import('../src/storage.js');
    // Write patrol records for BOTH main sessions first (older mtime), then 18 newer normal debates so >15 records exist!
    await saveDebateRecord(wsShared, {
      id: 'patrol_m1',
      sessionId: 'sess-main-1',
      topic: '主一自动推进单测',
      phase: 'waiting_patrol',
      patrol: { enabled: true, trigger: 'turn_end', runCount: 1, maxRuns: 10 },
      updatedAt: '2026-12-01T08:00:00Z',
    });
    await saveDebateRecord(wsShared, {
      id: 'patrol_m2',
      sessionId: 'sess-main-2',
      topic: '主二定时巡检迁移进度',
      phase: 'waiting_patrol',
      patrol: { enabled: true, trigger: 'timer', intervalMinutes: 30, runCount: 2, maxRuns: 12 },
      updatedAt: '2026-12-01T08:05:00Z',
    });

    for (let i = 0; i < 16; i += 1) {
      await saveDebateRecord(wsShared, {
        id: `filler_grp_${i}`,
        sessionId: 'sess-main-1',
        topic: `日常讨论 ${i}`,
        phase: 'completed',
        updatedAt: `2026-12-01T09:${String(i).padStart(2, '0')}:00Z`,
      });
    }

    const convergedRec = {
      id: 'grp_shared_conv',
      sessionId: 'sess-main-1',
      topic: '接口与迁移联合对齐',
      phase: 'completed',
      linkedSessionIds: ['sess-main-1', 'sess-main-2'],
      participants: [
        { id: 'agent1', linkedSessionId: 'sess-main-1', sessionTitle: '主会话一 · 接口重构', workspaceLabel: 'SharedRepo' },
        { id: 'agent2', linkedSessionId: 'sess-main-2', sessionTitle: '主会话二 · 数据迁移', workspaceLabel: 'SharedRepo' },
      ],
      updatedAt: '2026-12-01T10:00:00Z',
    };
    await saveDebateRecord(wsShared, convergedRec);

    // Simulate overview passing a truncated 15-item recentDebates slice that omitted patrol_m2!
    const orch = await runtime.buildSessionOrchestration('sess-main-1', {
      cwd: wsShared,
      recentDebates: [convergedRec],
    });
    assert.deepEqual(orch.canonicalMainSessions.map(u => u.id), ['sess-main-1', 'sess-main-2']);
    const unit1 = orch.canonicalMainSessions[0];
    const unit2 = orch.canonicalMainSessions[1];
    assert.ok(unit1.companions.triggers.some(tr => tr.id === 'patrol_m1'), '1st main session keeps its upstream trigger');
    assert.ok(unit2.companions.triggers.some(tr => tr.id === 'patrol_m2'), '2nd main session must also load its upstream trigger');
    assert.ok(unit1.companions.sidechats.some(sc => sc.id === 'side-main-1'), '1st main session keeps its sidechat');
    assert.ok(unit2.companions.sidechats.some(sc => sc.id === 'side-main-2'), '2nd main session must also discover its cold sidechat');

    // Live SSE sync refresh must preserve & refresh 2nd main session triggers too!
    runtime.debateEngine.patrolRecords.set('patrol_m2_live', {
      id: 'patrol_m2_live',
      sessionId: 'sess-main-2',
      topic: '主二实时追加Bot',
      phase: 'waiting_patrol',
      patrol: { enabled: true, trigger: 'turn_end', runCount: 0, maxRuns: 8 },
    });
    const syncOrch = runtime.getSyncSessionOrchestration('sess-main-1');
    const syncUnit2 = syncOrch.canonicalMainSessions.find(u => u.id === 'sess-main-2');
    assert.ok(syncUnit2?.companions?.triggers?.some(tr => tr.id === 'patrol_m2_live'));
  } finally {
    runtime.debateEngine.disposeAll();
    runtime.supervisorEngine.disposeAll();
    runtime.sseHub.closeAll();
    await rm(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
