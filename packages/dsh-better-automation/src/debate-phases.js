import { streamRoleLlm } from './model-router.js';
import { buildTopicFocusedSystemPrompt } from './roles-presets.js';
import { extractFirstJsonObject, stripPatrolControlBlock, parsePatrolAgentOutput } from './debate-output.js';

export const MAX_MENTION_HOPS = 2;

export async function runPatrolTurn(run, actions) {
    await actions.waitIfPaused(run);
    if (run.abortController.signal.aborted) return;

    const { record, roster } = run;
    const role = roster.participants[0];
    if (!role) return;

    const isBotMode = record.patrol?.trigger === 'turn_end';
    const targetChannel = record.patrol?.targetChannel || 'main';
    const userFollowUp = run.pendingUserMessages.splice(0).map(m => m.text).join('\n').trim();
    const isTick = !userFollowUp;
    const goal = role.task || record.sharedGoal || record.topic;

    const historyLines = record.messages
      .slice(-6)
      .filter(m => !(isTick && m.roleId === 'system' && m.patrolRound === run.patrolRound))
      .map((m) => {
        if (m.roleId === 'system') return `[系统] ${m.text}`;
        if (m.roleId === 'user') return `[用户] ${m.text}`;
        return `[前序记录] ${m.text.slice(0, 220)}`;
      })
      .join('\n');

    const system = buildTopicFocusedSystemPrompt(role, {
      topic: record.topic,
      workspaceBrief: record.workspaceBrief,
      lightweight: true,
    });

    const channelRule = !isBotMode || targetChannel === 'main'
      ? '- `target`：需要向主对话下发任务/提醒时填 `"main"`，否则填 `"none"`。'
      : targetChannel === 'group'
        ? '- `target`：当前已锁定派发到群组聊天，需要派发下一步研讨任务时填 `"group"`，无需派发填 `"none"`。'
        : '- `target`：常规明确执行步填 `"main"`（发给主对话直接执行）；遇到架构分歧、复杂方案评估或疑难问题需多视角研讨时填 `"group"`（发到群组聊天讨论）；无需派发填 `"none"`。';

    const userPrompt = isBotMode
      ? [
        `**自动推进总目标与准则**：${goal}`,
        historyLines ? `\n**近期已推进记录（切勿重复派发已完成事项）**：\n${historyLines}` : '',
        userFollowUp
          ? `\n**用户补充指令/追问（请直接回应并按需派发任务）**：\n${userFollowUp}`
          : '\n主对话刚刚结束一轮输出。请结合 `<workspace_snapshot>` 中主对话最新回复（特别是末尾列出的下一步建议/待办）与工作区代码状态，决定并安排下一项具体任务。',
        '\n输出格式要求（严格遵守）：',
        '1. 先用 2~4 行简明中文说明当前进展判断与本步安排理由（拒绝客套寒暄）。',
        '2. 在末尾紧跟一个 JSON 代码块输出派发指令：',
        '```json',
        `{"verdict":"PROGRESSING","target":"${targetChannel === 'group' ? 'group' : 'main'}","message":"下一步要执行或讨论的具体任务内容"}`,
        '```',
        '- `verdict`：整体目标已全部完成且验证闭环填 `"DONE"`（自动停止）；继续推进填 `"PROGRESSING"`；遇到需人工介入的阻塞填 `"ANOMALY"`。',
        channelRule,
        '- `message`：直接写给目标接收方的清晰、可执行任务指令（当 `target` 为 `"none"` 或 `verdict` 为 `"DONE"` 时填 `""`）。',
      ].filter(Boolean).join('\n')
      : [
        `**巡检目标与要求**：${goal}`,
        historyLines ? `\n**近期巡检上下文（避免重复催促相同事项）**：\n${historyLines}` : '',
        userFollowUp
          ? `\n**用户补充指令/追问（请直接回应并按需跟进）**：\n${userFollowUp}`
          : '\n请核查当前最新执行进展、代码/产物状态或运行日志，给出本轮简明巡检结论。',
        '\n输出格式要求（严格遵守）：',
        '1. 先用 2~4 行简明中文直接汇报核查结果与关键依据（拒绝客套套话与未实测的长篇假设清单）。',
        '2. 在末尾紧跟一个 JSON 代码块，自行决定是否向主对话 Agent 发送消息：',
        '```json',
        '{"verdict":"PROGRESSING","notifyMain":false,"messageToMain":""}',
        '```',
        '- `verdict`：目标已全部达成填 `"DONE"`（自动停止定时巡检）；正常推进填 `"PROGRESSING"`；停滞、报错或偏离目标填 `"ANOMALY"`。',
        '- `notifyMain`：主对话正在正常运行且无偏离、或无需干预时填 `false`；若主对话未完成目标就提前停下、遇到报错停滞、偏离要求，或用户要求转达主对话，填 `true` 并在 `messageToMain` 写出直接发给主对话的具体简明指令。',
      ].filter(Boolean).join('\n');

    const { meta } = await actions.executeRoleTurn(run, role, {
      evidenceContext: userFollowUp
        ? `回应用户追问并核实：${userFollowUp}`
        : `${isBotMode ? '自动推进下一步核查' : '定时巡检核查'}：${goal}`,
      maxQueries: 2,
      system,
      userText: userPrompt,
      tempId: actions.nextMsgId(`patrol_${run.patrolRound || record.turnCount + 1}_${role.id}`),
      maxTokens: 700,
      isBlindOpening: false,
      routingReason: userFollowUp ? 'human-mention' : (isBotMode ? 'bot-turn-end' : 'patrol-tick'),
      knownVerifiedPaths: record.verifiedPathRegistry,
      formatStreamText: stripPatrolControlBlock,
      transformSpeech: (raw) => {
        const parsed = parsePatrolAgentOutput(raw);
        return { text: parsed.cleanText, meta: parsed };
      },
    });

    if (!record.patrol || !meta) return;

    if (meta.isEmptyOutput) {
      const failedRound = run.patrolRound || record.patrol.runCount || 1;
      if (isTick && record.patrol.runCount > 0) {
        record.patrol.runCount = Math.max(0, record.patrol.runCount - 1);
      }
      record.patrol.lastVerdict = 'WARN';
      const emptyTip = {
        id: actions.nextMsgId(`msg_patrol_warn_${failedRound}`),
        roleId: 'system',
        roleName: '系统',
        patrolRound: failedRound,
        milestoneKind: 'anomaly',
        text: `第 ${failedRound} 次${isBotMode ? '推进' : '巡检'}：模型返回为空，本次不消耗轮次上限，将在下一周期自动重试`,
        createdAt: new Date().toISOString(),
      };
      record.messages.push(emptyTip);
      this.emit(record.sessionId, 'debate/message', { debateId: run.debateId, message: emptyTip });
      return;
    }

    record.patrol.lastVerdict = meta.verdict;
    const reachedCap = isTick && record.patrol.runCount >= record.patrol.maxRuns;
    if (meta.verdict === 'DONE' || reachedCap) {
      record.patrol.enabled = false;
      record.patrol.nextRunAt = null;
    }

    const rawTaskText = meta.taskMessage || meta.messageToMain || meta.messageToGroup || '';
    let effectiveTarget = 'none';
    if (rawTaskText && meta.target !== 'none' && meta.verdict !== 'DONE') {
      if (!isBotMode || targetChannel === 'main') {
        effectiveTarget = meta.target === 'main' || meta.notifyMain || (isBotMode && targetChannel === 'main')
          ? 'main'
          : 'none';
      } else if (targetChannel === 'group') {
        effectiveTarget = 'group';
      } else {
        effectiveTarget = meta.target === 'group' ? 'group' : 'main';
      }
    }

    let notifiedMain = false;
    let mainDelivery = null;
    let groupDispatch = null;
    if (effectiveTarget === 'main' && this.onPatrolAnomaly) {
      const res = await Promise.resolve(
        this.onPatrolAnomaly(record, { ...meta, notifyMain: true, messageToMain: rawTaskText }, run.patrolRound || record.patrol.runCount || 1),
      ).catch(() => ({ delivered: false }));
      notifiedMain = res === undefined || res === true || Boolean(res?.delivered);
      if (notifiedMain && res && typeof res === 'object') {
        mainDelivery = res;
      }
    } else if (effectiveTarget === 'group') {
      groupDispatch = await actions.dispatchTaskToGroupChat(record, rawTaskText).catch(() => null);
    }

    if (isTick || notifiedMain || groupDispatch?.dispatched || meta.verdict === 'DONE') {
      const roundNo = run.patrolRound || record.patrol.runCount || 1;
      const actionLabel = isBotMode ? '推进' : '巡检';
      const statusParts = [];
      let milestoneKind = '';
      if (meta.verdict === 'DONE') {
        statusParts.push(`目标已达成，自动${actionLabel}已结束`);
        milestoneKind = 'done';
      } else if (notifiedMain) {
        statusParts.push(isBotMode ? '已向主对话派发下一步任务' : '检测到异常 · 已向主对话发送提醒');
        milestoneKind = 'dispatch-main';
      } else if (groupDispatch?.dispatched) {
        statusParts.push(`已向群聊「${(groupDispatch.topic || '').slice(0, 16)}」派发任务`);
        milestoneKind = 'dispatch-group';
      } else if (meta.verdict === 'ANOMALY') {
        statusParts.push('检测到停滞或异常');
        milestoneKind = 'anomaly';
      } else if (isTick) {
        statusParts.push(`正常跟进中${reachedCap ? '（已达轮数上限，自动停止）' : ''}`);
        if (reachedCap) milestoneKind = 'done';
      }
      if (reachedCap && meta.verdict !== 'DONE' && (notifiedMain || groupDispatch?.dispatched)) {
        statusParts.push('已达轮数上限并停机');
      }

      if (statusParts.length > 0) {
        const nowSummaryIso = new Date().toISOString();
        const mainCheckpoint = notifiedMain
          ? {
            sessionId: record.sessionId || '',
            round: roundNo,
            isBot: isBotMode,
            mode: mainDelivery?.mode || 'steer',
            messageId: mainDelivery?.messageId || '',
            eventSeq: Number.isSafeInteger(mainDelivery?.eventSeq) ? mainDelivery.eventSeq : null,
            anchorMessageId: mainDelivery?.anchorMessageId || '',
            header: mainDelivery?.header || (
              isBotMode
                ? `[自动推进 Bot · 第 ${roundNo} 步任务安排]`
                : `[定时巡检 · 第 ${roundNo} 次巡检跟进提醒]`
            ),
            excerpt: String(mainDelivery?.excerpt || rawTaskText || '').slice(0, 120),
            turnBefore: typeof mainDelivery?.turnBefore === 'number' ? mainDelivery.turnBefore : null,
            deliveredAt: mainDelivery?.deliveredAt || nowSummaryIso,
          }
          : null;
        const summaryTip = {
          id: actions.nextMsgId(`msg_patrol_sum_${roundNo}`),
          roleId: 'system',
          roleName: '系统',
          patrolRound: roundNo,
          ...(milestoneKind ? { milestoneKind } : {}),
          ...(groupDispatch?.debateId ? { linkedDebateId: groupDispatch.debateId } : {}),
          ...(mainCheckpoint ? { mainCheckpoint } : {}),
          text: `${isTick ? `第 ${roundNo} 次${actionLabel}：` : `${actionLabel}跟进：`}${statusParts.join(' · ')}`,
          createdAt: nowSummaryIso,
        };
        record.messages.push(summaryTip);
        this.emit(record.sessionId, 'debate/message', { debateId: run.debateId, message: summaryTip });
      }
    }
}

  /**
   * Stage 1: Parallel Independent Round 1.
   * Prompts remain 100% isolated from peers, while each finished agent's message
   * is committed and broadcast to the group chat IMMEDIATELY upon completion!
   */
export async function runBlindRound(run, actions) {
    const { record, roster } = run;
    const participants = roster.participants;
    const isTaskMode = record.mode === 'tasks';
    const isSingle = participants.length === 1;

    await Promise.all(participants.map(async (role) => {
      const linkedDigest = role.linkedSessionId
        ? (run.sessionContexts?.get(role.linkedSessionId)?.digestText || '')
        : '';
      const system = buildTopicFocusedSystemPrompt(role, {
        topic: record.topic,
        workspaceBrief: linkedDigest ? '' : record.workspaceBrief,
        linkedSessionDigest: linkedDigest,
        lightweight: isSingle,
        antiSycophancyExtra: isSingle
          ? ''
          : '【物理盲审隔离锁】当前为第 1 轮全员独立分析，其他成员的发言尚未公开。请完全基于自身分工与只读取证结果独立输出，控制在 420 字以内。',
      });

      const userPrompt = isTaskMode
        ? [
          role.linkedSessionId
            ? `请代表你所属的主会话汇报当前上下文进展与接口契约关注点：\n**本轮协同重点**：${role.task}`
            : `请完成分配给你的任务并汇报核心发现：\n**你的任务**：${role.task}`,
          record.sharedGoal ? `**共享目标**：${record.sharedGoal}` : '',
          isSingle
            ? '\n请直奔主题简明输出核查结论与涉及的代码/文件依据（基于只读取证标注 `[Verified: path#Lx-Ly]`）。'
            : '\n请直奔主题输出（区分 `[Verified: path#Lx-Ly]` 与 `[Hypothesis]`）：\n1. **核查结论与关键发现**\n2. **涉及的代码/接口细节**\n3. **需要其他群成员配合或核对的点**',
        ].filter(Boolean).join('\n')
        : [
          `请针对以下议题发表你的【首轮独立盲审立论】：\n${record.topic}`,
          '\n请按以下紧凑结构输出：\n1. **核心判断与主张**（区分 `[Verified: path#Lx-Ly]` 与 `[Hypothesis]`）\n2. **代码、架构或理论依据**\n3. **关键风险与边界情况**\n4. **最小可复现验证方式与判据**',
        ].filter(Boolean).join('\n');

      const { entry } = await actions.executeRoleTurn(run, role, {
        evidenceContext: role.task
          ? `执行分配给你的分工任务：${role.task}`
          : '首轮独立盲审立论：核查与议题最相关的核心代码实现、接口定义、配置或基准日志。',
        maxQueries: 3,
        system,
        userText: userPrompt,
        tempId: `blind_${role.id}_${Date.now()}`,
        maxTokens: 1300,
        isBlindOpening: true,
        knownVerifiedPaths: [],
      });
      return entry;
    }));
}

async function selectNextSpeaker(run, actions) {
    const { record, roster } = run;
    const participants = roster.participants;
    const byId = new Map(participants.map(p => [p.id, p]));

    // 1. Queued user message takes top priority even if another agent finished mid-flight!
    while (run.pendingUserMessages.length > 0) {
      const userMsg = run.pendingUserMessages.shift();
      if (Array.isArray(userMsg.mentions) && userMsg.mentions.length > 0) {
        const target = byId.get(userMsg.mentions[0]);
        if (target) {
          record.consecutiveMentionHops = 0;
          return {
            action: 'speak',
            role: target,
            routingReason: 'human-mention',
            focusQuestion: `用户在群里直接点名追问了你：「${userMsg.text}」，请正面给出清晰回应。`,
          };
        }
      }
      // User sent a general message without @mention -> ask coordinator to pick best responder
      return moderatorDecide.call(this, run, actions, userMsg.text);
    }

    const nonBlindMessages = record.messages.filter(m => !m.isBlindOpening && m.roleId !== 'system');
    const lastMsg = nonBlindMessages[nonBlindMessages.length - 1];

    // 2. Agent-to-Agent @mention cross-examination (strictly capped at MAX_MENTION_HOPS = 2).
    if (
      lastMsg
      && lastMsg.roleId !== 'user'
      && lastMsg.roleId !== 'empirical-feedback'
      && Array.isArray(lastMsg.mentions)
      && lastMsg.mentions.length === 1
      && record.consecutiveMentionHops < MAX_MENTION_HOPS
    ) {
      const target = byId.get(lastMsg.mentions[0]);
      if (target && target.id !== lastMsg.roleId) {
        record.consecutiveMentionHops += 1;
        return {
          action: 'speak',
          role: target,
          routingReason: `mention-hop-${record.consecutiveMentionHops}`,
          focusQuestion: `${lastMsg.roleName} (@${lastMsg.roleId}) 刚刚向你发起了定向沟通（连续追问第 ${record.consecutiveMentionHops}/${MAX_MENTION_HOPS} 跳），请正面回应并对齐细节。`,
        };
      }
    }

    // 3. Otherwise reset hop counter and invoke Moderator / Coordinator.
    record.consecutiveMentionHops = 0;
    return moderatorDecide.call(this, run, actions);
}

async function moderatorDecide(run, actions, latestUserPrompt = '') {
    const { record, roster } = run;
    const participants = roster.participants;
    const byId = new Map(participants.map(p => [p.id, p]));

    if (participants.length === 1) {
      if (!latestUserPrompt && record.messages.some(m => m.roleId === participants[0].id)) {
        return { action: 'converge', reason: 'single-agent-complete' };
      }
      return {
        action: 'speak',
        role: participants[0],
        routingReason: 'single-agent',
        focusQuestion: latestUserPrompt
          ? `用户刚刚在群聊中发言：「${latestUserPrompt}」，请结合代码核实并回应。`
          : '请汇报核查结果与具体方案。',
        moderatorNote: '',
      };
    }

    const speakCounts = new Map(participants.map(p => [p.id, 0]));
    for (const m of record.messages) {
      if (!m.isBlindOpening && speakCounts.has(m.roleId)) {
        speakCounts.set(m.roleId, (speakCounts.get(m.roleId) || 0) + 1);
      }
    }

    const canConvergeNow = !latestUserPrompt && record.turnCount >= Math.min(participants.length, 3);
    const route = actions.resolveEffectiveRoute(run, roster.moderator.id);

    const recentSlice = record.messages
      .filter(m => m.roleId !== 'system')
      .slice(-10)
      .map((m) => {
        const tag = m.isBlindOpening ? '[首轮汇报]' : '[群聊发言]';
        return `${tag} ${m.roleName} (@${m.roleId}):\n${m.text.slice(0, 650)}`;
      })
      .join('\n\n---\n\n');

    const countSummary = participants
      .map(p => `- @${p.id} (${p.name}${p.task ? ` · 任务: ${p.task.slice(0, 28)}` : ''}${p.isSkeptic ? ' · 红队审视员' : ''}): 自由讨论已发言 ${speakCounts.get(p.id)} 次`)
      .join('\n');

    const modSystem = [
      roster.moderator.systemPrompt,
      '你是群组交锋调度器，请基于【最大未决分歧、跨任务接口对齐需求或用户最新问题】决定下一步行动。',
      '只输出一个严格 JSON 对象，二选一：',
      '1) 点名发言：{"action": "speak", "speakTo": "<席位ID>", "focusQuestion": "<要求该成员回应的具体问题>", "moderatorNote": "<可选的一句话串场提示>"}',
      canConvergeNow
        ? '2) 进入终局收敛：{"action": "converge", "reason": "<核心问题已对齐且具备清晰方案>"}'
        : '（注意：本步禁止选 converge，必须选 speak 推进群内协作或回应用户！）',
    ].filter(Boolean).join('\n');

    actions.emitActivity(run, 'moderator', roster.moderator.name, '正在协调下一位发言成员…');

    try {
      const res = await streamRoleLlm(this.ctx, {
        route,
        system: modSystem,
        userText: `群聊主题：${record.topic}\n${latestUserPrompt ? `用户最新消息：${latestUserPrompt}\n` : ''}\n成员统计：\n${countSummary}\n\n最近群聊记录：\n${recentSlice}`,
        maxTokens: 380,
        timeoutMs: 40_000,
        signal: run.abortController.signal,
      });
      actions.emitActivity(run, 'moderator', roster.moderator.name, '');
      const parsed = extractFirstJsonObject(res.text);
      if (parsed?.action === 'converge' && canConvergeNow) {
        return { action: 'converge', reason: String(parsed.reason || 'moderator-converged') };
      }
      if (parsed?.action === 'speak' && typeof parsed.speakTo === 'string') {
        const cleanId = parsed.speakTo.replace(/^@/, '').trim();
        const chosen = byId.get(cleanId);
        if (chosen) {
          return {
            action: 'speak',
            role: chosen,
            routingReason: 'moderator-disagreement',
            focusQuestion: String(parsed.focusQuestion || '请针对当前群内最关键的分歧或接口衔接给出核实依据。'),
            moderatorNote: typeof parsed.moderatorNote === 'string' ? parsed.moderatorNote.trim() : '',
          };
        }
      }
    } catch {
      actions.emitActivity(run, 'moderator', roster.moderator.name, '');
    }

    const sorted = [...participants].sort((a, b) => {
      const diff = (speakCounts.get(a.id) || 0) - (speakCounts.get(b.id) || 0);
      if (diff !== 0) return diff;
      if (a.isSkeptic !== b.isSkeptic) return a.isSkeptic ? -1 : 1;
      return 0;
    });
    return {
      action: 'speak',
      role: sorted[0],
      routingReason: 'fallback-least-spoken',
      focusQuestion: latestUserPrompt
        ? `请回应用户刚才在群里的提问：「${latestUserPrompt}」`
        : '请对照其他群成员的发现，指出潜在冲突、边界遗漏或补充具体落地方案。',
      moderatorNote: '',
    };
}

export async function runFreeDebateLoop(run, actions) {
    const { record, roster } = run;
    const isSingle = roster.participants.length === 1;

    while (record.turnCount < record.maxTurns && !run.forceConverge && !run.abortController.signal.aborted) {
      await actions.waitIfPaused(run);
      if (run.forceConverge || run.abortController.signal.aborted) break;

      const decision = await selectNextSpeaker.call(this, run, actions);
      if (decision.action === 'converge') {
        break;
      }

      const speaker = decision.role;
      const linkedDigest = speaker.linkedSessionId
        ? (run.sessionContexts?.get(speaker.linkedSessionId)?.digestText || '')
        : '';
      const system = buildTopicFocusedSystemPrompt(speaker, {
        topic: record.topic,
        workspaceBrief: linkedDigest ? '' : record.workspaceBrief,
        linkedSessionDigest: linkedDigest,
        lightweight: isSingle,
      });

      const basePrompt = this.buildRoleTurnPrompt(record, speaker, decision.focusQuestion);
      await actions.executeRoleTurn(run, speaker, {
        evidenceContext: decision.focusQuestion,
        maxQueries: 2,
        system,
        userText: basePrompt,
        tempId: `turn_${record.turnCount + 1}_${speaker.id}`,
        maxTokens: 1300,
        isBlindOpening: false,
        routingReason: decision.routingReason,
        mentionHop: record.consecutiveMentionHops,
        moderatorNote: decision.moderatorNote || '',
        knownVerifiedPaths: record.verifiedPathRegistry,
      });
    }
}

export async function runSynthesis(run, actions) {
    const { record, roster } = run;
    const route = actions.resolveEffectiveRoute(run, roster.moderator.id);
    const sessionSeats = (roster.participants || []).filter(p => Boolean(p.linkedSessionId));

    actions.emitActivity(run, 'moderator', roster.moderator.name, '正在生成群小结…');

    const fullDigest = record.messages
      .filter(m => m.roleId !== 'system')
      .map((m) => {
        const stageTag = m.isBlindOpening ? '[首轮]' : '[群聊]';
        return `${stageTag} ${m.roleName} (@${m.roleId}):\n${m.text}`;
      })
      .join('\n\n---\n\n')
      .slice(-22_000);

    const sessionSeatsSpec = sessionSeats.length > 0
      ? [
        '\n参会主会话席位清单（请在 `sessionActions` 中为每个席位分别提炼其所属主会话的专属下一步行动）：',
        ...sessionSeats.map(s => `- roleId="${s.id}", sessionId="${s.linkedSessionId}", title="${s.name}"`),
      ].join('\n')
      : '';

    const schemaExample = sessionSeats.length > 0
      ? {
        recommendedDirection: '用 2~4 条简明要点列出讨论达成的跨会话总体结论与协同契约',
        preservedDissent: ['仅列出群内真实存在且尚未解决的分歧或关键边界风险（若全员一致或无实质冲突则输出空数组 []）'],
        sessionActions: sessionSeats.map(s => ({
          sessionId: s.linkedSessionId,
          roleId: s.id,
          summary: `针对「${s.name}」的清晰可执行下一步待办`,
        })),
      }
      : {
        recommendedDirection: '用 2~4 条简明要点列出讨论达成的核心结论与下一步建议',
        preservedDissent: ['仅列出群内真实存在且尚未解决的分歧或关键边界风险（若全员一致或无实质冲突则输出空数组 []）'],
      };

    const synthSystem = [
      roster.moderator.systemPrompt,
      '现在请对本轮群聊做【极简群小结】（不生成监督契约，不堆砌套话）。',
      sessionSeatsSpec,
      `请输出一个紧凑 JSON 对象（${sessionSeats.length > 0 ? '450' : '300'} 字以内），格式如下：`,
      JSON.stringify(schemaExample, null, 2),
    ].filter(Boolean).join('\n');

    try {
      const res = await streamRoleLlm(this.ctx, {
        route,
        system: synthSystem,
        userText: `群聊主题：${record.topic}\n\n已核实工作区路径：${record.verifiedPathRegistry.join(', ') || '(无)'}\n\n群聊记录：\n${fullDigest}`,
        maxTokens: sessionSeats.length > 0 ? 1200 : 900,
        timeoutMs: 60_000,
        signal: run.abortController.signal,
      });

      const parsed = extractFirstJsonObject(res.text);
      const preservedDissent = Array.isArray(parsed?.preservedDissent)
        ? parsed.preservedDissent.map(s => String(s).trim()).filter(Boolean)
        : [];
      const recommendedDirection = typeof parsed?.recommendedDirection === 'string' && parsed.recommendedDirection.trim()
        ? parsed.recommendedDirection.trim()
        : res.text.trim();

      let sessionActions = [];
      if (sessionSeats.length > 0) {
        const rawActions = Array.isArray(parsed?.sessionActions) ? parsed.sessionActions : [];
        sessionActions = sessionSeats.map((seat) => {
          const hit = rawActions.find(
            a => a && (a.sessionId === seat.linkedSessionId || a.roleId === seat.id),
          );
          const fallbackMsg = [...(record.messages || [])]
            .reverse()
            .find(m => m.roleId === seat.id)?.text?.slice(0, 180) || recommendedDirection;
          return {
            sessionId: seat.linkedSessionId,
            roleId: seat.id,
            sessionTitle: seat.name,
            workspaceLabel: seat.workspaceLabel || '',
            summary: typeof hit?.summary === 'string' && hit.summary.trim()
              ? hit.summary.trim()
              : fallbackMsg,
          };
        });
      }

      record.synthesis = {
        recommendedDirection,
        preservedDissent,
        ...(sessionActions.length > 0 ? { sessionActions } : {}),
        synthesizedBy: res.route,
        completedAt: new Date().toISOString(),
      };
    } finally {
      actions.emitActivity(run, 'moderator', roster.moderator.name, '');
    }
}
