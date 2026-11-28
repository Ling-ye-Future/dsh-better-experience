import {
  buildWorkspaceBrief,
  executeEvidenceBatch,
  verifyEvidenceCitations,
} from './evidence.js';
import {
  readServiceSafe,
  resolveRoleModelRoute,
  streamRoleLlm,
} from './model-router.js';
import {
  buildTopicFocusedSystemPrompt,
  DEFAULT_PATROL_TASKS,
  resolveDebateRoster,
} from './roles-presets.js';
import {
  deleteDebateRecord,
  listDebateRecords,
  normalizeSupervisionContract,
  readDebateRecord,
  readGlobalSettings,
  saveDebateRecord,
} from './storage.js';

export const MAX_MENTION_HOPS = 2;
const STREAM_EMIT_INTERVAL_MS = 90;

export function extractFirstJsonObject(rawText = '') {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // Fall through to balanced brace scan.
    }
  }

  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractRoleMentions(text = '', validRoles = [], speakerRoleId = '') {
  const content = String(text ?? '');
  if (!content.includes('@')) return [];
  const found = [];

  for (const role of validRoles) {
    const compactName = role.name ? String(role.name).replace(/\s+/g, '') : '';
    const aliases = [role.id, role.badge, role.name, compactName].filter(Boolean);
    for (const alias of aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`@${escaped}(?![a-zA-Z0-9_-])`, 'i');
      if (regex.test(content)) {
        if (role.id !== speakerRoleId && !found.includes(role.id)) {
          found.push(role.id);
        }
        break;
      }
    }
  }
  return found;
}

function stripPatrolControlBlock(rawText = '') {
  const text = String(rawText ?? '');
  return text
    .replace(/\n*```(?:json)?\s*\{[\s\S]*$/i, '')
    .replace(/\n*```(?:j(?:s(?:o(?:n)?)?)?)?\s*$/i, '')
    .replace(/\n*\{\s*"(?:verdict|patrolVerdict|notifyMain)"[\s\S]*$/i, '')
    .trim();
}

export function parsePatrolAgentOutput(rawText = '') {
  const parsed = extractFirstJsonObject(rawText);
  const rawVerdict = typeof parsed?.verdict === 'string'
    ? parsed.verdict.trim().toUpperCase()
    : (typeof parsed?.patrolVerdict === 'string' ? parsed.patrolVerdict.trim().toUpperCase() : '');
  const verdict = ['DONE', 'PROGRESSING', 'ANOMALY'].includes(rawVerdict)
    ? rawVerdict
    : (/\[\s*(?:VERDICT\s*:\s*)?DONE\s*\]/i.test(rawText)
      ? 'DONE'
      : /\[\s*(?:VERDICT\s*:\s*)?ANOMALY\s*\]/i.test(rawText)
        ? 'ANOMALY'
        : 'PROGRESSING');

  const messageToMain = typeof parsed?.messageToMain === 'string' ? parsed.messageToMain.trim() : '';
  const notifyMain = Boolean(
    (parsed?.notifyMain === true || (parsed?.notifyMain === undefined && messageToMain))
    && messageToMain,
  );

  let cleanText = stripPatrolControlBlock(rawText);
  if (!cleanText && typeof parsed?.report === 'string' && parsed.report.trim()) {
    cleanText = parsed.report.trim();
  }
  if (!cleanText && typeof parsed?.summary === 'string' && parsed.summary.trim()) {
    cleanText = parsed.summary.trim();
  }
  if (!cleanText) {
    cleanText = verdict === 'DONE'
      ? '核查完成：目标已全部达成。'
      : (messageToMain ? `发现需跟进事项：${messageToMain}` : '已完成本轮例行巡检，当前正常推进中。');
  }

  return {
    cleanText,
    verdict,
    notifyMain,
    messageToMain,
  };
}

function normalizePatrolConfig(raw, prev = null) {
  if (!raw && !prev) return null;
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : {};
  const intervalMs = Number(src.intervalMs ?? base.intervalMs) || 0;
  return {
    enabled: Boolean(src.enabled ?? base.enabled ?? true),
    intervalMinutes: Math.max(1, Math.min(180, Number(src.intervalMinutes ?? base.intervalMinutes) || 5)),
    ...(intervalMs >= 50 ? { intervalMs } : {}),
    maxRuns: Math.max(1, Math.min(50, Number(src.maxRuns ?? base.maxRuns) || 12)),
    runCount: Math.max(0, Number(src.runCount ?? base.runCount ?? 0)),
    lastVerdict: src.lastVerdict ?? base.lastVerdict ?? null,
    nextRunAt: src.nextRunAt !== undefined ? src.nextRunAt : (base.nextRunAt ?? null),
  };
}

export class DebateEngine {
  constructor({ ctx, globalDir, onEvent, onPatrolAnomaly } = {}) {
    this.ctx = ctx;
    this.globalDir = globalDir;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.onPatrolAnomaly = typeof onPatrolAnomaly === 'function' ? onPatrolAnomaly : null;
    /** debateId -> runtime controller */
    this.activeRuns = new Map();
    /** debateId -> Timeout */
    this.patrolTimers = new Map();
    /** debateId -> latest record reference for active timers */
    this.patrolRecords = new Map();
    /** sessionId -> latest active debateId */
    this.latestDebateBySession = new Map();
  }

  disposeAll() {
    for (const timer of this.patrolTimers.values()) {
      clearTimeout(timer);
    }
    this.patrolTimers.clear();
    this.patrolRecords.clear();
    for (const run of this.activeRuns.values()) {
      run.abortController.abort();
    }
    this.activeRuns.clear();
  }

  #readSessionEvents(sessionId) {
    if (!sessionId) return [];
    const session = readServiceSafe(this.ctx, 'sessions')?.get?.(sessionId);
    return typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
  }

  #clearPatrolTimer(debateId) {
    const existing = this.patrolTimers.get(debateId);
    if (existing) {
      clearTimeout(existing);
      this.patrolTimers.delete(debateId);
    }
    this.patrolRecords.delete(debateId);
  }

  #syncPatrolTimer(record) {
    if (!record?.id) return;
    this.#clearPatrolTimer(record.id);
    const p = record.patrol;
    if (!p?.enabled || p.lastVerdict === 'DONE' || p.runCount >= p.maxRuns) {
      if (p) {
        p.enabled = false;
        p.nextRunAt = null;
      }
      return;
    }
    const delayMs = p.intervalMs >= 50 ? p.intervalMs : p.intervalMinutes * 60_000;
    p.nextRunAt = new Date(Date.now() + delayMs).toISOString();
    this.patrolRecords.set(record.id, record);
    const timer = setTimeout(() => {
      this.patrolTimers.delete(record.id);
      void this.continueDebate({
        cwd: record.cwd,
        sessionId: record.sessionId,
        debateId: record.id,
        extraTurns: 1,
        isPatrolTick: true,
      }).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.patrolTimers.set(record.id, timer);
  }

  emit(sessionId, type, data) {
    try {
      this.onEvent(sessionId, { type, timestamp: Date.now(), ...data });
    } catch {
      // Listener errors must never crash engine loop.
    }
  }

  getLiveSessionSummary(sessionId) {
    if (!sessionId) return { running: false, patrolActive: false, debateId: null, phase: null };
    let patrolActive = false;
    let patrolDebateId = null;
    for (const [id, rec] of this.patrolRecords.entries()) {
      if (rec?.sessionId === sessionId && this.patrolTimers.has(id)) {
        patrolActive = true;
        patrolDebateId = id;
        break;
      }
    }
    for (const run of this.activeRuns.values()) {
      if (run.record?.sessionId === sessionId) {
        const phase = run.record.phase;
        const running = ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(phase);
        if (running) {
          return {
            running: phase !== 'paused',
            paused: phase === 'paused',
            patrolActive: patrolActive || Boolean(run.record?.patrol?.enabled),
            debateId: run.debateId,
            phase,
          };
        }
      }
    }
    return {
      running: false,
      paused: false,
      patrolActive,
      debateId: patrolDebateId || this.latestDebateBySession.get(sessionId) || null,
      phase: null,
    };
  }

  async getSessionDebateSnapshot(cwd, sessionId, debateId = '') {
    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    if (targetId && this.activeRuns.has(targetId)) {
      return this.activeRuns.get(targetId).record;
    }
    if (targetId && cwd) {
      const loaded = await readDebateRecord(cwd, targetId);
      if (loaded) return loaded;
    }
    if (cwd) {
      const recent = await listDebateRecords(cwd, 1);
      if (recent.length > 0) {
        this.latestDebateBySession.set(sessionId, recent[0].id);
        return recent[0];
      }
    }
    return null;
  }

  async startDebate({
    sessionId,
    cwd = '',
    mode,
    topic,
    templateId = 'code-architecture',
    participantIds,
    agentTasks,
    maxTurns,
    patrol,
    runImmediately = true,
    enableEvidence = true,
  }) {
    const effectiveTasks = patrol
      ? (Array.isArray(agentTasks) && agentTasks.length > 0
        ? agentTasks.slice(0, 1)
        : [{
          name: '巡检助手',
          avatar: '巡',
          task: String(topic ?? '').trim() || DEFAULT_PATROL_TASKS[0],
        }])
      : agentTasks;
    const hasTasks = mode === 'tasks'
      || Boolean(patrol)
      || (Array.isArray(effectiveTasks) && effectiveTasks.some(t => String(typeof t === 'string' ? t : t?.task || '').trim()));

    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = resolveDebateRoster({
      mode: hasTasks ? 'tasks' : 'template',
      templateId,
      participantIds,
      agentTasks: effectiveTasks,
      settings,
    });

    let cleanTopic = String(topic ?? '').trim();
    if (roster.mode === 'tasks') {
      if (roster.participants.length === 0) {
        throw new Error('请至少填写一个智能体要执行的任务内容。');
      }
      if (!cleanTopic) {
        if (patrol) {
          cleanTopic = `定时巡检 · ${roster.participants[0].task.replace(/\s+/g, ' ').slice(0, 22)}`;
        } else {
          const briefTasks = roster.participants
            .slice(0, 2)
            .map(p => p.task.replace(/\s+/g, ' ').slice(0, 14));
          cleanTopic = `分工群聊 · ${briefTasks.join(' & ')}${roster.participants.length > 2 ? ` 等${roster.participants.length}人` : ''}`;
        }
      }
    } else if (!cleanTopic) {
      throw new Error('探讨议题不能为空（Topic is required）。');
    }

    const taskModelOverrides = {};
    for (const p of roster.participants) {
      if (p.routeOverride?.provider && p.routeOverride?.model) {
        taskModelOverrides[p.id] = p.routeOverride;
      }
    }

    const sessionEvents = this.#readSessionEvents(sessionId);
    const workspaceBrief = enableEvidence
      ? await buildWorkspaceBrief(cwd, sessionEvents)
      : '';
    const now = new Date().toISOString();
    const debateId = `debate_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const patrolCfg = patrol
      ? normalizePatrolConfig({ ...patrol, runCount: runImmediately !== false ? 1 : 0 })
      : null;

    const initialMessages = patrolCfg && runImmediately !== false
      ? [{
        id: `msg_patrol_div_1_${Date.now()}`,
        roleId: 'system',
        roleName: '系统',
        patrolRound: 1,
        text: `── 第 1 次定时巡检 · ${now.slice(11, 19)} ──`,
        createdAt: now,
      }]
      : [];

    const defaultMax = patrolCfg ? 1 : (roster.template.defaultMaxTurns || 6);
    const record = {
      id: debateId,
      sessionId,
      cwd,
      mode: roster.mode,
      topic: cleanTopic,
      sharedGoal: String(topic ?? '').trim(),
      templateId: roster.template.id,
      phase: patrolCfg ? (runImmediately === false ? 'completed' : 'free_debate') : 'blind_round',
      maxTurns: Math.max(1, Math.min(30, Number(maxTurns) || defaultMax)),
      turnCount: 0,
      consecutiveMentionHops: 0,
      reopenCount: 0,
      patrol: patrolCfg,
      enableEvidence: Boolean(enableEvidence && (cwd || sessionEvents.length > 0)),
      workspaceBrief,
      taskModelOverrides,
      moderator: {
        id: roster.moderator.id,
        name: roster.moderator.name,
        avatar: roster.moderator.avatar || '主',
        badge: roster.moderator.badge,
      },
      participants: roster.participants.map(r => ({
        id: r.id,
        name: r.name,
        avatar: r.avatar || r.name.slice(0, 1),
        badge: r.badge,
        task: r.task || '',
        description: r.description || '',
        systemPrompt: r.systemPrompt || '',
        routeOverride: r.routeOverride || null,
        isSkeptic: Boolean(r.isSkeptic),
      })),
      blindEntries: [],
      roleAnchors: {},
      verifiedPathRegistry: [],
      messages: initialMessages,
      synthesis: null,
      createdAt: now,
      updatedAt: now,
    };

    if (patrolCfg && runImmediately === false) {
      this.#syncPatrolTimer(record);
      if (cwd) await saveDebateRecord(cwd, record);
      this.latestDebateBySession.set(sessionId, debateId);
      this.emit(sessionId, 'debate/state', { debateId, phase: record.phase, record });
      return { debateId, record, completion: Promise.resolve(record) };
    }

    if (cwd) await saveDebateRecord(cwd, record);
    this.latestDebateBySession.set(sessionId, debateId);

    const runState = this.#createRunController(debateId, record, roster, settings, {
      patrolRound: patrolCfg?.runCount || 0,
    });
    this.activeRuns.set(debateId, runState);

    runState.promise = this.#driveDebateLifecycle(runState).finally(() => {
      if (this.activeRuns.get(debateId) === runState) {
        this.activeRuns.delete(debateId);
      }
    });

    this.emit(sessionId, 'debate/state', { debateId, phase: record.phase, record });
    return { debateId, record, completion: runState.promise };
  }

  interject(debateId, { text, mentions = [] } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('消息内容不能为空。');
    const run = this.activeRuns.get(debateId);
    if (!run) throw new Error('当前群聊未在运行中，请使用 sendUserMessage 自动唤醒续聊。');

    const validMentions = Array.isArray(mentions) && mentions.length > 0
      ? mentions
      : extractRoleMentions(clean, run.roster.participants, 'user');

    const msg = {
      id: `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      roleId: 'user',
      roleName: '我',
      roleAvatar: '我',
      roleBadge: 'ME',
      text: clean,
      mentions: validMentions,
      createdAt: new Date().toISOString(),
    };
    run.record.messages.push(msg);
    run.pendingUserMessages.push(msg);
    run.record.maxTurns = Math.max(run.record.maxTurns, run.record.turnCount + 2);
    this.emit(run.record.sessionId, 'debate/message', { debateId, message: msg });
    void this.#enqueuePersist(run);
    if (run.paused) this.resume(debateId);
    return msg;
  }

  async sendUserMessage({ cwd, sessionId, debateId = '', text, mentions = [], extraTurns = 2 } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('发送消息不能为空。');

    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    if (targetId && this.activeRuns.has(targetId)) {
      const msg = this.interject(targetId, { text: clean, mentions });
      return { debateId: targetId, message: msg, activeDebate: this.activeRuns.get(targetId).record };
    }

    const record = await this.getSessionDebateSnapshot(cwd, sessionId, targetId);
    if (!record) {
      throw new Error('未找到当前群聊记录，请先新建一个群聊。');
    }

    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = this.#rebuildRosterFromRecord(record, settings);
    const validMentions = Array.isArray(mentions) && mentions.length > 0
      ? mentions
      : extractRoleMentions(clean, roster.participants, 'user');

    const msg = {
      id: `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      roleId: 'user',
      roleName: '我',
      roleAvatar: '我',
      roleBadge: 'ME',
      text: clean,
      mentions: validMentions,
      createdAt: new Date().toISOString(),
    };

    record.messages.push(msg);
    this.emit(sessionId || record.sessionId, 'debate/message', { debateId: record.id, message: msg });
    this.#clearPatrolTimer(record.id);

    const resumed = await this.#resumeRecordLifecycle(record, roster, settings, {
      cwd: cwd || record.cwd,
      sessionId: sessionId || record.sessionId,
      extraTurns: record.patrol ? 1 : Math.max(1, Math.min(20, Number(extraTurns) || (validMentions.length > 0 ? 2 : 3))),
      pendingUserMessages: [msg],
    });
    return { debateId: record.id, message: msg, activeDebate: resumed.record, completion: resumed.completion };
  }

  async continueDebate({ cwd, sessionId, debateId = '', extraTurns = 4, isPatrolTick = false } = {}) {
    const add = Math.max(1, Math.min(20, Number(extraTurns) || (isPatrolTick ? 1 : 4)));
    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';

    const liveRun = targetId ? this.activeRuns.get(targetId) : undefined;
    if (liveRun) {
      if (isPatrolTick) {
        this.#syncPatrolTimer(liveRun.record);
        return {
          debateId: liveRun.debateId,
          activeDebate: liveRun.record,
          extendedLive: false,
          skippedBusy: true,
          completion: liveRun.promise,
        };
      }
      liveRun.forceConverge = false;
      liveRun.record.maxTurns = Math.min(60, (Number(liveRun.record.maxTurns) || 6) + add);
      const sysMsg = {
        id: `msg_sys_${Date.now()}`,
        roleId: 'system',
        roleName: '系统',
        text: `已扩容 +${add} 步（当前上限 ${liveRun.record.maxTurns} 步）`,
        createdAt: new Date().toISOString(),
      };
      liveRun.record.messages.push(sysMsg);
      this.emit(liveRun.record.sessionId, 'debate/message', { debateId: liveRun.debateId, message: sysMsg });
      if (liveRun.paused) this.resume(liveRun.debateId);
      await this.#enqueuePersist(liveRun);
      return {
        debateId: liveRun.debateId,
        activeDebate: liveRun.record,
        extendedLive: true,
        completion: liveRun.promise,
      };
    }

    const record = await this.getSessionDebateSnapshot(cwd, sessionId, targetId);
    if (!record) {
      throw new Error('未找到可继续的群聊会话，请先新建群聊。');
    }

    this.#clearPatrolTimer(record.id);
    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = this.#rebuildRosterFromRecord(record, settings);
    const nowIso = new Date().toISOString();

    let patrolRound = 0;
    let sysMsg;
    if (isPatrolTick) {
      patrolRound = (record.patrol?.runCount || 0) + 1;
      record.patrol = normalizePatrolConfig({
        ...(record.patrol || { enabled: false }),
        runCount: patrolRound,
        nextRunAt: null,
      }, record.patrol);
      sysMsg = {
        id: `msg_patrol_div_${patrolRound}_${Date.now()}`,
        roleId: 'system',
        roleName: '系统',
        patrolRound,
        text: `── 第 ${patrolRound} 次定时巡检 · ${nowIso.slice(11, 19)} ──`,
        createdAt: nowIso,
      };
    } else {
      sysMsg = {
        id: `msg_sys_${Date.now()}`,
        roleId: 'system',
        roleName: '系统',
        text: `已续加 ${add} 步，群成员继续深入讨论`,
        createdAt: nowIso,
      };
    }

    record.messages.push(sysMsg);
    this.emit(sessionId || record.sessionId, 'debate/message', { debateId: record.id, message: sysMsg });

    const resumed = await this.#resumeRecordLifecycle(record, roster, settings, {
      cwd: cwd || record.cwd,
      sessionId: sessionId || record.sessionId,
      extraTurns: add,
      skipBlindRound: !isPatrolTick,
      patrolRound,
    });
    return {
      debateId: record.id,
      activeDebate: resumed.record,
      extendedLive: false,
      completion: resumed.completion,
    };
  }

  async updatePatrol({ cwd, sessionId, debateId = '', patch = {} } = {}) {
    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    const liveRun = targetId ? this.activeRuns.get(targetId) : undefined;
    const record = liveRun?.record ?? (await this.getSessionDebateSnapshot(cwd, sessionId, targetId));
    if (!record) {
      throw new Error('未找到当前群聊记录。');
    }

    record.patrol = normalizePatrolConfig(patch, record.patrol || { enabled: true });
    if (record.patrol.enabled && record.patrol.lastVerdict === 'DONE') {
      record.patrol.lastVerdict = null;
    }
    if (record.patrol.enabled && record.patrol.runCount >= record.patrol.maxRuns) {
      record.patrol.maxRuns = record.patrol.runCount + Math.max(1, Number(patch.maxRuns) || 6);
    }

    if (!liveRun) {
      this.#syncPatrolTimer(record);
      record.updatedAt = new Date().toISOString();
      if (cwd || record.cwd) {
        await saveDebateRecord(cwd || record.cwd, record);
      }
      this.emit(sessionId || record.sessionId, 'debate/state', {
        debateId: record.id,
        phase: record.phase,
        record,
      });
    } else {
      await this.#enqueuePersist(liveRun);
    }
    return record;
  }

  async deleteDebate({ cwd, sessionId, debateId }) {
    const targetId = String(debateId ?? '').trim();
    if (!targetId) throw new Error('缺少要删除的群聊 ID。');

    this.#clearPatrolTimer(targetId);
    if (this.activeRuns.has(targetId)) {
      this.abort(targetId);
      this.activeRuns.delete(targetId);
    }
    if (sessionId && this.latestDebateBySession.get(sessionId) === targetId) {
      this.latestDebateBySession.delete(sessionId);
    }
    if (cwd) {
      await deleteDebateRecord(cwd, targetId);
    }

    const recentDebates = cwd ? await listDebateRecords(cwd, 15) : [];
    const activeDebate = recentDebates[0] || null;
    if (sessionId && activeDebate) {
      this.latestDebateBySession.set(sessionId, activeDebate.id);
    }
    if (sessionId) {
      this.emit(sessionId, 'debate/deleted', { debateId: targetId, activeDebate });
    }
    return { deletedId: targetId, activeDebate, recentDebates };
  }

  pause(debateId) {
    const run = this.activeRuns.get(debateId);
    if (!run) return false;
    run.paused = true;
    run.record.phase = 'paused';
    this.emit(run.record.sessionId, 'debate/state', { debateId, phase: 'paused', record: run.record });
    return true;
  }

  resume(debateId) {
    const run = this.activeRuns.get(debateId);
    if (!run) return false;
    run.paused = false;
    if (run.record.phase === 'paused') {
      run.record.phase = 'free_debate';
    }
    if (typeof run.resumeResolver === 'function') {
      const wake = run.resumeResolver;
      run.resumeResolver = null;
      wake();
    }
    this.emit(run.record.sessionId, 'debate/state', { debateId, phase: run.record.phase, record: run.record });
    return true;
  }

  convergeNow(debateId) {
    const run = this.activeRuns.get(debateId);
    if (!run) return false;
    run.forceConverge = true;
    if (run.paused) this.resume(debateId);
    return true;
  }

  abort(debateId) {
    const run = this.activeRuns.get(debateId);
    if (!run) return false;
    run.abortController.abort();
    if (run.paused) this.resume(debateId);
    return true;
  }

  async reopenWithEmpiricalResult({
    cwd,
    sessionId,
    debateId = '',
    userNote = '',
    auditSummary = '',
    gitDiffStat = '',
    ledgerEntries = [],
    logExcerpt = '',
    extraTurns = 4,
  }) {
    const record = await this.getSessionDebateSnapshot(cwd, sessionId, debateId);
    if (!record) {
      throw new Error('未找到可回流的群聊记录，请先发起一次群聊。');
    }
    if (this.activeRuns.has(record.id)) {
      throw new Error('该群聊正在运行中，请直接发送消息或等待本轮结束后再回流。');
    }

    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = this.#rebuildRosterFromRecord(record, settings);

    const ledgerSummary = Array.isArray(ledgerEntries) && ledgerEntries.length > 0
      ? ledgerEntries.slice(-5).map(e => `- [${e.verdict}] ${e.hypothesisOrChange} => 结果: ${e.metrics}`).join('\n')
      : '(暂无台账记录)';

    const feedbackLines = [
      '### 执行结果回流与未达预期会诊请求',
      userNote ? `**用户说明**：${userNote.trim()}` : '',
      auditSummary ? `**最近督导审计摘要**：\n${auditSummary.trim()}` : '',
      `**近期验证台账**：\n${ledgerSummary}`,
      gitDiffStat ? `**代码变更摘要 (Git Diff)**：\n\`\`\`text\n${gitDiffStat.slice(0, 3500)}\n\`\`\`` : '',
      logExcerpt ? `**运行/测试日志关键片段**：\n\`\`\`text\n${logExcerpt.slice(0, 3500)}\n\`\`\`` : '',
      '',
      '请全体成员对照各自判断与上述真实运行现象，进行根因复盘并给出修正后的下一步方案！',
    ].filter(Boolean).join('\n\n');

    record.messages.push({
      id: `msg_emp_${Date.now()}`,
      roleId: 'empirical-feedback',
      roleName: '结果回流反馈',
      roleAvatar: '回',
      roleBadge: 'FEEDBACK',
      text: feedbackLines,
      mentions: [],
      createdAt: new Date().toISOString(),
    });

    record.reopenCount = (record.reopenCount || 0) + 1;
    return this.#resumeRecordLifecycle(record, roster, settings, {
      cwd: cwd || record.cwd,
      sessionId: sessionId || record.sessionId,
      extraTurns: Math.max(2, Math.min(12, Number(extraTurns) || 4)),
    });
  }

  #rebuildRosterFromRecord(record, settings) {
    return resolveDebateRoster({
      mode: record.mode || 'template',
      templateId: record.templateId,
      participantIds: (record.participants || []).map(p => p.id),
      storedParticipants: record.participants,
      settings,
    });
  }

  async #resumeRecordLifecycle(record, roster, settings, {
    cwd,
    sessionId,
    extraTurns = 4,
    skipBlindRound = true,
    patrolRound = 0,
    pendingUserMessages = [],
  }) {
    if (cwd) record.cwd = cwd;
    if (sessionId) record.sessionId = sessionId;
    record.phase = skipBlindRound ? 'free_debate' : 'blind_round';
    record.maxTurns = record.turnCount + Math.max(1, Number(extraTurns) || 4);
    record.consecutiveMentionHops = 0;
    record.updatedAt = new Date().toISOString();
    if (record.cwd) await saveDebateRecord(record.cwd, record);
    if (record.sessionId) this.latestDebateBySession.set(record.sessionId, record.id);

    const runState = this.#createRunController(record.id, record, roster, settings, {
      skipBlindRound,
      patrolRound,
      pendingUserMessages,
    });
    this.activeRuns.set(record.id, runState);
    runState.promise = this.#driveDebateLifecycle(runState).finally(() => {
      if (this.activeRuns.get(record.id) === runState) {
        this.activeRuns.delete(record.id);
      }
    });

    this.emit(record.sessionId, 'debate/state', { debateId: record.id, phase: record.phase, record });
    return { debateId: record.id, record, completion: runState.promise };
  }

  #createRunController(debateId, record, roster, settings, {
    skipBlindRound = false,
    patrolRound = 0,
    pendingUserMessages = [],
  } = {}) {
    return {
      debateId,
      record,
      roster,
      settings,
      skipBlindRound,
      patrolRound,
      paused: false,
      resumeResolver: null,
      forceConverge: false,
      pendingUserMessages: [...pendingUserMessages],
      saveChain: Promise.resolve(),
      abortController: new AbortController(),
      promise: null,
    };
  }

  #emitActivity(run, roleId, roleName, detail = '') {
    this.emit(run.record.sessionId, 'debate/activity', {
      debateId: run.debateId,
      roleId,
      roleName,
      detail,
    });
  }

  #resolveEffectiveRoute(run, roleId) {
    const taskOverride = run.record?.taskModelOverrides?.[roleId];
    if (taskOverride?.provider && taskOverride?.model) {
      return {
        provider: taskOverride.provider,
        model: taskOverride.model,
        source: 'task-pinned',
      };
    }
    return resolveRoleModelRoute(this.ctx, run.record.sessionId, roleId, run.settings);
  }

  async #waitIfPaused(run) {
    while (run.paused && !run.abortController.signal.aborted && !run.forceConverge) {
      await new Promise((resolve) => {
        run.resumeResolver = resolve;
      });
    }
  }

  #enqueuePersist(run) {
    run.saveChain = run.saveChain
      .then(async () => {
        run.record.updatedAt = new Date().toISOString();
        if (run.record.cwd) {
          await saveDebateRecord(run.record.cwd, run.record);
        }
        this.emit(run.record.sessionId, 'debate/state', {
          debateId: run.debateId,
          phase: run.record.phase,
          record: run.record,
        });
      })
      .catch(() => {});
    return run.saveChain;
  }

  async #driveDebateLifecycle(run) {
    const { record } = run;
    try {
      run.settings = await readGlobalSettings({ globalDir: this.globalDir });
      if ((run.patrolRound > 1 || (record.patrol && run.skipBlindRound)) && record.enableEvidence) {
        record.workspaceBrief = await buildWorkspaceBrief(
          record.cwd,
          this.#readSessionEvents(record.sessionId),
        );
      }

      if (record.patrol) {
        record.phase = 'free_debate';
        await this.#enqueuePersist(run);
        await this.#runPatrolTurn(run);
        while (run.pendingUserMessages.length > 0 && !run.abortController.signal.aborted) {
          await this.#runPatrolTurn(run);
        }
        if (!run.abortController.signal.aborted) {
          record.synthesis = null;
          record.phase = 'completed';
          this.#syncPatrolTimer(record);
          await this.#enqueuePersist(run);
        }
        return record;
      }

      if (!run.skipBlindRound) {
        record.phase = 'blind_round';
        await this.#enqueuePersist(run);
        await this.#runBlindRound(run);
      }

      if (!run.forceConverge && !run.abortController.signal.aborted) {
        record.phase = 'free_debate';
        await this.#enqueuePersist(run);
        await this.#runFreeDebateLoop(run);
      }

      if (!run.abortController.signal.aborted) {
        record.phase = 'synthesizing';
        await this.#enqueuePersist(run);
        await this.#runSynthesis(run);
        record.phase = 'completed';
        await this.#enqueuePersist(run);
      }
      return record;
    } catch (error) {
      record.phase = run.abortController.signal.aborted ? 'aborted' : 'error';
      record.lastError = error instanceof Error ? error.message : String(error);
      if (record.patrol && !run.abortController.signal.aborted) {
        this.#syncPatrolTimer(record);
      }
      await this.#enqueuePersist(run);
      this.emit(record.sessionId, 'debate/error', {
        debateId: run.debateId,
        error: record.lastError,
      });
      throw error;
    }
  }

  async #planAndGatherRoleEvidence(run, role, contextSummary, maxQueries = 2) {
    const { record } = run;
    if (!record.enableEvidence || maxQueries <= 0) {
      return { traces: [], formattedBlock: '' };
    }
    if (!record.cwd && !record.patrol) {
      return { traces: [], formattedBlock: '' };
    }

    const route = this.#resolveEffectiveRoute(run, role.id);
    if (!route) return { traces: [], formattedBlock: '' };

    this.#emitActivity(run, role.id, role.name, '正在检索相关代码与运行状态…');

    const plannerSystem = [
      `你是「${role.name}」的只读取证规划器。`,
      `为了防止凭空脑补，你最多可申请 ${maxQueries} 条固定安全只读白名单查询来核实文件、日志、Git 或进程状态。`,
      '只输出一个严格 JSON 对象，格式如下（若无需查证则 queries 为空数组）：',
      '{"queries": [{"kind": "read"|"grep"|"tail_log"|"file_stat"|"git_diff"|"git_log"|"process_list"|"gpu_status"|"list", "path": "相对路径", "startLine": 1, "endLine": 100, "pattern": "搜索词", "filter": "进程名关键词"}]}',
    ].join('\n');

    try {
      const planRes = await streamRoleLlm(this.ctx, {
        route,
        system: plannerSystem,
        userText: `议题：${record.topic}\n${role.task ? `负责任务：${role.task}\n` : ''}\n工作区概览：\n${record.workspaceBrief || '(无)'}\n\n当前关注点：\n${contextSummary}`,
        maxTokens: 360,
        timeoutMs: 35_000,
        signal: run.abortController.signal,
      });
      const parsed = extractFirstJsonObject(planRes.text);
      const queries = Array.isArray(parsed?.queries) ? parsed.queries : [];
      if (queries.length === 0) return { traces: [], formattedBlock: '' };
      const batch = await executeEvidenceBatch(record.cwd, queries, maxQueries);
      if (batch.traces.length > 0) {
        const paths = batch.traces.map(t => t.path || t.kind).filter(Boolean).slice(0, 2).join(', ');
        this.#emitActivity(run, role.id, role.name, `已查阅 ${paths}`);
      }
      return batch;
    } catch {
      return { traces: [], formattedBlock: '' };
    }
  }

  async #streamRoleSpeech(run, role, { system, userText, tempId, maxTokens = 1600, formatStreamText }) {
    const { record } = run;
    const route = this.#resolveEffectiveRoute(run, role.id);
    let lastEmit = 0;

    this.#emitActivity(run, role.id, role.name, '正在组织发言…');

    const result = await streamRoleLlm(this.ctx, {
      route,
      system,
      userText,
      maxTokens,
      signal: run.abortController.signal,
      onDelta: (fullText) => {
        const now = Date.now();
        if (now - lastEmit >= STREAM_EMIT_INTERVAL_MS) {
          lastEmit = now;
          const visibleText = typeof formatStreamText === 'function' ? formatStreamText(fullText) : fullText;
          this.emit(record.sessionId, 'debate/stream', {
            debateId: run.debateId,
            tempMessageId: tempId,
            roleId: role.id,
            roleName: role.name,
            roleAvatar: role.avatar || role.name?.slice(0, 1) || 'A',
            roleBadge: role.badge,
            modelRoute: route,
            text: visibleText,
          });
        }
      },
    });

    this.#emitActivity(run, role.id, role.name, '');
    return result;
  }

  async #executeRoleTurn(run, role, {
    evidenceContext = '',
    maxQueries = 2,
    system = '',
    userText = '',
    tempId = `turn_${Date.now()}_${role.id}`,
    maxTokens = 1300,
    isBlindOpening = false,
    routingReason,
    mentionHop,
    moderatorNote = '',
    knownVerifiedPaths = [],
    formatStreamText,
    transformSpeech,
  } = {}) {
    const { record, roster } = run;
    const evidence = await this.#planAndGatherRoleEvidence(run, role, evidenceContext, maxQueries);
    const fullUserPrompt = evidence.formattedBlock
      ? `${userText}\n\n## 你刚刚执行的只读工作区取证结果\n${evidence.formattedBlock}`
      : userText;

    const speech = await this.#streamRoleSpeech(run, role, {
      system,
      userText: fullUserPrompt,
      tempId,
      maxTokens,
      formatStreamText,
    });

    const transformed = typeof transformSpeech === 'function'
      ? transformSpeech(speech.text)
      : { text: speech.text, meta: null };

    const verified = verifyEvidenceCitations(
      transformed.text,
      evidence.traces,
      knownVerifiedPaths,
    );
    for (const vp of verified.newlyVerifiedPaths) {
      if (!record.verifiedPathRegistry.includes(vp)) {
        record.verifiedPathRegistry.push(vp);
      }
    }

    const entry = {
      id: isBlindOpening
        ? `msg_blind_${role.id}_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`
        : `msg_${Date.now()}_${role.id}`,
      roleId: role.id,
      roleName: role.name,
      roleAvatar: role.avatar || role.name.slice(0, 1),
      roleBadge: role.badge,
      isBlindOpening,
      ...(routingReason ? { routingReason } : {}),
      ...(typeof mentionHop === 'number' ? { mentionHop } : {}),
      ...(moderatorNote ? { moderatorNote } : {}),
      modelRoute: speech.route,
      evidence: evidence.traces.map(t => ({ kind: t.kind, path: t.path || '', summary: t.summary })),
      verifiedCitations: verified.verifiedCitations,
      unverifiedClaims: verified.unverifiedClaims,
      ...(isBlindOpening ? { newlyVerifiedPaths: verified.newlyVerifiedPaths } : {}),
      text: verified.sanitizedText,
      mentions: extractRoleMentions(verified.sanitizedText, roster.participants, role.id),
      ...(run.patrolRound > 0 ? { patrolRound: run.patrolRound } : {}),
      createdAt: new Date().toISOString(),
    };

    if (isBlindOpening) {
      record.blindEntries.push(entry);
      record.roleAnchors[entry.roleId] = entry.text;
    } else {
      record.turnCount += 1;
    }
    record.messages.push(entry);
    this.emit(record.sessionId, 'debate/message', { debateId: run.debateId, message: entry });
    await this.#enqueuePersist(run);
    return { entry, meta: transformed.meta };
  }

  async #runPatrolTurn(run) {
    await this.#waitIfPaused(run);
    if (run.abortController.signal.aborted) return;

    const { record, roster } = run;
    const role = roster.participants[0];
    if (!role) return;

    const userFollowUp = run.pendingUserMessages.splice(0).map(m => m.text).join('\n').trim();
    const isTick = !userFollowUp;
    const goal = role.task || record.sharedGoal || record.topic;

    const historyLines = record.messages
      .slice(-6)
      .filter(m => !(isTick && m.roleId === 'system' && m.patrolRound === run.patrolRound))
      .map((m) => {
        if (m.roleId === 'system') return `[系统] ${m.text}`;
        if (m.roleId === 'user') return `[用户] ${m.text}`;
        return `[前序巡检] ${m.text.slice(0, 220)}`;
      })
      .join('\n');

    const system = buildTopicFocusedSystemPrompt(role, {
      topic: record.topic,
      workspaceBrief: record.workspaceBrief,
      lightweight: true,
    });

    const userPrompt = [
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

    const { meta } = await this.#executeRoleTurn(run, role, {
      evidenceContext: userFollowUp ? `回应用户追问并核实：${userFollowUp}` : `定时巡检核查：${goal}`,
      maxQueries: 2,
      system,
      userText: userPrompt,
      tempId: `patrol_${run.patrolRound || record.turnCount + 1}_${role.id}`,
      maxTokens: 700,
      isBlindOpening: false,
      routingReason: userFollowUp ? 'human-mention' : 'patrol-tick',
      knownVerifiedPaths: record.verifiedPathRegistry,
      formatStreamText: stripPatrolControlBlock,
      transformSpeech: (raw) => {
        const parsed = parsePatrolAgentOutput(raw);
        return { text: parsed.cleanText, meta: parsed };
      },
    });

    if (!record.patrol || !meta) return;
    record.patrol.lastVerdict = meta.verdict;
    const reachedCap = isTick && record.patrol.runCount >= record.patrol.maxRuns;
    if (meta.verdict === 'DONE' || reachedCap) {
      record.patrol.enabled = false;
      record.patrol.nextRunAt = null;
    }

    let notifiedMain = false;
    if (meta.notifyMain && meta.messageToMain && this.onPatrolAnomaly) {
      const res = await Promise.resolve(this.onPatrolAnomaly(record, meta)).catch(() => ({ delivered: false }));
      notifiedMain = res === undefined || res === true || Boolean(res?.delivered);
    }

    if (isTick || notifiedMain || meta.verdict === 'DONE') {
      const roundNo = run.patrolRound || record.patrol.runCount || 1;
      const statusParts = [];
      if (meta.verdict === 'DONE') {
        statusParts.push('目标已达成，定时巡检自动结束');
      } else if (meta.verdict === 'ANOMALY') {
        statusParts.push('检测到停滞或异常');
      } else if (isTick) {
        statusParts.push(`正常推进中${reachedCap ? '（已达次数上限，自动停表）' : ''}`);
      }
      if (notifiedMain) {
        statusParts.push('已向主对话发送提醒');
      }
      if (statusParts.length > 0) {
        const summaryTip = {
          id: `msg_patrol_sum_${roundNo}_${Date.now()}`,
          roleId: 'system',
          roleName: '系统',
          patrolRound: roundNo,
          text: `${isTick ? `第 ${roundNo} 次巡检：` : '巡检跟进：'}${statusParts.join(' · ')}`,
          createdAt: new Date().toISOString(),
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
  async #runBlindRound(run) {
    const { record, roster } = run;
    const participants = roster.participants;
    const isTaskMode = record.mode === 'tasks';
    const isSingle = participants.length === 1;

    await Promise.all(participants.map(async (role) => {
      const system = buildTopicFocusedSystemPrompt(role, {
        topic: record.topic,
        workspaceBrief: record.workspaceBrief,
        lightweight: isSingle,
        antiSycophancyExtra: isSingle
          ? ''
          : '【物理盲审隔离锁】当前为第 1 轮全员独立分析，其他成员的发言尚未公开。请完全基于自身分工与只读取证结果独立输出，控制在 420 字以内。',
      });

      const userPrompt = isTaskMode
        ? [
          `请完成分配给你的任务并汇报核心发现：\n**你的任务**：${role.task}`,
          record.sharedGoal ? `**共享目标**：${record.sharedGoal}` : '',
          isSingle
            ? '\n请直奔主题简明输出核查结论与涉及的代码/文件依据（基于只读取证标注 `[Verified: path#Lx-Ly]`）。'
            : '\n请直奔主题输出（区分 `[Verified: path#Lx-Ly]` 与 `[Hypothesis]`）：\n1. **核查结论与关键发现**\n2. **涉及的代码/接口细节**\n3. **需要其他群成员配合或核对的点**',
        ].filter(Boolean).join('\n')
        : [
          `请针对以下议题发表你的【首轮独立盲审立论】：\n${record.topic}`,
          '\n请按以下紧凑结构输出：\n1. **核心判断与主张**（区分 `[Verified: path#Lx-Ly]` 与 `[Hypothesis]`）\n2. **代码、架构或理论依据**\n3. **关键风险与边界情况**\n4. **最小可复现验证方式与判据**',
        ].filter(Boolean).join('\n');

      const { entry } = await this.#executeRoleTurn(run, role, {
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

  async #selectNextSpeaker(run) {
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
      return this.#moderatorDecide(run, userMsg.text);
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
    return this.#moderatorDecide(run);
  }

  async #moderatorDecide(run, latestUserPrompt = '') {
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
    const route = this.#resolveEffectiveRoute(run, roster.moderator.id);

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

    this.#emitActivity(run, 'moderator', roster.moderator.name, '正在协调下一位发言成员…');

    try {
      const res = await streamRoleLlm(this.ctx, {
        route,
        system: modSystem,
        userText: `群聊主题：${record.topic}\n${latestUserPrompt ? `用户最新消息：${latestUserPrompt}\n` : ''}\n成员统计：\n${countSummary}\n\n最近群聊记录：\n${recentSlice}`,
        maxTokens: 380,
        timeoutMs: 40_000,
        signal: run.abortController.signal,
      });
      this.#emitActivity(run, 'moderator', roster.moderator.name, '');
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
      this.#emitActivity(run, 'moderator', roster.moderator.name, '');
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

  buildRoleTurnPrompt(record, role, focusQuestion = '') {
    const ownAnchor = record.roleAnchors[role.id] || '(无首轮记录)';
    const ownLaterMsgs = record.messages
      .filter(m => !m.isBlindOpening && m.roleId === role.id)
      .map((m, idx) => `第 ${idx + 1} 次发言摘要: ${m.text.slice(0, 280)}`)
      .join('\n');

    const nonBlind = record.messages.filter(m => !m.isBlindOpening && m.roleId !== 'system');
    const recentWindow = nonBlind.slice(-8);
    const olderCount = Math.max(0, nonBlind.length - recentWindow.length);

    const blindDigest = record.blindEntries
      .filter(b => b.roleId !== role.id)
      .map(b => `- [${b.roleName} (@${b.roleId})] 首轮汇报：\n${b.text.slice(0, 360)}`)
      .join('\n\n');

    const recentTranscript = recentWindow
      .map(m => `[${m.roleName} (@${m.roleId})]:\n${m.text}`)
      .join('\n\n---\n\n');

    const sections = [
      `## 1. 你的首轮独立盲审底牌（跨轮记忆锚点）\n${ownAnchor}`,
      ownLaterMsgs ? `## 2. 你此前在群聊中的历次表态\n${ownLaterMsgs}` : '',
      blindDigest ? `## 3. 其他群成员首轮汇报概览\n${blindDigest}` : '',
      olderCount > 0 ? `> 注：较早的 ${olderCount} 条消息已折叠，以下为最近 ${recentWindow.length} 条群聊记录。` : '',
      recentTranscript ? `## 4. 最近群聊记录\n${recentTranscript}` : '',
      `## 5. 本步聚焦任务（最高优先级）\n${focusQuestion}`,
      '输出要求：控制在 380 字以内；像真实技术群聊一样直接回应争点或对表细节，严禁客套寒暄与无依据附和！如需追问其他成员，请在末尾写 `@成员ID`（如 `@agent1`、`@skeptic`）。',
    ];

    return sections.filter(Boolean).join('\n\n');
  }

  async #runFreeDebateLoop(run) {
    const { record, roster } = run;
    const isSingle = roster.participants.length === 1;

    while (record.turnCount < record.maxTurns && !run.forceConverge && !run.abortController.signal.aborted) {
      await this.#waitIfPaused(run);
      if (run.forceConverge || run.abortController.signal.aborted) break;

      const decision = await this.#selectNextSpeaker(run);
      if (decision.action === 'converge') {
        break;
      }

      const speaker = decision.role;
      const system = buildTopicFocusedSystemPrompt(speaker, {
        topic: record.topic,
        workspaceBrief: record.workspaceBrief,
        lightweight: isSingle,
      });

      const basePrompt = this.buildRoleTurnPrompt(record, speaker, decision.focusQuestion);
      await this.#executeRoleTurn(run, speaker, {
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

  async #runSynthesis(run) {
    const { record, roster } = run;
    const route = this.#resolveEffectiveRoute(run, roster.moderator.id);

    this.#emitActivity(run, 'moderator', roster.moderator.name, '正在生成群小结…');

    const fullDigest = record.messages
      .filter(m => m.roleId !== 'system')
      .map((m) => {
        const stageTag = m.isBlindOpening ? '[首轮]' : '[群聊]';
        return `${stageTag} ${m.roleName} (@${m.roleId}):\n${m.text}`;
      })
      .join('\n\n---\n\n')
      .slice(-22_000);

    const synthSystem = [
      roster.moderator.systemPrompt,
      '现在请对整场群聊做【反和稀泥终局收敛与监督契约提取】。',
      '铁律：整合清晰的下一步执行方案，并完整保留群内尚未被完全排除的风险提示或不同意见，严禁强行抹平！',
      '请输出严格 JSON 对象，结构如下：',
      JSON.stringify({
        recommendedDirection: '分步骤的可执行实施方案与最小验证步骤',
        evidenceSummary: ['经核实的关键代码/配置/日志依据 1', '依据 2'],
        preservedDissent: ['待留意的边界风险或不同意见 1'],
        falsificationCriteria: '明确的测试/现象叫停条件与回群复盘判据',
        draftContract: {
          objective: '一句话执行核心目标',
          immutablePaths: ['tests/', 'eval.py'],
          allowedPaths: ['允许修改的模块/配置路径'],
          lockedInvariants: ['变更边界约束 1', '验证完整性要求 2'],
          falsificationRule: '验证未达预期触发回群重聊的具体判据',
        },
      }, null, 2),
    ].join('\n');

    try {
      const res = await streamRoleLlm(this.ctx, {
        route,
        system: synthSystem,
        userText: `群聊主题：${record.topic}\n\n已核实工作区路径：${record.verifiedPathRegistry.join(', ') || '(无)'}\n\n完整群聊记录：\n${fullDigest}`,
        maxTokens: 2200,
        timeoutMs: 90_000,
        signal: run.abortController.signal,
      });

      const parsed = extractFirstJsonObject(res.text);
      const skepticMsgs = record.messages.filter(m => m.roleId === 'skeptic');
      const fallbackDissent = skepticMsgs.length > 0
        ? [`红队审视员 (@skeptic) 提示风险：${skepticMsgs[skepticMsgs.length - 1].text.slice(0, 260)}`]
        : [];

      const preservedDissent = Array.isArray(parsed?.preservedDissent)
        ? parsed.preservedDissent.map(String).filter(Boolean)
        : fallbackDissent;

      const draftContract = normalizeSupervisionContract({
        sourceDebateId: record.id,
        objective: parsed?.draftContract?.objective || `按群聊结论执行：${record.topic}`,
        immutablePaths: parsed?.draftContract?.immutablePaths,
        allowedPaths: parsed?.draftContract?.allowedPaths,
        lockedInvariants: parsed?.draftContract?.lockedInvariants,
        falsificationRule: parsed?.draftContract?.falsificationRule || parsed?.falsificationCriteria,
        preservedRisks: preservedDissent,
      });

      record.synthesis = {
        recommendedDirection: typeof parsed?.recommendedDirection === 'string' && parsed.recommendedDirection.trim()
          ? parsed.recommendedDirection.trim()
          : res.text,
        evidenceSummary: Array.isArray(parsed?.evidenceSummary) ? parsed.evidenceSummary.map(String) : [],
        preservedDissent,
        falsificationCriteria: typeof parsed?.falsificationCriteria === 'string' && parsed.falsificationCriteria.trim()
          ? parsed.falsificationCriteria.trim()
          : draftContract.falsificationRule,
        draftContract,
        synthesizedBy: res.route,
        completedAt: new Date().toISOString(),
      };
    } finally {
      this.#emitActivity(run, 'moderator', roster.moderator.name, '');
    }
  }
}

export function buildHandoffExecutionPrompt(debateRecord, contract) {
  const syn = debateRecord?.synthesis;
  const dissentLines = (syn?.preservedDissent || contract.preservedRisks || [])
    .map(d => `- ${d}`)
    .join('\n');
  const invariantLines = (contract.lockedInvariants || [])
    .map(i => `- ${i}`)
    .join('\n');

  return [
    `<debate_execution_handoff debate_id="${debateRecord?.id || 'manual'}" contract_id="${contract.id}">`,
    `## 多 Agent 群聊移交执行任务：${debateRecord?.topic || contract.objective}`,
    '',
    '### 1. 讨论结论与实施步骤',
    syn?.recommendedDirection || contract.objective,
    '',
    '### 2. 独立执行督导硬红线（后台 Supervisor Agent 已挂载实时巡检）',
    `- **不可触碰的保护路径**：${contract.immutablePaths.map(p => `\`${p}\``).join(', ') || '(无)'}`,
    contract.allowedPaths.length > 0
      ? `- **允许修改范围**：${contract.allowedPaths.map(p => `\`${p}\``).join(', ')}`
      : '',
    invariantLines,
    '',
    dissentLines ? `### 3. 待留意的边界风险与不同意见\n${dissentLines}\n` : '',
    `### 4. 叫停与止损条件\n${contract.falsificationRule}`,
    '',
    '> 请严格遵循上述变更边界与验证完整性要求开始执行，并在完成后汇报真实测试/验证结果与相关路径。',
    '</debate_execution_handoff>',
  ].filter(Boolean).join('\n');
}
