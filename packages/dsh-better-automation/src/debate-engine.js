import { detectGateToolInEvent } from '@local/dsh-better-shared/host';
import { buildWorkspaceBrief, executeEvidenceBatch, summarizeMainSessionEvents, verifyEvidenceCitations } from './evidence.js';
import { readServiceSafe, resolveRoleModelRoute, streamRoleLlm } from './model-router.js';
import { buildTopicFocusedSystemPrompt, DEFAULT_BOT_TASKS, DEFAULT_PATROL_TASKS, resolveDebateRoster } from './roles-presets.js';
import { extractMainSessionContextDigest, resolveSessionCwdWithColdFallback } from './session-bridge.js';
import { deleteDebateRecord, deleteDebateRecordAcrossWorkspaces, doesRecordInvolveSession, isMultiSessionConvergedRecord, listDebateRecords, listSessionDebateRecords, readConvergedDebateMirror, readDebateRecord, readGlobalSettings, saveDebateRecord, saveDebateRecordAcrossWorkspaces } from './storage.js';
import { extractFirstJsonObject, extractRoleMentions, formatLocalClockTime, normalizePatrolConfig } from './debate-output.js';

import { runPatrolTurn, runBlindRound, runFreeDebateLoop, runSynthesis } from './debate-phases.js';

export { MAX_MENTION_HOPS } from './debate-phases.js';
const STREAM_EMIT_INTERVAL_MS = 90;
const MAX_SESSION_CACHE = 256;

let msgSeq = 0;

function nextMsgId(prefix = 'msg') {
  msgSeq = (msgSeq + 1) % 1_000_000_000;
  return `${prefix}_${Date.now()}_${msgSeq}`;
}

function setBoundedMap(map, key, value, maxEntries = MAX_SESSION_CACHE) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedSet(set, value, maxEntries = MAX_SESSION_CACHE) {
  if (!value) return;
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export class DebateEngine {
  constructor({ ctx, globalDir, onEvent, onPatrolAnomaly, onRecordStateChange, turnEndDebounceMs = 600 } = {}) {
    this.ctx = ctx;
    this.globalDir = globalDir;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.onPatrolAnomaly = typeof onPatrolAnomaly === 'function' ? onPatrolAnomaly : null;
    this.onRecordStateChange = typeof onRecordStateChange === 'function' ? onRecordStateChange : null;
    this.turnEndDebounceMs = Math.max(10, Number(turnEndDebounceMs) || 600);
    /** debateId -> runtime controller */
    this.activeRuns = new Map();
    /** debateId -> Timeout */
    this.patrolTimers = new Map();
    /** debateId -> latest record reference for active patrols & turn_end bots */
    this.patrolRecords = new Map();
    /** sessionId -> latest active debateId */
    this.latestDebateBySession = new Map();
    /** sessionId -> { askedUser, exitedPlan, planActive } */
    this.turnGateStates = new Map();
    /** sessionId -> Timeout */
    this.botDebounceTimers = new Map();
    /** sessionId set hydrated from disk for turn_end bot lookup */
    this.hydratedBotSessions = new Set();
    /** workspace+session keys hydrated for timer patrol restoration */
    this.hydratedPatrolWorkspaces = new Set();
    /** synchronous TOCTOU lock keys acquired prior to first await */
    this.pendingLocks = new Set();
    this.disposed = false;
  }

  disposeAll() {
    this.disposed = true;
    for (const timer of this.patrolTimers.values()) {
      clearTimeout(timer);
    }
    this.patrolTimers.clear();
    for (const timer of this.botDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.botDebounceTimers.clear();
    this.patrolRecords.clear();
    this.turnGateStates.clear();
    this.latestDebateBySession.clear();
    this.hydratedBotSessions.clear();
    this.hydratedPatrolWorkspaces.clear();
    this.pendingLocks.clear();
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

  #clearBotDebounce(sessionId) {
    const existing = this.botDebounceTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.botDebounceTimers.delete(sessionId);
    }
  }

  #clearPatrolTimer(debateId) {
    const existing = this.patrolTimers.get(debateId);
    if (existing) {
      clearTimeout(existing);
      this.patrolTimers.delete(debateId);
    }
    this.patrolRecords.delete(debateId);
  }

  #syncPatrolTimer(record, { rehydrating = false } = {}) {
    if (!record?.id || this.disposed) return false;
    this.#clearPatrolTimer(record.id);
    const p = record.patrol;
    if (!p?.enabled || p.lastVerdict === 'DONE' || p.runCount >= p.maxRuns) {
      if (p) {
        p.enabled = false;
        p.nextRunAt = null;
      }
      return false;
    }
    if (p.trigger === 'turn_end') {
      p.nextRunAt = null;
      setBoundedMap(this.patrolRecords, record.id, record);
      return false;
    }
    const delayMs = p.intervalMs >= 50 ? p.intervalMs : p.intervalMinutes * 60_000;
    let targetMs;
    let updatedNextRunAt = false;
    if (rehydrating) {
      const parsedNext = p.nextRunAt ? Date.parse(p.nextRunAt) : Number.NaN;
      if (Number.isFinite(parsedNext) && parsedNext > Date.now() + 500) {
        targetMs = parsedNext;
      } else {
        targetMs = Date.now() + Math.min(delayMs, 3_000);
        p.nextRunAt = new Date(targetMs).toISOString();
        updatedNextRunAt = true;
      }
    } else {
      targetMs = Date.now() + delayMs;
      p.nextRunAt = new Date(targetMs).toISOString();
    }
    setBoundedMap(this.patrolRecords, record.id, record);

    const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;
    const scheduleNextChunk = () => {
      const remainingMs = Math.max(0, targetMs - Date.now());
      const chunkMs = Math.min(remainingMs, MAX_SAFE_TIMEOUT_MS);
      const timer = setTimeout(() => {
        this.patrolTimers.delete(record.id);
        if (this.disposed || !p.enabled) return;
        if (targetMs - Date.now() > 50) {
          scheduleNextChunk();
          return;
        }
        void this.continueDebate({
          cwd: record.cwd,
          sessionId: record.sessionId,
          debateId: record.id,
          extraTurns: 1,
          isPatrolTick: true,
        }).catch(() => {});
      }, chunkMs);
      timer.unref?.();
      this.patrolTimers.set(record.id, timer);
    };
    scheduleNextChunk();
    return updatedNextRunAt;
  }

  async rehydrateWorkspacePatrols(cwd, sessionId = '', recordsHint = null) {
    if (this.disposed || (!cwd && !Array.isArray(recordsHint))) return;
    const cacheKey = `${cwd || ''}::${sessionId || ''}`;
    if (!Array.isArray(recordsHint) && this.hydratedPatrolWorkspaces.has(cacheKey)) {
      return;
    }
    addBoundedSet(this.hydratedPatrolWorkspaces, cacheKey);

    const records = Array.isArray(recordsHint)
      ? recordsHint
      : (cwd ? await listDebateRecords(cwd, 15) : []);
    if (this.disposed) return;

    for (const rec of records) {
      if (this.disposed) break;
      if (!rec?.id || !rec.patrol?.enabled) continue;
      if (rec.patrol.lastVerdict === 'DONE' || rec.patrol.runCount >= rec.patrol.maxRuns) continue;
      if (sessionId && rec.sessionId && rec.sessionId !== sessionId) continue;
      if (this.activeRuns.has(rec.id) || this.patrolTimers.has(rec.id) || this.patrolRecords.has(rec.id)) {
        continue;
      }
      if (cwd && !rec.cwd) rec.cwd = cwd;
      if (sessionId && !rec.sessionId) rec.sessionId = sessionId;
      const updatedNext = this.#syncPatrolTimer(rec, { rehydrating: true });
      if (updatedNext && rec.cwd && !this.disposed) {
        await saveDebateRecord(rec.cwd, rec).catch(() => {});
      }
    }
  }

  observeSessionEvent(session, event, { isPlanMode } = {}) {
    if (this.disposed || !session || !event || session?.header?.origin === 'subagent') return;
    const sessionId = session?.header?.id;
    if (!sessionId || typeof event.type !== 'string') return;

    const cwd = session?.header?.cwd;
    if (cwd && !this.hydratedPatrolWorkspaces.has(`${cwd}::${sessionId}`)) {
      void this.rehydrateWorkspacePatrols(cwd, sessionId).catch(() => {});
    }

    let gate = this.turnGateStates.get(sessionId);
    if (!gate) {
      gate = { askedUser: false, exitedPlan: false, planActive: false };
    }
    setBoundedMap(this.turnGateStates, sessionId, gate);

    if (event.type === 'turn/start') {
      this.#clearBotDebounce(sessionId);
      gate.askedUser = false;
      gate.exitedPlan = false;
      return;
    }

    if (event.type === 'plan/mode') {
      gate.planActive = Boolean(event.data?.active);
      return;
    }

    if (event.type === 'tool/call') {
      const gateKind = detectGateToolInEvent(event);
      if (gateKind === 'ask_user_question') gate.askedUser = true;
      else if (gateKind === 'exit_plan_mode') gate.exitedPlan = true;
      return;
    }

    if (event.type === 'turn/end') {
      void this.#handleMainTurnEnd(session, event, { isPlanMode }).catch(() => {});
    }
  }

  async #findArmedBotRecord(sessionId, cwd = '') {
    for (const rec of this.patrolRecords.values()) {
      if (rec?.sessionId === sessionId && rec.patrol?.enabled && rec.patrol.trigger === 'turn_end') {
        return rec;
      }
    }
    if (cwd && !this.hydratedBotSessions.has(sessionId)) {
      addBoundedSet(this.hydratedBotSessions, sessionId);
      const recent = await listDebateRecords(cwd, 15);
      await this.rehydrateWorkspacePatrols(cwd, sessionId, recent);
      for (const rec of this.patrolRecords.values()) {
        if (rec?.sessionId === sessionId && rec.patrol?.enabled && rec.patrol.trigger === 'turn_end') {
          return rec;
        }
      }
    }
    return null;
  }

  async #handleMainTurnEnd(session, event, { isPlanMode } = {}) {
    const sessionId = session?.header?.id;
    const cwd = session?.header?.cwd || '';
    if (!sessionId) return;

    const botRecord = await this.#findArmedBotRecord(sessionId, cwd);
    if (!botRecord || !botRecord.patrol?.enabled) return;

    const reasonKind = event.data?.reason?.kind || 'normal';
    const gate = this.turnGateStates.get(sessionId) || {};
    const planActive = Boolean(gate.planActive || (typeof isPlanMode === 'function' && isPlanMode()));

    let yieldNote = '';
    if (reasonKind === 'aborted') {
      yieldNote = '主对话被手动中断，本轮自动避让';
    } else if (['error', 'blocked', 'max-tokens'].includes(reasonKind)) {
      yieldNote = `主对话回合异常中止（${reasonKind}），本轮自动避让等待人工处理`;
    } else if (gate.askedUser) {
      yieldNote = '主对话正在等待你的回答，本轮自动避让（回答完成后自动恢复推进）';
    } else if (gate.exitedPlan || planActive) {
      yieldNote = '主对话处于计划审阅模式，本轮自动避让';
    }

    if (yieldNote) {
      const tip = {
        id: nextMsgId('msg_bot_yield'),
        roleId: 'system',
        roleName: '系统',
        milestoneKind: 'yield',
        text: yieldNote,
        createdAt: new Date().toISOString(),
      };
      botRecord.messages.push(tip);
      botRecord.updatedAt = tip.createdAt;
      if (cwd || botRecord.cwd) {
        await saveDebateRecord(cwd || botRecord.cwd, botRecord);
      }
      this.emit(sessionId, 'debate/message', { debateId: botRecord.id, message: tip });
      return;
    }

    this.#clearBotDebounce(sessionId);
    const timer = setTimeout(() => {
      this.botDebounceTimers.delete(sessionId);
      if (!botRecord.patrol?.enabled || botRecord.patrol.trigger !== 'turn_end') return;
      if (this.activeRuns.has(botRecord.id)) return;
      const snap = summarizeMainSessionEvents(this.#readSessionEvents(sessionId));
      if (snap.isTurnActive) return;
      void this.continueDebate({
        cwd: cwd || botRecord.cwd,
        sessionId,
        debateId: botRecord.id,
        extraTurns: 1,
        isPatrolTick: true,
      }).catch(() => {});
    }, this.turnEndDebounceMs);
    timer.unref?.();
    this.botDebounceTimers.set(sessionId, timer);
  }

  emit(sessionId, type, data) {
    try {
      this.onEvent(sessionId, { type, timestamp: Date.now(), ...data });
    } catch {
      // Listener errors must never crash engine loop.
    }
  }

  collectParticipatingSessionIds(record) {
    const ids = new Set();
    if (record?.sessionId) ids.add(record.sessionId);
    if (Array.isArray(record?.linkedSessionIds)) {
      for (const sid of record.linkedSessionIds) {
        if (sid) ids.add(sid);
      }
    }
    if (Array.isArray(record?.participants)) {
      for (const p of record.participants) {
        if (p?.linkedSessionId) ids.add(p.linkedSessionId);
      }
    }
    return [...ids];
  }

  emitForRecord(record, type, data) {
    const targets = this.collectParticipatingSessionIds(record);
    if (targets.length === 0) {
      this.emit('', type, data);
    } else {
      for (const sid of targets) {
        this.emit(sid, type, data);
      }
    }
    if (type === 'debate/state' && record) {
      try {
        this.onRecordStateChange?.(record, type);
      } catch {
        // Optional cluster sync listener must never interrupt engine flow.
      }
    }
  }

  async resolveParticipatingCwds(record, fallbackCwd = '', run = null) {
    const cwds = [];
    if (fallbackCwd) cwds.push(fallbackCwd);
    if (record?.cwd) cwds.push(record.cwd);
    const sids = this.collectParticipatingSessionIds(record);
    await Promise.all(sids.map(async (sid) => {
      const cachedCwd = run?.sessionContexts?.get?.(sid)?.cwd;
      if (cachedCwd) {
        cwds.push(cachedCwd);
        return;
      }
      const resolved = await resolveSessionCwdWithColdFallback(this.ctx, sid).catch(() => '');
      if (resolved) cwds.push(resolved);
    }));
    return cwds;
  }

  async persistRecordAcrossParticipatingWorkspaces(record, fallbackCwd = '', run = null) {
    const cwds = await this.resolveParticipatingCwds(record, fallbackCwd, run);
    if (cwds.length === 0 && !isMultiSessionConvergedRecord(record)) return;
    await saveDebateRecordAcrossWorkspaces(
      cwds,
      record,
      this.globalDir ? { globalDir: this.globalDir } : undefined,
    );
  }

  getTurnGateState(sessionId) {
    if (!sessionId) {
      return { askedUser: false, exitedPlan: false, planActive: false, botPending: false };
    }
    const gate = this.turnGateStates.get(sessionId);
    return {
      askedUser: Boolean(gate?.askedUser),
      exitedPlan: Boolean(gate?.exitedPlan),
      planActive: Boolean(gate?.planActive),
      botPending: this.botDebounceTimers.has(sessionId),
    };
  }

  getLiveSessionSummary(sessionId) {
    if (!sessionId) return { running: false, patrolActive: false, debateId: null, phase: null };
    let patrolActive = false;
    let patrolDebateId = null;
    for (const [id, rec] of this.patrolRecords.entries()) {
      if (
        rec?.sessionId === sessionId
        && rec.patrol?.enabled
        && (this.patrolTimers.has(id) || rec.patrol.trigger === 'turn_end')
      ) {
        patrolActive = true;
        patrolDebateId = id;
        break;
      }
    }
    for (const run of this.activeRuns.values()) {
      const participating = this.collectParticipatingSessionIds(run.record);
      if (run.record?.sessionId === sessionId || participating.includes(sessionId)) {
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
    if (cwd) {
      await this.rehydrateWorkspacePatrols(cwd, sessionId);
    }
    const storageOpts = this.globalDir ? { globalDir: this.globalDir } : {};
    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    if (targetId && this.activeRuns.has(targetId)) {
      return this.activeRuns.get(targetId).record;
    }
    if (targetId && this.patrolRecords.has(targetId)) {
      return this.patrolRecords.get(targetId);
    }
    if (targetId && cwd) {
      const loaded = await readDebateRecord(cwd, targetId);
      if (loaded) return loaded;
    }
    if (targetId) {
      const mirrored = await readConvergedDebateMirror(targetId, storageOpts);
      if (mirrored) return mirrored;
    }
    if (cwd || sessionId) {
      const recent = await listSessionDebateRecords(cwd, sessionId, { limit: 6, ...storageOpts });
      const preferred = (sessionId && recent.find(r => doesRecordInvolveSession(r, sessionId))) || recent[0] || null;
      if (preferred) {
        if (sessionId) setBoundedMap(this.latestDebateBySession, sessionId, preferred.id);
        return this.patrolRecords.get(preferred.id) || preferred;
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
    automationStartId,
  }) {
    const startLockKey = patrol && sessionId ? `start_patrol:${sessionId}` : '';
    if (startLockKey) {
      if (this.pendingLocks.has(startLockKey)) {
        throw new Error('当前会话正在创建自动化任务，请勿重复提交。');
      }
      this.pendingLocks.add(startLockKey);
    }

    try {
      if (automationStartId) {
        const existing = this.activeRuns.get(automationStartId)?.record
          ?? this.patrolRecords.get(automationStartId)
          ?? await readDebateRecord(cwd, automationStartId);
        if (existing?.sessionId === sessionId) {
          return { debateId: automationStartId, record: existing, completion: Promise.resolve(existing), reused: true };
        }
      }
      const isBotSetup = patrol?.trigger === 'turn_end';
      const effectiveTasks = patrol
        ? (Array.isArray(agentTasks) && agentTasks.length > 0
          ? agentTasks.slice(0, 1)
          : [{
            name: isBotSetup ? '推进助手' : '巡检助手',
            avatar: isBotSetup ? 'Bot' : '巡',
            task: String(topic ?? '').trim() || (isBotSetup ? DEFAULT_BOT_TASKS[0] : DEFAULT_PATROL_TASKS[0]),
          }])
        : agentTasks;
      const hasTasks = mode === 'tasks'
        || Boolean(patrol)
        || (Array.isArray(effectiveTasks) && effectiveTasks.some(t => (
          typeof t === 'string'
            ? Boolean(t.trim())
            : Boolean(String(t?.task || t?.linkedSessionId || '').trim())
        )));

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
          throw new Error('请至少添加一个参会主会话或填写一个智能体要执行的任务内容。');
        }
        if (!cleanTopic) {
          if (patrol) {
            const prefix = isBotSetup ? '自动推进' : '定时巡检';
            cleanTopic = `${prefix} · ${roster.participants[0].task.replace(/\s+/g, ' ').slice(0, 22)}`;
          } else if (roster.participants.some(p => Boolean(p.linkedSessionId))) {
            const briefNames = roster.participants
              .slice(0, 2)
              .map(p => (p.sessionTitle || p.name).replace(/\s+/g, ' ').slice(0, 14));
            cleanTopic = `主会话会师 · ${briefNames.join(' & ')}${roster.participants.length > 2 ? ` 等${roster.participants.length}席` : ''}`;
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
      const linkedSessionSet = new Set();
      for (const p of roster.participants) {
        if (p.routeOverride?.provider && p.routeOverride?.model) {
          taskModelOverrides[p.id] = p.routeOverride;
        }
        if (p.linkedSessionId) {
          linkedSessionSet.add(p.linkedSessionId);
        }
      }
      if (linkedSessionSet.size > 0 && sessionId) {
        linkedSessionSet.add(sessionId);
      }
      const linkedSessionIds = [...linkedSessionSet];

      const sessionEvents = this.#readSessionEvents(sessionId);
      const workspaceBrief = enableEvidence
        ? await buildWorkspaceBrief(cwd, sessionEvents)
        : '';
      const nowDate = new Date();
      const now = nowDate.toISOString();
      const debateId = automationStartId ?? `${nextMsgId('debate')}_${Math.random().toString(36).slice(2, 6)}`;
      const patrolCfg = patrol
        ? normalizePatrolConfig({ ...patrol, runCount: runImmediately !== false ? 1 : 0 })
        : null;

      const roundTitleLabel = patrolCfg?.trigger === 'turn_end' ? '自动推进' : '定时巡检';
      const initialMessages = patrolCfg && runImmediately !== false
        ? [{
          id: nextMsgId('msg_patrol_div_1'),
          roleId: 'system',
          roleName: '系统',
          patrolRound: 1,
          text: `── 第 1 次${roundTitleLabel} · ${formatLocalClockTime(nowDate)} ──`,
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
        ...(patrolCfg ? { runImmediately: runImmediately !== false } : {}),
        enableEvidence: Boolean(enableEvidence && (cwd || patrolCfg || sessionEvents.length > 0 || linkedSessionIds.length > 0)),
        workspaceBrief,
        taskModelOverrides,
        linkedSessionIds,
        handoffReceipts: {},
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
          ...(r.linkedSessionId ? {
            linkedSessionId: r.linkedSessionId,
            sessionTitle: r.sessionTitle || '',
            workspaceKey: r.workspaceKey || '',
            workspaceLabel: r.workspaceLabel || '',
          } : {}),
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
        try {
          if (cwd) await saveDebateRecord(cwd, record);
        } catch (error) {
          this.#clearPatrolTimer(debateId);
          this.patrolRecords.delete(debateId);
          throw error;
        }
        setBoundedMap(this.latestDebateBySession, sessionId, debateId);
        this.emitForRecord(record, 'debate/state', { debateId, phase: record.phase, record });
        return { debateId, record, completion: Promise.resolve(record) };
      }

      await this.persistRecordAcrossParticipatingWorkspaces(record, cwd);
      for (const sid of this.collectParticipatingSessionIds(record)) {
        setBoundedMap(this.latestDebateBySession, sid, debateId);
      }
      if (patrolCfg?.enabled && patrolCfg.trigger === 'turn_end') {
        setBoundedMap(this.patrolRecords, debateId, record);
      }

      const runState = this.#createRunController(debateId, record, roster, settings, {
        patrolRound: patrolCfg?.runCount || 0,
      });
      this.activeRuns.set(debateId, runState);

      runState.promise = this.#driveDebateLifecycle(runState).finally(() => {
        if (this.activeRuns.get(debateId) === runState) {
          this.activeRuns.delete(debateId);
        }
      });
      // Prevent Node >= 20 UnhandledPromiseRejection when callers detach background runs,
      // while preserving rejection propagation for callers that explicitly await `completion`.
      runState.promise.catch(() => {});

      this.emitForRecord(record, 'debate/state', { debateId, phase: record.phase, record });
      return { debateId, record, completion: runState.promise };
    } finally {
      if (startLockKey) {
        this.pendingLocks.delete(startLockKey);
      }
    }
  }

  interject(debateId, {
    text,
    mentions = [],
    senderName = '我',
    senderAvatar = '我',
    senderBadge = 'ME',
  } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('消息内容不能为空。');
    const run = this.activeRuns.get(debateId);
    if (!run) throw new Error('当前群聊未在运行中，请使用 sendUserMessage 自动唤醒续聊。');

    const validMentions = Array.isArray(mentions) && mentions.length > 0
      ? mentions
      : extractRoleMentions(clean, run.roster.participants, 'user');

    const msg = {
      id: nextMsgId('msg_user'),
      roleId: 'user',
      roleName: senderName,
      roleAvatar: senderAvatar,
      roleBadge: senderBadge,
      text: clean,
      mentions: validMentions,
      createdAt: new Date().toISOString(),
    };
    run.record.messages.push(msg);
    run.pendingUserMessages.push(msg);
    run.record.maxTurns = Math.max(run.record.maxTurns, run.record.turnCount + 2);
    this.emitForRecord(run.record, 'debate/message', { debateId, message: msg });
    void this.#enqueuePersist(run);
    if (run.paused) this.resume(debateId);
    return msg;
  }

  async sendUserMessage({
    cwd,
    sessionId,
    debateId = '',
    text,
    mentions = [],
    extraTurns = 2,
    senderName = '我',
    senderAvatar = '我',
    senderBadge = 'ME',
  } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('发送消息不能为空。');

    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    if (targetId && this.activeRuns.has(targetId)) {
      const msg = this.interject(targetId, { text: clean, mentions, senderName, senderAvatar, senderBadge });
      return { debateId: targetId, message: msg, activeDebate: this.activeRuns.get(targetId).record };
    }

    const opLockKey = targetId ? `debate:${targetId}` : `session:${sessionId || cwd || 'default'}`;
    if (this.pendingLocks.has(opLockKey)) {
      throw new Error('该群聊正在唤醒处理上一条请求，请稍候重试。');
    }
    this.pendingLocks.add(opLockKey);
    let secondaryLockKey = '';

    try {
      const record = await this.getSessionDebateSnapshot(cwd, sessionId, targetId);
      if (!record) {
        throw new Error('未找到当前群聊记录，请先新建一个群聊。');
      }
      if (this.activeRuns.has(record.id)) {
        const msg = this.interject(record.id, { text: clean, mentions, senderName, senderAvatar, senderBadge });
        return { debateId: record.id, message: msg, activeDebate: this.activeRuns.get(record.id).record };
      }
      if (`debate:${record.id}` !== opLockKey) {
        secondaryLockKey = `debate:${record.id}`;
        if (this.pendingLocks.has(secondaryLockKey)) {
          throw new Error('该群聊正在唤醒处理上一条请求，请稍候重试。');
        }
        this.pendingLocks.add(secondaryLockKey);
      }

      const settings = await readGlobalSettings({ globalDir: this.globalDir });
      const roster = this.#rebuildRosterFromRecord(record, settings);
      const validMentions = Array.isArray(mentions) && mentions.length > 0
        ? mentions
        : extractRoleMentions(clean, roster.participants, 'user');

      const msg = {
        id: nextMsgId('msg_user'),
        roleId: 'user',
        roleName: senderName,
        roleAvatar: senderAvatar,
        roleBadge: senderBadge,
        text: clean,
        mentions: validMentions,
        createdAt: new Date().toISOString(),
      };

      record.messages.push(msg);
      this.emitForRecord(record, 'debate/message', { debateId: record.id, message: msg });
      this.#clearPatrolTimer(record.id);

      const resumed = await this.#resumeRecordLifecycle(record, roster, settings, {
        cwd: cwd || record.cwd,
        sessionId: sessionId || record.sessionId,
        extraTurns: record.patrol ? 1 : Math.max(1, Math.min(20, Number(extraTurns) || (validMentions.length > 0 ? 2 : 3))),
        skipSynthesis: Boolean(record.synthesis),
        pendingUserMessages: [msg],
      });
      return { debateId: record.id, message: msg, activeDebate: resumed.record, completion: resumed.completion };
    } finally {
      if (secondaryLockKey) this.pendingLocks.delete(secondaryLockKey);
      this.pendingLocks.delete(opLockKey);
    }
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
        id: nextMsgId('msg_sys'),
        roleId: 'system',
        roleName: '系统',
        text: `已扩容 +${add} 步（当前上限 ${liveRun.record.maxTurns} 步）`,
        createdAt: new Date().toISOString(),
      };
      liveRun.record.messages.push(sysMsg);
      this.emitForRecord(liveRun.record, 'debate/message', { debateId: liveRun.debateId, message: sysMsg });
      if (liveRun.paused) this.resume(liveRun.debateId);
      await this.#enqueuePersist(liveRun);
      return {
        debateId: liveRun.debateId,
        activeDebate: liveRun.record,
        extendedLive: true,
        completion: liveRun.promise,
      };
    }

    const opLockKey = targetId ? `debate:${targetId}` : `session:${sessionId || cwd || 'default'}`;
    if (this.pendingLocks.has(opLockKey)) {
      if (isPatrolTick) {
        return {
          debateId: targetId,
          activeDebate: null,
          extendedLive: false,
          skippedBusy: true,
          completion: Promise.resolve(null),
        };
      }
      throw new Error('该群聊正在处理上一条续聊请求，请勿重复提交。');
    }
    this.pendingLocks.add(opLockKey);
    let secondaryLockKey = '';

    try {
      const record = await this.getSessionDebateSnapshot(cwd, sessionId, targetId);
      if (!record) {
        throw new Error('未找到可继续的群聊会话，请先新建群聊。');
      }
      if (this.activeRuns.has(record.id)) {
        const runningNow = this.activeRuns.get(record.id);
        if (isPatrolTick) {
          this.#syncPatrolTimer(runningNow.record);
          return {
            debateId: runningNow.debateId,
            activeDebate: runningNow.record,
            extendedLive: false,
            skippedBusy: true,
            completion: runningNow.promise,
          };
        }
        throw new Error('该群聊已在运行中。');
      }
      if (`debate:${record.id}` !== opLockKey) {
        secondaryLockKey = `debate:${record.id}`;
        if (this.pendingLocks.has(secondaryLockKey)) {
          if (isPatrolTick) {
            return {
              debateId: record.id,
              activeDebate: record,
              extendedLive: false,
              skippedBusy: true,
              completion: Promise.resolve(record),
            };
          }
          throw new Error('该群聊正在处理上一条续聊请求，请勿重复提交。');
        }
        this.pendingLocks.add(secondaryLockKey);
      }

      this.#clearPatrolTimer(record.id);
      const settings = await readGlobalSettings({ globalDir: this.globalDir });
      const roster = this.#rebuildRosterFromRecord(record, settings);
      const nowDate = new Date();
      const nowIso = nowDate.toISOString();

      let patrolRound = 0;
      let sysMsg;
      if (isPatrolTick) {
        patrolRound = (record.patrol?.runCount || 0) + 1;
        record.patrol = normalizePatrolConfig({
          ...(record.patrol || { enabled: false }),
          runCount: patrolRound,
          nextRunAt: null,
        }, record.patrol);
        const tickLabel = record.patrol.trigger === 'turn_end' ? '自动推进' : '定时巡检';
        sysMsg = {
          id: nextMsgId(`msg_patrol_div_${patrolRound}`),
          roleId: 'system',
          roleName: '系统',
          patrolRound,
          text: `── 第 ${patrolRound} 次${tickLabel} · ${formatLocalClockTime(nowDate)} ──`,
          createdAt: nowIso,
        };
      } else {
        sysMsg = {
          id: nextMsgId('msg_sys'),
          roleId: 'system',
          roleName: '系统',
          milestoneKind: 'group-lifecycle',
          text: `已续加 ${add} 步，群成员继续深入讨论`,
          createdAt: nowIso,
        };
      }

      record.messages.push(sysMsg);
      this.emitForRecord(record, 'debate/message', { debateId: record.id, message: sysMsg });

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
    } finally {
      if (secondaryLockKey) this.pendingLocks.delete(secondaryLockKey);
      this.pendingLocks.delete(opLockKey);
    }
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

    const storageOpts = this.globalDir ? { globalDir: this.globalDir } : {};
    const priorRec = this.activeRuns.get(targetId)?.record
      || this.patrolRecords.get(targetId)
      || (cwd ? await readDebateRecord(cwd, targetId) : null)
      || (await readConvergedDebateMirror(targetId, storageOpts));
    const affectedSids = priorRec ? this.collectParticipatingSessionIds(priorRec) : (sessionId ? [sessionId] : []);
    const affectedCwds = priorRec
      ? await this.resolveParticipatingCwds(priorRec, cwd)
      : (cwd ? [cwd] : []);

    this.#clearPatrolTimer(targetId);
    if (this.activeRuns.has(targetId)) {
      this.abort(targetId);
      this.activeRuns.delete(targetId);
    }
    for (const sid of affectedSids) {
      if (this.latestDebateBySession.get(sid) === targetId) {
        this.latestDebateBySession.delete(sid);
      }
    }
    if (affectedCwds.length > 0 || priorRec) {
      await deleteDebateRecordAcrossWorkspaces(affectedCwds, targetId, storageOpts);
    } else if (cwd) {
      await deleteDebateRecord(cwd, targetId);
    }

    const recentDebates = (cwd || sessionId)
      ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
      : [];
    const activeDebate = recentDebates[0] || null;
    if (sessionId && activeDebate) {
      setBoundedMap(this.latestDebateBySession, sessionId, activeDebate.id);
    }
    for (const sid of affectedSids) {
      this.emit(sid, 'debate/deleted', { debateId: targetId, activeDebate: sid === sessionId ? activeDebate : null });
    }
    if (priorRec) {
      try {
        this.onRecordStateChange?.(priorRec, 'debate/deleted');
      } catch {
        // Ignore optional listener error.
      }
    }
    return { deletedId: targetId, activeDebate, recentDebates, affectedSids };
  }

  pause(debateId) {
    const run = this.activeRuns.get(debateId);
    if (!run) return false;
    run.paused = true;
    run.record.phase = 'paused';
    this.emitForRecord(run.record, 'debate/state', { debateId, phase: 'paused', record: run.record });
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
    this.emitForRecord(run.record, 'debate/state', { debateId, phase: run.record.phase, record: run.record });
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
    const targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
    if (targetId && this.activeRuns.has(targetId)) {
      throw new Error('该群聊正在运行中，请直接发送消息或等待本轮结束后再回流。');
    }
    const opLockKey = targetId ? `debate:${targetId}` : `session:${sessionId || cwd || 'default'}`;
    if (this.pendingLocks.has(opLockKey)) {
      throw new Error('该群聊正在处理回流请求，请勿重复提交。');
    }
    this.pendingLocks.add(opLockKey);
    let secondaryLockKey = '';

    try {
      const record = await this.getSessionDebateSnapshot(cwd, sessionId, debateId);
      if (!record) {
        throw new Error('未找到可回流的群聊记录，请先发起一次群聊。');
      }
      if (this.activeRuns.has(record.id)) {
        throw new Error('该群聊正在运行中，请直接发送消息或等待本轮结束后再回流。');
      }
      if (`debate:${record.id}` !== opLockKey) {
        secondaryLockKey = `debate:${record.id}`;
        if (this.pendingLocks.has(secondaryLockKey)) {
          throw new Error('该群聊正在处理回流请求，请勿重复提交。');
        }
        this.pendingLocks.add(secondaryLockKey);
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
        id: nextMsgId('msg_emp'),
        roleId: 'empirical-feedback',
        roleName: '结果回流反馈',
        roleAvatar: '回',
        roleBadge: 'FEEDBACK',
        milestoneKind: 'group-lifecycle',
        text: feedbackLines,
        mentions: [],
        createdAt: new Date().toISOString(),
      });

      record.reopenCount = (record.reopenCount || 0) + 1;
      return await this.#resumeRecordLifecycle(record, roster, settings, {
        cwd: cwd || record.cwd,
        sessionId: sessionId || record.sessionId,
        extraTurns: Math.max(2, Math.min(12, Number(extraTurns) || 4)),
      });
    } finally {
      if (secondaryLockKey) this.pendingLocks.delete(secondaryLockKey);
      this.pendingLocks.delete(opLockKey);
    }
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
    skipSynthesis = false,
    patrolRound = 0,
    pendingUserMessages = [],
  }) {
    if (cwd) record.cwd = cwd;
    if (sessionId) record.sessionId = sessionId;
    record.phase = skipBlindRound ? 'free_debate' : 'blind_round';
    record.maxTurns = record.turnCount + Math.max(1, Number(extraTurns) || 4);
    record.consecutiveMentionHops = 0;
    record.updatedAt = new Date().toISOString();
    await this.persistRecordAcrossParticipatingWorkspaces(record, cwd);
    for (const sid of this.collectParticipatingSessionIds(record)) {
      setBoundedMap(this.latestDebateBySession, sid, record.id);
    }

    const runState = this.#createRunController(record.id, record, roster, settings, {
      skipBlindRound,
      skipSynthesis,
      patrolRound,
      refreshWorkspace: true,
      pendingUserMessages,
    });
    this.activeRuns.set(record.id, runState);
    runState.promise = this.#driveDebateLifecycle(runState).finally(() => {
      if (this.activeRuns.get(record.id) === runState) {
        this.activeRuns.delete(record.id);
      }
    });
    runState.promise.catch(() => {});

    this.emitForRecord(record, 'debate/state', { debateId: record.id, phase: record.phase, record });
    return { debateId: record.id, record, completion: runState.promise };
  }

  #createRunController(debateId, record, roster, settings, {
    skipBlindRound = false,
    skipSynthesis = false,
    patrolRound = 0,
    refreshWorkspace = false,
    pendingUserMessages = [],
  } = {}) {
    return {
      debateId,
      record,
      roster,
      settings,
      skipBlindRound,
      skipSynthesis,
      patrolRound,
      refreshWorkspace,
      sessionContexts: new Map(),
      verifiedByRole: new Map(),
      hasMultipleWorkspaces: false,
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
    this.emitForRecord(run.record, 'debate/activity', {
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
    const role = run.roster?.participants?.find(p => p.id === roleId);
    if (role?.linkedSessionId) {
      const linkedRoute = run.sessionContexts?.get(role.linkedSessionId)?.modelRoute;
      if (linkedRoute?.provider && linkedRoute?.model) {
        return {
          provider: linkedRoute.provider,
          model: linkedRoute.model,
          source: 'linked-session-follow',
        };
      }
    }
    return resolveRoleModelRoute(this.ctx, run.record.sessionId, roleId, run.settings);
  }

  async #hydrateLinkedSessionContexts(run) {
    const { record, roster } = run;
    const sessionRoles = (roster.participants || []).filter(p => Boolean(p.linkedSessionId));
    if (sessionRoles.length === 0) return;

    const uniqueSids = [...new Set(sessionRoles.map(p => p.linkedSessionId))];
    const digests = await Promise.all(uniqueSids.map(sid => (
      extractMainSessionContextDigest(this.ctx, sid, {
        includeWorkspaceBrief: Boolean(record.enableEvidence),
        signal: run.abortController.signal,
      }).catch(() => null)
    )));

    const wsKeys = new Set();
    for (const d of digests) {
      if (!d?.sessionId) continue;
      run.sessionContexts.set(d.sessionId, d);
      if (d.workspaceKey) wsKeys.add(d.workspaceKey);
    }

    let enriched = false;
    for (const role of sessionRoles) {
      const d = run.sessionContexts.get(role.linkedSessionId);
      if (!d) continue;
      if (!role.workspaceKey && d.workspaceKey) role.workspaceKey = d.workspaceKey;
      if (!role.workspaceLabel && d.workspaceLabel) role.workspaceLabel = d.workspaceLabel;
      if (!role.sessionTitle && d.title) role.sessionTitle = d.title;

      const recPart = (record.participants || []).find(p => p.id === role.id);
      if (recPart) {
        if (!recPart.workspaceKey && d.workspaceKey) { recPart.workspaceKey = d.workspaceKey; enriched = true; }
        if (!recPart.workspaceLabel && d.workspaceLabel) { recPart.workspaceLabel = d.workspaceLabel; enriched = true; }
        if (!recPart.sessionTitle && d.title) { recPart.sessionTitle = d.title; enriched = true; }
      }
    }
    run.hasMultipleWorkspaces = wsKeys.size > 1;
    if (enriched) {
      await this.persistRecordAcrossParticipatingWorkspaces(record, record.cwd, run).catch(() => {});
    }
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
        if (this.disposed) return;
        run.record.updatedAt = new Date().toISOString();
        if (!this.disposed) {
          await this.persistRecordAcrossParticipatingWorkspaces(run.record, run.record.cwd, run);
        }
        if (this.disposed) return;
        this.emitForRecord(run.record, 'debate/state', {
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
      if (run.refreshWorkspace && record.enableEvidence) {
        record.workspaceBrief = await buildWorkspaceBrief(
          record.cwd,
          this.#readSessionEvents(record.sessionId),
        );
      }
      if (!record.patrol) {
        await this.#hydrateLinkedSessionContexts(run);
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
        if (!run.skipSynthesis || run.forceConverge || !record.synthesis) {
          record.phase = 'synthesizing';
          await this.#enqueuePersist(run);
          await this.#runSynthesis(run);
        }
        record.phase = 'completed';
        await this.#enqueuePersist(run);
      }
      return record;
    } catch (error) {
      record.phase = run.abortController.signal.aborted ? 'aborted' : 'error';
      record.lastError = error instanceof Error ? error.message : String(error);
      if (record.patrol && !run.abortController.signal.aborted) {
        // Roll back pre-incremented runCount so a transient LLM error/timeout on the final run
        // does not permanently disable the patrol via runCount >= maxRuns!
        if (run.patrolRound > 0 && record.patrol.runCount >= run.patrolRound) {
          record.patrol.runCount = Math.max(0, record.patrol.runCount - 1);
        }
        this.#syncPatrolTimer(record);
      }
      await this.#enqueuePersist(run);
      this.emitForRecord(record, 'debate/error', {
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
    const linkedCtx = role.linkedSessionId ? run.sessionContexts?.get(role.linkedSessionId) : null;
    let linkedCwd = linkedCtx?.cwd || '';
    if (!linkedCwd && role.linkedSessionId) {
      try {
        linkedCwd = (await resolveSessionCwdWithColdFallback(this.ctx, role.linkedSessionId, {
          signal: run.abortController.signal,
        })) || '';
      } catch {
        linkedCwd = '';
      }
    }
    const effectiveCwd = linkedCwd || record.cwd;
    if (!effectiveCwd && !record.patrol) {
      return { traces: [], formattedBlock: '' };
    }

    const route = this.#resolveEffectiveRoute(run, role.id);
    if (!route) return { traces: [], formattedBlock: '' };

    const wsLabel = linkedCtx?.workspaceLabel || role.workspaceLabel || '';
    this.#emitActivity(run, role.id, role.name, `正在检索${wsLabel ? ` [${wsLabel}]` : ''}代码与运行状态…`);

    const plannerSystem = [
      `你是「${role.name}」的只读取证规划器。`,
      `为了防止凭空脑补，你最多可申请 ${maxQueries} 条固定安全只读白名单查询来核实${wsLabel ? `工作区 [${wsLabel}] 内的` : ''}文件、日志、Git 或进程状态。`,
      '只输出一个严格 JSON 对象，格式如下（若无需查证则 queries 为空数组）：',
      '{"queries": [{"kind": "read"|"grep"|"tail_log"|"file_stat"|"git_diff"|"git_log"|"process_list"|"gpu_status"|"list", "path": "相对路径", "startLine": 1, "endLine": 100, "pattern": "搜索词", "filter": "进程名关键词"}]}',
    ].join('\n');

    const briefForPlanner = linkedCtx?.digestText || record.workspaceBrief || '(无)';

    try {
      const planRes = await streamRoleLlm(this.ctx, {
        route,
        system: plannerSystem,
        userText: `议题：${record.topic}\n${role.task ? `负责任务：${role.task}\n` : ''}\n上下文与工作区概览：\n${briefForPlanner}\n\n当前关注点：\n${contextSummary}`,
        maxTokens: 360,
        timeoutMs: 35_000,
        signal: run.abortController.signal,
      });
      const parsed = extractFirstJsonObject(planRes.text);
      const queries = Array.isArray(parsed?.queries) ? parsed.queries : [];
      if (queries.length === 0) return { traces: [], formattedBlock: '' };
      const batch = await executeEvidenceBatch(effectiveCwd, queries, maxQueries);
      if (batch.traces.length > 0) {
        if (run.hasMultipleWorkspaces && wsLabel) {
          for (const tr of batch.traces) {
            tr.summary = `[${wsLabel}] ${tr.summary}`;
          }
        }
        const paths = batch.traces.map(t => t.path || t.kind).filter(Boolean).slice(0, 2).join(', ');
        this.#emitActivity(run, role.id, role.name, `已查阅 ${wsLabel ? `[${wsLabel}] ` : ''}${paths}`);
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
    let lastEmittedText = '';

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
          const canUseDelta = visibleText.startsWith(lastEmittedText);
          const delta = canUseDelta ? visibleText.slice(lastEmittedText.length) : '';
          if (canUseDelta && !delta) return;
          lastEmittedText = visibleText;
          this.emitForRecord(record, 'debate/stream', {
            debateId: run.debateId,
            tempMessageId: tempId,
            roleId: role.id,
            roleName: role.name,
            roleAvatar: role.avatar || role.name?.slice(0, 1) || 'A',
            roleBadge: role.badge,
            modelRoute: route,
            ...(canUseDelta ? { delta } : { text: visibleText }),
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
    tempId = nextMsgId(`turn_${role.id}`),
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

    const wsTag = run.hasMultipleWorkspaces ? (role.workspaceLabel || '') : '';
    const roleKnownPaths = run.hasMultipleWorkspaces
      ? (run.verifiedByRole.get(role.id) || [])
      : knownVerifiedPaths;
    const verified = verifyEvidenceCitations(
      transformed.text,
      evidence.traces,
      roleKnownPaths,
      { workspaceLabel: wsTag },
    );
    if (run.hasMultipleWorkspaces) {
      const prevRolePaths = new Set(roleKnownPaths);
      for (const vp of verified.newlyVerifiedPaths) prevRolePaths.add(vp);
      run.verifiedByRole.set(role.id, [...prevRolePaths]);
    }
    for (const vp of verified.newlyVerifiedPaths) {
      const regEntry = wsTag ? `${wsTag}:${vp}` : vp;
      if (!record.verifiedPathRegistry.includes(regEntry)) {
        record.verifiedPathRegistry.push(regEntry);
      }
    }

    const entry = {
      id: isBlindOpening
        ? nextMsgId(`msg_blind_${role.id}`)
        : nextMsgId(`msg_${role.id}`),
      roleId: role.id,
      roleName: role.name,
      roleAvatar: role.avatar || role.name.slice(0, 1),
      roleBadge: role.badge,
      ...(role.linkedSessionId ? { linkedSessionId: role.linkedSessionId, workspaceLabel: role.workspaceLabel || '' } : {}),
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
      record.blindEntries.push({
        id: entry.id,
        roleId: entry.roleId,
        roleName: entry.roleName,
        roleBadge: entry.roleBadge,
        summary: entry.text.slice(0, 360),
      });
      record.roleAnchors[entry.roleId] = entry.id;
    } else {
      record.turnCount += 1;
    }
    record.messages.push(entry);
    this.emitForRecord(record, 'debate/message', { debateId: run.debateId, message: entry });
    await this.#enqueuePersist(run);
    return { entry, meta: transformed.meta };
  }

  async #dispatchTaskToGroupChat(botRecord, messageText) {
    const clean = String(messageText ?? '').trim();
    if (!clean) return { dispatched: false };

    const cwd = botRecord.cwd || '';
    const sessionId = botRecord.sessionId || '';
    const prevLatest = sessionId ? this.latestDebateBySession.get(sessionId) : undefined;

    let targetRec = null;
    const explicitId = String(botRecord.patrol?.targetDebateId || '').trim();
    if (explicitId && explicitId !== botRecord.id) {
      const candidate = this.activeRuns.get(explicitId)?.record
        || (cwd ? await readDebateRecord(cwd, explicitId) : null);
      if (candidate && !candidate.patrol) {
        targetRec = candidate;
      }
    }

    if (!targetRec && cwd) {
      const all = await listDebateRecords(cwd, 15);
      targetRec = all.find(d => d.id !== botRecord.id && !d.patrol) || null;
    }

    const formattedTask = `【自动推进 Bot 派发下一步任务】\n${clean}`;
    if (targetRec) {
      const sent = await this.sendUserMessage({
        cwd,
        sessionId,
        debateId: targetRec.id,
        text: formattedTask,
        extraTurns: 3,
        senderName: '自动推进 Bot',
        senderAvatar: 'Bot',
        senderBadge: 'BOT',
      });
      if (sessionId && prevLatest === botRecord.id) {
        setBoundedMap(this.latestDebateBySession, sessionId, botRecord.id);
      }
      return {
        dispatched: true,
        created: false,
        debateId: targetRec.id,
        topic: targetRec.topic,
        completion: sent.completion,
      };
    }

    const started = await this.startDebate({
      sessionId,
      cwd,
      mode: 'template',
      topic: clean,
      maxTurns: 4,
    });
    if (botRecord.patrol) {
      botRecord.patrol.targetDebateId = started.debateId;
    }
    if (sessionId && prevLatest === botRecord.id) {
      setBoundedMap(this.latestDebateBySession, sessionId, botRecord.id);
    }
    return {
      dispatched: true,
      created: true,
      debateId: started.debateId,
      topic: started.record.topic,
      completion: started.completion,
    };
  }

  buildRoleTurnPrompt(record, role, focusQuestion = '') {
    const blindMsgById = new Map();
    const blindMsgByRole = new Map();
    for (const m of (record.messages || [])) {
      if (m?.isBlindOpening) {
        if (m.id) blindMsgById.set(m.id, m);
        if (m.roleId) blindMsgByRole.set(m.roleId, m);
      }
    }
    const anchorRef = record.roleAnchors?.[role.id];
    const ownAnchor = (typeof anchorRef === 'string' && blindMsgById.get(anchorRef)?.text)
      || blindMsgByRole.get(role.id)?.text
      || (typeof anchorRef === 'string' ? anchorRef : '')
      || '(无首轮记录)';
    const ownLaterMsgs = record.messages
      .filter(m => !m.isBlindOpening && m.roleId === role.id)
      .map((m, idx) => `第 ${idx + 1} 次发言摘要: ${m.text.slice(0, 280)}`)
      .join('\n');

    const nonBlind = record.messages.filter(m => !m.isBlindOpening && m.roleId !== 'system');
    const recentWindow = nonBlind.slice(-8);
    const olderCount = Math.max(0, nonBlind.length - recentWindow.length);

    const blindDigest = (record.blindEntries || [])
      .filter(b => b.roleId !== role.id)
      .map((b) => {
        const fullText = (b.id && blindMsgById.get(b.id)?.text) || b.text || b.summary || '';
        return `- [${b.roleName} (@${b.roleId})] 首轮汇报：\n${fullText.slice(0, 360)}`;
      })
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

  #phaseActions = {
    nextMsgId,
    waitIfPaused: (...args) => this.#waitIfPaused(...args),
    executeRoleTurn: (...args) => this.#executeRoleTurn(...args),
    dispatchTaskToGroupChat: (...args) => this.#dispatchTaskToGroupChat(...args),
    resolveEffectiveRoute: (...args) => this.#resolveEffectiveRoute(...args),
    emitActivity: (...args) => this.#emitActivity(...args),
  };

  #runPatrolTurn(run) {
    return runPatrolTurn.call(this, run, this.#phaseActions);
  }

  #runBlindRound(run) {
    return runBlindRound.call(this, run, this.#phaseActions);
  }

  #runFreeDebateLoop(run) {
    return runFreeDebateLoop.call(this, run, this.#phaseActions);
  }

  #runSynthesis(run) {
    return runSynthesis.call(this, run, this.#phaseActions);
  }
}

export { extractFirstJsonObject, extractRoleMentions, formatLocalClockTime, parsePatrolAgentOutput } from './debate-output.js';
export { buildHandoffExecutionPrompt } from './debate-handoff.js';
