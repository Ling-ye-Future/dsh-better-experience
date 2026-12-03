import {
  detectGateToolInEvent,
} from '@local/dsh-better-shared/host';
import {
  buildWorkspaceBrief,
  executeEvidenceBatch,
  summarizeMainSessionEvents,
  verifyEvidenceCitations,
} from './evidence.js';
import {
  readServiceSafe,
  resolveRoleModelRoute,
  streamRoleLlm,
} from './model-router.js';
import {
  buildTopicFocusedSystemPrompt,
  DEFAULT_BOT_TASKS,
  DEFAULT_PATROL_TASKS,
  resolveDebateRoster,
} from './roles-presets.js';
import {
  extractMainSessionContextDigest,
  resolveSessionCwdWithColdFallback,
} from './session-bridge.js';
import {
  deleteDebateRecord,
  deleteDebateRecordAcrossWorkspaces,
  doesRecordInvolveSession,
  isMultiSessionConvergedRecord,
  listDebateRecords,
  listSessionDebateRecords,
  readConvergedDebateMirror,
  readDebateRecord,
  readGlobalSettings,
  saveDebateRecord,
  saveDebateRecordAcrossWorkspaces,
} from './storage.js';

export const MAX_MENTION_HOPS = 2;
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

export function formatLocalClockTime(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function stripPatrolControlBlock(rawText = '') {
  const text = String(rawText ?? '');
  return text
    .replace(/\n*```(?:json)?\s*\{[\s\S]*$/i, '')
    .replace(/\n*```(?:j(?:s(?:o(?:n)?)?)?)?\s*$/i, '')
    .replace(/\n*\{\s*"(?:verdict|patrolVerdict|notifyMain|target|message)"[\s\S]*$/i, '')
    .trim();
}

export function parsePatrolAgentOutput(rawText = '') {
  if (!String(rawText ?? '').trim()) {
    return {
      cleanText: '本轮模型输出为空（瞬时异常），将在下一周期自动重试。',
      verdict: 'ERROR',
      isEmptyOutput: true,
      target: 'none',
      taskMessage: '',
      notifyMain: false,
      messageToMain: '',
      notifyGroup: false,
      messageToGroup: '',
    };
  }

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

  const rawTarget = typeof parsed?.target === 'string' ? parsed.target.trim().toLowerCase() : '';
  const genericMsg = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
  const explicitMainMsg = typeof parsed?.messageToMain === 'string' ? parsed.messageToMain.trim() : '';
  const explicitGroupMsg = typeof parsed?.messageToGroup === 'string' ? parsed.messageToGroup.trim() : '';

  let target = 'none';
  let taskMessage = '';
  if (rawTarget === 'group' || parsed?.notifyGroup === true || (!rawTarget && explicitGroupMsg)) {
    taskMessage = explicitGroupMsg || genericMsg;
    if (taskMessage) target = 'group';
  } else if (
    rawTarget === 'main'
    || parsed?.notifyMain === true
    || (parsed?.notifyMain === undefined && !rawTarget && (explicitMainMsg || genericMsg))
  ) {
    taskMessage = explicitMainMsg || genericMsg;
    if (taskMessage && rawTarget !== 'none' && parsed?.notifyMain !== false) {
      target = 'main';
    }
  }

  const notifyMain = target === 'main' && Boolean(taskMessage);
  const notifyGroup = target === 'group' && Boolean(taskMessage);
  const messageToMain = notifyMain ? taskMessage : '';
  const messageToGroup = notifyGroup ? taskMessage : '';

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
      : (taskMessage ? `下一步安排：${taskMessage}` : '已完成本轮检查，当前正常推进中。');
  }

  return {
    cleanText,
    verdict,
    isEmptyOutput: false,
    target,
    taskMessage,
    notifyMain,
    messageToMain,
    notifyGroup,
    messageToGroup,
  };
}

function normalizePatrolConfig(raw, prev = null) {
  if (!raw && !prev) return null;
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : {};
  const intervalMs = Number(src.intervalMs ?? base.intervalMs) || 0;
  const rawTrigger = src.trigger ?? base.trigger ?? 'timer';
  const trigger = rawTrigger === 'turn_end' ? 'turn_end' : 'timer';
  const rawChannel = src.targetChannel ?? base.targetChannel ?? 'main';
  const targetChannel = ['main', 'group', 'auto'].includes(rawChannel) ? rawChannel : 'main';
  const targetDebateId = typeof (src.targetDebateId ?? base.targetDebateId) === 'string'
    ? String(src.targetDebateId ?? base.targetDebateId).trim()
    : '';

  const parsedInterval = Math.floor(Number(src.intervalMinutes ?? base.intervalMinutes));
  const parsedMaxRuns = Math.floor(Number(src.maxRuns ?? base.maxRuns));

  return {
    enabled: Boolean(src.enabled ?? base.enabled ?? true),
    trigger,
    targetChannel,
    targetDebateId,
    intervalMinutes: parsedInterval >= 1 ? parsedInterval : 60,
    ...(intervalMs >= 50 ? { intervalMs } : {}),
    maxRuns: parsedMaxRuns >= 1 ? parsedMaxRuns : (trigger === 'turn_end' ? 10 : 15),
    runCount: Math.max(0, Number(src.runCount ?? base.runCount ?? 0)),
    lastVerdict: src.lastVerdict ?? base.lastVerdict ?? null,
    nextRunAt: trigger === 'turn_end'
      ? null
      : (src.nextRunAt !== undefined ? src.nextRunAt : (base.nextRunAt ?? null)),
  };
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
      this.patrolRecords.set(record.id, record);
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
    this.patrolRecords.set(record.id, record);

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
        this.patrolRecords.set(debateId, record);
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
    const effectiveCwd = linkedCtx?.cwd
      || (role.linkedSessionId ? await resolveSessionCwd(this.ctx, role.linkedSessionId).catch(() => '') : '')
      || record.cwd;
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

  async #runPatrolTurn(run) {
    await this.#waitIfPaused(run);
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

    const { meta } = await this.#executeRoleTurn(run, role, {
      evidenceContext: userFollowUp
        ? `回应用户追问并核实：${userFollowUp}`
        : `${isBotMode ? '自动推进下一步核查' : '定时巡检核查'}：${goal}`,
      maxQueries: 2,
      system,
      userText: userPrompt,
      tempId: nextMsgId(`patrol_${run.patrolRound || record.turnCount + 1}_${role.id}`),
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
        id: nextMsgId(`msg_patrol_warn_${failedRound}`),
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
      groupDispatch = await this.#dispatchTaskToGroupChat(record, rawTaskText).catch(() => null);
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
          id: nextMsgId(`msg_patrol_sum_${roundNo}`),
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
  async #runBlindRound(run) {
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
    const sessionSeats = (roster.participants || []).filter(p => Boolean(p.linkedSessionId));

    this.#emitActivity(run, 'moderator', roster.moderator.name, '正在生成群小结…');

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
      this.#emitActivity(run, 'moderator', roster.moderator.name, '');
    }
  }
}

export function buildHandoffExecutionPrompt(debateRecord, { targetSessionId = '' } = {}) {
  const syn = debateRecord?.synthesis;
  const fallbackBody = (debateRecord?.messages || [])
    .filter(m => m.roleId !== 'system' && m.roleId !== 'user')
    .slice(-3)
    .map(m => `- **${m.roleName}**：${m.text}`)
    .join('\n');
  const body = syn?.recommendedDirection || fallbackBody || debateRecord?.topic || '请结合上下文推进执行。';
  const matchedAction = targetSessionId && Array.isArray(syn?.sessionActions)
    ? syn.sessionActions.find(a => a?.sessionId === targetSessionId)
    : null;
  const dissentLines = (syn?.preservedDissent || [])
    .map(d => `- ${d}`)
    .join('\n');

  return [
    `<debate_execution_handoff debate_id="${debateRecord?.id || 'manual'}">`,
    `## 群聊讨论结论：${debateRecord?.topic || '执行任务'}`,
    matchedAction?.summary
      ? `\n### 本主会话专属执行事项（${matchedAction.sessionTitle || '当前会话'}）\n${matchedAction.summary}`
      : '',
    `\n### ${matchedAction?.summary ? '跨会话协同共识与背景' : '核心结论与下一步'}`,
    body,
    dissentLines ? `\n### 待留意的分歧与边界风险\n${dissentLines}` : '',
    '</debate_execution_handoff>',
  ].filter(Boolean).join('\n');
}
