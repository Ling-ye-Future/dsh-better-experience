export const ACTIVE_DEBATE_PHASES = Object.freeze(['blind_round', 'free_debate', 'synthesizing']);

const DISPATCH_MAIN_TEXT_RE = /派发下一步任务|向主对话发送提醒|自动提醒主对话/;

export function isDebatePhaseRunning(phase) {
  return ACTIVE_DEBATE_PHASES.includes(phase);
}

export function isDispatchMainMessage(msg) {
  if (!msg || msg.roleId !== 'system') return false;
  if (msg.mainCheckpoint && typeof msg.mainCheckpoint === 'object') return true;
  if (msg.milestoneKind === 'dispatch-main') return true;
  return DISPATCH_MAIN_TEXT_RE.test(String(msg.text ?? ''));
}

export function resolveDispatchMainCheckpoint(msg, { isBot = false, sessionId = '' } = {}) {
  if (!isDispatchMainMessage(msg)) return null;
  const raw = msg.mainCheckpoint && typeof msg.mainCheckpoint === 'object' ? msg.mainCheckpoint : null;
  const round = Number(raw?.round || msg.patrolRound) || 0;
  const botFlag = typeof raw?.isBot === 'boolean' ? raw.isBot : Boolean(isBot);
  const defaultHeader = botFlag
    ? `[自动推进 Bot · ${round ? `第 ${round} 步` : '下一步'}任务安排]`
    : `[定时巡检 · ${round ? `第 ${round} 次巡检` : '巡检'}跟进提醒]`;
  return {
    sessionId: raw?.sessionId || sessionId || '',
    round,
    isBot: botFlag,
    mode: raw?.mode || 'steer',
    messageId: raw?.messageId || '',
    eventSeq: Number.isSafeInteger(raw?.eventSeq) ? raw.eventSeq : null,
    anchorMessageId: raw?.anchorMessageId || '',
    header: raw?.header || defaultHeader,
    excerpt: typeof raw?.excerpt === 'string' ? raw.excerpt : '',
    turnBefore: typeof raw?.turnBefore === 'number' ? raw.turnBefore : null,
    deliveredAt: raw?.deliveredAt || msg.createdAt || '',
  };
}

export function extractRecordMilestones(record) {
  if (!record || typeof record !== 'object') return [];
  const milestones = [];
  const messages = Array.isArray(record.messages) ? record.messages : [];
  const isBot = record.patrol?.trigger === 'turn_end';
  const sessionId = record.sessionId || '';

  for (const m of messages) {
    if (!m || !m.text) continue;
    const text = String(m.text).trim();
    if (!text) continue;

    let kind = typeof m.milestoneKind === 'string' ? m.milestoneKind : '';
    if (!kind) {
      if (m.roleId === 'empirical-feedback') {
        kind = 'group-lifecycle';
      } else if (m.roleId === 'system') {
        if (m.linkedDebateId || /向群聊.*派发|派发协作任务/.test(text)) {
          kind = 'dispatch-group';
        } else if (DISPATCH_MAIN_TEXT_RE.test(text) || m.mainCheckpoint) {
          kind = 'dispatch-main';
        } else if (/自动避让/.test(text)) {
          kind = 'yield';
        } else if (/目标已达成|自动(?:推进|巡检)已结束|已达轮数上限|自动停止|已自动完成|停表/.test(text)) {
          kind = 'done';
        } else if (/检测到停滞或异常|返回为空|执行失败/.test(text)) {
          kind = 'anomaly';
        } else if (/群聊已建立|实证反馈|执行结果回流|继续深入讨论/.test(text)) {
          kind = 'group-lifecycle';
        }
      }
    }

    if (kind) {
      const mainCheckpoint = kind === 'dispatch-main'
        ? resolveDispatchMainCheckpoint(m, { isBot, sessionId })
        : null;
      milestones.push({
        id: m.id || `${record.id}_${milestones.length}`,
        debateId: record.id,
        topic: record.topic || '',
        isBot,
        isPatrol: Boolean(record.patrol),
        kind,
        text: m.roleId === 'empirical-feedback' ? '执行结果回流会诊' : text,
        linkedDebateId: m.linkedDebateId || '',
        ...(mainCheckpoint ? { mainCheckpoint } : {}),
        createdAt: m.createdAt || record.updatedAt || '',
      });
    }
  }

  if (!record.patrol && record.synthesis && typeof record.synthesis === 'object') {
    const syn = record.synthesis;
    const direction = String(syn.recommendedDirection ?? syn.consensus ?? '').replace(/\s+/g, ' ').trim();
    const dissentArr = Array.isArray(syn.preservedDissent)
      ? syn.preservedDissent.map(item => String(item).trim()).filter(Boolean)
      : (typeof syn.preservedDissent === 'string' && syn.preservedDissent.trim() ? [syn.preservedDissent.trim()] : []);
    const summaryText = direction || dissentArr[0] || '';
    if (summaryText) {
      milestones.push({
        id: `${record.id}_synth`,
        debateId: record.id,
        topic: record.topic || '',
        isBot: false,
        isPatrol: false,
        kind: 'summary',
        text: `[群小结] ${summaryText.slice(0, 96)}`,
        dissentCount: dissentArr.length,
        linkedDebateId: '',
        createdAt: syn.completedAt || record.updatedAt || '',
      });
    }
  }

  return milestones.slice(-5).reverse();
}

export function summarizeDebateRecord(record, { debateEngine = null, prevItem = null } = {}) {
  const liveRec = debateEngine?.patrolRecords?.get?.(record.id)
    || debateEngine?.activeRuns?.get?.(record.id)?.record
    || record;
  const patrol = liveRec?.patrol || record.patrol || null;
  const linkedSet = new Set(Array.isArray(prevItem?.linkedDebateIds) ? prevItem.linkedDebateIds : []);
  for (const m of Array.isArray(liveRec.messages) ? liveRec.messages : []) {
    if (m?.linkedDebateId) linkedSet.add(m.linkedDebateId);
  }

  const participants = Array.isArray(liveRec.participants) ? liveRec.participants : [];
  const participantsBrief = participants.slice(0, 8).map(p => ({
    id: p.id,
    name: p.name,
    badge: p.badge || '',
    isSkeptic: Boolean(p.isSkeptic),
    linkedSessionId: p.linkedSessionId || '',
    workspaceKey: p.workspaceKey || '',
    workspaceLabel: p.workspaceLabel || '',
    task: String(p.task || p.description || '').replace(/\s+/g, ' ').trim().slice(0, 64),
    model: liveRec.taskModelOverrides?.[p.id]?.model || '',
  }));

  const linkedSessionSet = new Set(Array.isArray(liveRec.linkedSessionIds) ? liveRec.linkedSessionIds : []);
  for (const p of participants) {
    if (p?.linkedSessionId) linkedSessionSet.add(p.linkedSessionId);
  }
  const hasSessionSeats = participants.some(p => Boolean(p?.linkedSessionId));
  const ownerSid = liveRec.sessionId || record.sessionId || prevItem?.sessionId || '';
  if (hasSessionSeats && ownerSid) linkedSessionSet.add(ownerSid);

  const phase = liveRec?.phase || record.phase;
  const running = debateEngine
    ? Boolean(debateEngine.activeRuns?.has?.(record.id) && phase !== 'paused')
    : isDebatePhaseRunning(phase);

  return {
    id: record.id,
    sessionId: ownerSid,
    mode: liveRec.mode || record.mode || 'template',
    topic: liveRec.topic ?? record.topic,
    phase,
    running,
    turnCount: liveRec?.turnCount ?? record.turnCount ?? 0,
    maxTurns: liveRec?.maxTurns ?? record.maxTurns ?? 6,
    isPatrol: Boolean(patrol),
    isBot: patrol?.trigger === 'turn_end',
    targetChannel: patrol?.targetChannel || 'main',
    targetDebateId: patrol?.targetDebateId || '',
    patrolEnabled: Boolean(patrol?.enabled),
    patrolRunCount: patrol?.runCount ?? 0,
    patrolMaxRuns: patrol?.maxRuns ?? 0,
    intervalMinutes: patrol?.intervalMinutes ?? prevItem?.intervalMinutes ?? 0,
    nextRunAt: patrol?.nextRunAt || null,
    lastVerdict: patrol?.lastVerdict || '',
    membersCount: participants.length + 1,
    participantsBrief,
    linkedSessionIds: [...linkedSessionSet],
    handoffReceipts: liveRec.handoffReceipts || record.handoffReceipts || {},
    linkedDebateIds: [...linkedSet],
    milestones: extractRecordMilestones(liveRec || record),
    messageCount: Array.isArray(liveRec.messages) ? liveRec.messages.filter(m => m.roleId !== 'system').length : 0,
    updatedAt: liveRec?.updatedAt || record.updatedAt,
  };
}

export function summarizeDebateList(records = [], debateEngine = null) {
  return (Array.isArray(records) ? records : []).map(d => summarizeDebateRecord(d, { debateEngine }));
}
