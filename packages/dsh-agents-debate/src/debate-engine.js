import {
  buildWorkspaceBrief,
  executeEvidenceBatch,
  verifyEvidenceCitations,
} from './evidence.js';
import {
  listAvailableCatalog,
  resolveRoleModelRoute,
  streamRoleLlm,
} from './model-router.js';
import {
  buildTopicFocusedSystemPrompt,
  resolveDebateRoster,
} from './roles-presets.js';
import {
  listDebateRecords,
  normalizeSupervisionContract,
  readDebateRecord,
  readGlobalSettings,
  saveDebateRecord,
} from './storage.js';

export const MAX_MENTION_HOPS = 2;
const STREAM_EMIT_INTERVAL_MS = 180;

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
    const aliases = [role.id, role.badge, role.name].filter(Boolean);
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

export class DebateEngine {
  constructor({ ctx, globalDir, onEvent } = {}) {
    this.ctx = ctx;
    this.globalDir = globalDir;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    /** debateId -> runtime controller */
    this.activeRuns = new Map();
    /** sessionId -> latest active debateId */
    this.latestDebateBySession = new Map();
  }

  emit(sessionId, type, data) {
    try {
      this.onEvent(sessionId, { type, timestamp: Date.now(), ...data });
    } catch {
      // Listener errors must never crash engine loop.
    }
  }

  async getSessionDebateSnapshot(cwd, sessionId, debateId = '') {
    let targetId = debateId || this.latestDebateBySession.get(sessionId) || '';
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
    topic,
    templateId = 'paper-optimization',
    participantIds,
    maxTurns,
    enableEvidence = true,
  }) {
    const cleanTopic = String(topic ?? '').trim();
    if (!cleanTopic) throw new Error('探讨议题不能为空（Topic is required）。');

    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = resolveDebateRoster({ templateId, participantIds, settings });
    const workspaceBrief = cwd && enableEvidence ? await buildWorkspaceBrief(cwd) : '';
    const now = new Date().toISOString();
    const debateId = `debate_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const record = {
      id: debateId,
      sessionId,
      cwd,
      topic: cleanTopic,
      templateId: roster.template.id,
      phase: 'blind_round',
      maxTurns: Math.max(2, Math.min(24, Number(maxTurns) || roster.template.defaultMaxTurns || 8)),
      turnCount: 0,
      consecutiveMentionHops: 0,
      reopenCount: 0,
      enableEvidence: Boolean(enableEvidence && cwd),
      workspaceBrief,
      moderator: {
        id: roster.moderator.id,
        name: roster.moderator.name,
        badge: roster.moderator.badge,
        color: roster.moderator.color,
      },
      participants: roster.participants.map(r => ({
        id: r.id,
        name: r.name,
        badge: r.badge,
        color: r.color,
        isSkeptic: r.isSkeptic,
      })),
      blindEntries: [],
      roleAnchors: {},
      verifiedPathRegistry: [],
      messages: [],
      synthesis: null,
      createdAt: now,
      updatedAt: now,
    };

    if (cwd) await saveDebateRecord(cwd, record);
    this.latestDebateBySession.set(sessionId, debateId);

    const runState = this.#createRunController(debateId, record, roster, settings);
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
    if (!clean) throw new Error('插话内容不能为空。');
    const run = this.activeRuns.get(debateId);
    if (!run) throw new Error('当前讨论未在运行中，可使用“回流二轮会诊”或重新发起讨论。');

    const validMentions = Array.isArray(mentions) && mentions.length > 0
      ? mentions
      : extractRoleMentions(clean, run.roster.participants, 'user');

    const msg = {
      id: `msg_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      roleId: 'user',
      roleName: '人类研究者',
      roleBadge: 'USER',
      text: clean,
      mentions: validMentions,
      createdAt: new Date().toISOString(),
    };
    run.interjectionQueue.push(msg);
    if (run.paused) this.resume(debateId);
    return msg;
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
      throw new Error('未找到可回流的群组探讨记录，请先发起一次 /debate。');
    }
    if (this.activeRuns.has(record.id)) {
      throw new Error('该群组探讨正在运行中，请直接发送插话或等待收敛后再回流。');
    }

    const settings = await readGlobalSettings({ globalDir: this.globalDir });
    const roster = resolveDebateRoster({
      templateId: record.templateId,
      participantIds: record.participants.map(p => p.id),
      settings,
    });

    const ledgerSummary = Array.isArray(ledgerEntries) && ledgerEntries.length > 0
      ? ledgerEntries.slice(-5).map(e => `- [${e.verdict}] ${e.hypothesisOrChange} => 指标: ${e.metrics}`).join('\n')
      : '(暂无实验台账记录)';

    const feedbackLines = [
      '### 📊 实验实证回流与未达预期会诊请求',
      userNote ? `**研究者说明**：${userNote.trim()}` : '',
      auditSummary ? `**最近督导审计摘要**：\n${auditSummary.trim()}` : '',
      `**近期实验台账**：\n${ledgerSummary}`,
      gitDiffStat ? `**代码变更摘要 (Git Diff)**：\n\`\`\`text\n${gitDiffStat.slice(0, 3500)}\n\`\`\`` : '',
      logExcerpt ? `**实验日志关键片段**：\n\`\`\`text\n${logExcerpt.slice(0, 3500)}\n\`\`\`` : '',
      '',
      '请全体席位（尤其是原提案者与顶会红队审稿人）对照各自首轮预测与上述真实实验现象，严禁甩锅或空谈，进行实证归因复盘并给出修正后的下一轮实验方案与更新契约！',
    ].filter(Boolean).join('\n\n');

    record.messages.push({
      id: `msg_emp_${Date.now()}`,
      roleId: 'empirical-feedback',
      roleName: '实证回流反馈',
      roleBadge: 'EMPIRICAL',
      text: feedbackLines,
      mentions: [],
      createdAt: new Date().toISOString(),
    });

    record.reopenCount = (record.reopenCount || 0) + 1;
    record.phase = 'free_debate';
    record.maxTurns = record.turnCount + Math.max(2, Math.min(10, Number(extraTurns) || 4));
    record.consecutiveMentionHops = 0;
    record.updatedAt = new Date().toISOString();
    if (cwd) await saveDebateRecord(cwd, record);

    const runState = this.#createRunController(record.id, record, roster, settings, { skipBlindRound: true });
    this.activeRuns.set(record.id, runState);
    runState.promise = this.#driveDebateLifecycle(runState).finally(() => {
      if (this.activeRuns.get(record.id) === runState) {
        this.activeRuns.delete(record.id);
      }
    });

    this.emit(sessionId, 'debate/state', { debateId: record.id, phase: record.phase, record });
    return { debateId: record.id, record, completion: runState.promise };
  }

  #createRunController(debateId, record, roster, settings, { skipBlindRound = false } = {}) {
    return {
      debateId,
      record,
      roster,
      settings,
      skipBlindRound,
      paused: false,
      resumeResolver: null,
      forceConverge: false,
      interjectionQueue: [],
      abortController: new AbortController(),
      promise: null,
    };
  }

  async #waitIfPaused(run) {
    while (run.paused && !run.abortController.signal.aborted && !run.forceConverge) {
      await new Promise((resolve) => {
        run.resumeResolver = resolve;
      });
    }
  }

  async #persistAndBroadcast(run) {
    run.record.updatedAt = new Date().toISOString();
    if (run.record.cwd) {
      await saveDebateRecord(run.record.cwd, run.record);
    }
    this.emit(run.record.sessionId, 'debate/state', {
      debateId: run.debateId,
      phase: run.record.phase,
      record: run.record,
    });
  }

  async #driveDebateLifecycle(run) {
    const { record } = run;
    try {
      // Refresh latest settings right before execution so new model bindings take immediate effect.
      run.settings = await readGlobalSettings({ globalDir: this.globalDir });

      if (!run.skipBlindRound) {
        record.phase = 'blind_round';
        await this.#persistAndBroadcast(run);
        await this.#runBlindRound(run);
      }

      if (!run.forceConverge && !run.abortController.signal.aborted) {
        record.phase = 'free_debate';
        await this.#persistAndBroadcast(run);
        await this.#runFreeDebateLoop(run);
      }

      if (!run.abortController.signal.aborted) {
        record.phase = 'synthesizing';
        await this.#persistAndBroadcast(run);
        await this.#runSynthesis(run);
        record.phase = 'completed';
        await this.#persistAndBroadcast(run);
      }
      return record;
    } catch (error) {
      record.phase = run.abortController.signal.aborted ? 'aborted' : 'error';
      record.lastError = error instanceof Error ? error.message : String(error);
      await this.#persistAndBroadcast(run);
      this.emit(record.sessionId, 'debate/error', {
        debateId: run.debateId,
        error: record.lastError,
      });
      throw error;
    }
  }

  async #planAndGatherRoleEvidence(run, role, contextSummary, maxQueries = 2) {
    const { record } = run;
    if (!record.enableEvidence || !record.cwd || maxQueries <= 0) {
      return { traces: [], formattedBlock: '' };
    }

    const route = resolveRoleModelRoute(this.ctx, record.sessionId, role.id, run.settings);
    if (!route) return { traces: [], formattedBlock: '' };

    const plannerSystem = [
      `你是「${role.name}」的只读取证规划器。`,
      `为了防止在探讨中凭空脑补，你最多可申请 ${maxQueries} 条工作区只读查询来核实代码、论文稿或实验日志。`,
      '只输出一个严格 JSON 对象，格式如下（若无需查证则 queries 为空数组）：',
      '{"queries": [{"kind": "read"|"grep"|"tail_log"|"git_diff"|"list", "path": "相对路径", "startLine": 1, "endLine": 100, "pattern": "搜索词"}]}',
    ].join('\n');

    try {
      const planRes = await streamRoleLlm(this.ctx, {
        route,
        system: plannerSystem,
        userText: `议题：${record.topic}\n\n工作区概览：\n${record.workspaceBrief || '(无)'}\n\n当前关注点：\n${contextSummary}`,
        maxTokens: 360,
        timeoutMs: 35_000,
        signal: run.abortController.signal,
      });
      const parsed = extractFirstJsonObject(planRes.text);
      const queries = Array.isArray(parsed?.queries) ? parsed.queries : [];
      if (queries.length === 0) return { traces: [], formattedBlock: '' };
      return executeEvidenceBatch(record.cwd, queries, maxQueries);
    } catch {
      return { traces: [], formattedBlock: '' };
    }
  }

  async #streamRoleSpeech(run, role, { system, userText, tempId, maxTokens = 1600 }) {
    const { record } = run;
    const route = resolveRoleModelRoute(this.ctx, record.sessionId, role.id, run.settings);
    let lastEmit = 0;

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
          this.emit(record.sessionId, 'debate/stream', {
            debateId: run.debateId,
            tempMessageId: tempId,
            roleId: role.id,
            roleName: role.name,
            roleBadge: role.badge,
            modelRoute: route,
            text: fullText,
          });
        }
      },
    });

    return result;
  }

  /**
   * Stage 1: Physical Blind Round.
   * All deliberative roles analyze the topic in parallel with ZERO peer visibility,
   * eliminating first-speaker anchoring and sycophancy.
   */
  async #runBlindRound(run) {
    const { record, roster } = run;
    const participants = roster.participants;

    const blindResults = await Promise.all(participants.map(async (role) => {
      const evidence = await this.#planAndGatherRoleEvidence(
        run,
        role,
        '首轮独立盲审立论：核查与议题最相关的核心模块实现、公式或基准配置。',
        3,
      );

      const system = buildTopicFocusedSystemPrompt(role, {
        topic: record.topic,
        workspaceBrief: record.workspaceBrief,
        antiSycophancyExtra: '【物理盲审隔离锁】当前为第 1 轮全员独立盲审，所有其他专家发言均已物理屏蔽。请完全基于自身专业视角与只读取证结果独立立论，控制在 450 字以内。',
      });

      const userPrompt = [
        `请针对以下科研议题发表你的【首轮独立盲审立论】：\n${record.topic}`,
        evidence.formattedBlock ? `\n## 你刚刚执行的只读工作区取证结果\n${evidence.formattedBlock}` : '',
        '\n请按以下紧凑结构输出：\n1. **核心诊断/方向主张**（区分 `[Verified: path#Lx-Ly]` 与 `[Hypothesis]`）\n2. **理论或实现机理依据**\n3. **关键风险或反例边界**\n4. **最小可证伪验证指标（MVP）**',
      ].filter(Boolean).join('\n');

      const tempId = `blind_${role.id}_${Date.now()}`;
      const speech = await this.#streamRoleSpeech(run, role, {
        system,
        userText: userPrompt,
        tempId,
        maxTokens: 1300,
      });

      const verified = verifyEvidenceCitations(speech.text, evidence.traces, []);
      return {
        id: `msg_blind_${role.id}_${Date.now()}`,
        roleId: role.id,
        roleName: role.name,
        roleBadge: role.badge,
        roleColor: role.color,
        isBlindOpening: true,
        modelRoute: speech.route,
        evidence: evidence.traces.map(t => ({ kind: t.kind, path: t.path || '', summary: t.summary })),
        verifiedCitations: verified.verifiedCitations,
        unverifiedClaims: verified.unverifiedClaims,
        newlyVerifiedPaths: verified.newlyVerifiedPaths,
        text: verified.sanitizedText,
        mentions: [],
        createdAt: new Date().toISOString(),
      };
    }));

    // Commit all blind openings together ONLY AFTER every participant has finished!
    for (const entry of blindResults) {
      record.blindEntries.push(entry);
      record.messages.push(entry);
      record.roleAnchors[entry.roleId] = entry.text;
      for (const vp of entry.newlyVerifiedPaths) {
        if (!record.verifiedPathRegistry.includes(vp)) {
          record.verifiedPathRegistry.push(vp);
        }
      }
      this.emit(record.sessionId, 'debate/message', { debateId: run.debateId, message: entry });
    }
  }

  #drainInterjections(run) {
    let drained = false;
    while (run.interjectionQueue.length > 0) {
      const msg = run.interjectionQueue.shift();
      run.record.messages.push(msg);
      this.emit(run.record.sessionId, 'debate/message', { debateId: run.debateId, message: msg });
      drained = true;
    }
    return drained;
  }

  async #selectNextSpeaker(run) {
    const { record, roster } = run;
    const participants = roster.participants;
    const byId = new Map(participants.map(p => [p.id, p]));

    const nonBlindMessages = record.messages.filter(m => !m.isBlindOpening);
    const lastMsg = nonBlindMessages[nonBlindMessages.length - 1];

    // 1. Human interjection with explicit @mention takes immediate priority.
    if (lastMsg && lastMsg.roleId === 'user' && Array.isArray(lastMsg.mentions) && lastMsg.mentions.length > 0) {
      const target = byId.get(lastMsg.mentions[0]);
      if (target) {
        record.consecutiveMentionHops = 0;
        return {
          action: 'speak',
          role: target,
          routingReason: 'human-mention',
          focusQuestion: `人类研究者刚刚直接点名追问了你：「${lastMsg.text}」，请正面给出扎实回应。`,
        };
      }
    }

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
          focusQuestion: `${lastMsg.roleName} (@${lastMsg.roleId}) 刚刚向你发起了定向质询（当前连续追问第 ${record.consecutiveMentionHops}/${MAX_MENTION_HOPS} 跳），请逐条正面回应其质疑，禁止顾左右而言他。`,
        };
      }
    }

    // 3. Otherwise reset hop counter and invoke Moderator (max-disagreement routing).
    record.consecutiveMentionHops = 0;
    return this.#moderatorDecide(run);
  }

  async #moderatorDecide(run) {
    const { record, roster } = run;
    const participants = roster.participants;
    const byId = new Map(participants.map(p => [p.id, p]));

    const speakCounts = new Map(participants.map(p => [p.id, 0]));
    for (const m of record.messages) {
      if (!m.isBlindOpening && speakCounts.has(m.roleId)) {
        speakCounts.set(m.roleId, (speakCounts.get(m.roleId) || 0) + 1);
      }
    }

    const canConvergeNow = record.turnCount >= Math.min(participants.length, 3);
    const route = resolveRoleModelRoute(this.ctx, record.sessionId, roster.moderator.id, run.settings);

    const recentSlice = record.messages.slice(-10).map((m) => {
      const tag = m.isBlindOpening ? '[盲审立论]' : `[发言]`;
      return `${tag} ${m.roleName} (@${m.roleId}):\n${m.text.slice(0, 650)}`;
    }).join('\n\n---\n\n');

    const countSummary = participants
      .map(p => `- @${p.id} (${p.name}${p.isSkeptic ? ' · 红队审稿人' : ''}): 自由交锋已发言 ${speakCounts.get(p.id)} 次`)
      .join('\n');

    const modSystem = [
      roster.moderator.systemPrompt,
      '你是群组交锋调度器，请基于【最大未决方法论分歧】决定下一步行动。',
      '只输出一个严格 JSON 对象，二选一：',
      '1) 点名发言：{"action": "speak", "speakTo": "<席位ID>", "focusQuestion": "<要求该席位直面的核心冲突或人类追问>", "moderatorNote": "<可选的一句话串场提示>"}',
      canConvergeNow
        ? '2) 进入终局收敛：{"action": "converge", "reason": "<核心争点已充分交锋且具备明确实验验证矩阵>"}'
        : '（注意：当前自由交锋轮次尚浅，本步禁止选 converge，必须选 speak 让正反观点正面碰撞！）',
    ].join('\n');

    try {
      const res = await streamRoleLlm(this.ctx, {
        route,
        system: modSystem,
        userText: `议题：${record.topic}\n\n各席位发言统计：\n${countSummary}\n\n最近讨论记录：\n${recentSlice}`,
        maxTokens: 380,
        timeoutMs: 40_000,
        signal: run.abortController.signal,
      });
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
            focusQuestion: String(parsed.focusQuestion || '请针对当前最核心的方法论分歧给出可验证论据。'),
            moderatorNote: typeof parsed.moderatorNote === 'string' ? parsed.moderatorNote.trim() : '',
          };
        }
      }
    } catch {
      // Fall through to deterministic least-spoken fallback.
    }

    // Deterministic fallback: pick least-spoken role (prioritizing skeptic on ties).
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
      focusQuestion: '请针对前序发言中的薄弱假设或未核实论断发表独立批评或补充实证方案。',
      moderatorNote: '',
    };
  }

  /**
   * Assemble layered context window so roles NEVER suffer from cross-round amnesia
   * (`dsh-debate-plugin` bug) while keeping token growth strictly bounded.
   */
  buildRoleTurnPrompt(record, role, focusQuestion = '') {
    const ownAnchor = record.roleAnchors[role.id] || '(无首轮盲审底牌)';
    const ownLaterMsgs = record.messages
      .filter(m => !m.isBlindOpening && m.roleId === role.id)
      .map((m, idx) => `第 ${idx + 1} 次交锋摘要: ${m.text.slice(0, 280)}`)
      .join('\n');

    const nonBlind = record.messages.filter(m => !m.isBlindOpening);
    const recentWindow = nonBlind.slice(-8);
    const olderCount = Math.max(0, nonBlind.length - recentWindow.length);

    const blindDigest = record.blindEntries
      .filter(b => b.roleId !== role.id)
      .map(b => `- [${b.roleName} (@${b.roleId})] 首轮核心主张：\n${b.text.slice(0, 360)}`)
      .join('\n\n');

    const recentTranscript = recentWindow
      .map(m => `[${m.roleName} (@${m.roleId})]:\n${m.text}`)
      .join('\n\n---\n\n');

    const sections = [
      `## 1. 你的首轮独立盲审底牌（跨轮记忆锚点）\n${ownAnchor}`,
      ownLaterMsgs ? `## 2. 你此前在群聊中的历次表态\n${ownLaterMsgs}` : '',
      blindDigest ? `## 3. 同行席位首轮盲审主张概览\n${blindDigest}` : '',
      olderCount > 0 ? `> 注：较早的 ${olderCount} 条交锋已折叠，以下为最近 ${recentWindow.length} 条完整群聊记录。` : '',
      recentTranscript ? `## 4. 最近群聊交锋全文\n${recentTranscript}` : '',
      `## 5. 本步聚焦任务（最高优先级）\n${focusQuestion}`,
      '输出要求：控制在 400 字以内；直接切入争点，严禁客套寒暄与“我非常赞同前几位专家”式顺从开场！如需向某位席位发起追问，请在末尾显式写 `@席位ID`（如 `@skeptic`、`@innovator`）。',
    ];

    return sections.filter(Boolean).join('\n\n');
  }

  async #runFreeDebateLoop(run) {
    const { record, roster } = run;

    while (record.turnCount < record.maxTurns && !run.forceConverge && !run.abortController.signal.aborted) {
      await this.#waitIfPaused(run);
      if (run.forceConverge || run.abortController.signal.aborted) break;

      this.#drainInterjections(run);

      const decision = await this.#selectNextSpeaker(run);
      if (decision.action === 'converge') {
        break;
      }

      const speaker = decision.role;
      const evidence = await this.#planAndGatherRoleEvidence(
        run,
        speaker,
        decision.focusQuestion,
        2,
      );

      const system = buildTopicFocusedSystemPrompt(speaker, {
        topic: record.topic,
        workspaceBrief: record.workspaceBrief,
      });

      const basePrompt = this.buildRoleTurnPrompt(record, speaker, decision.focusQuestion);
      const fullUserPrompt = evidence.formattedBlock
        ? `${basePrompt}\n\n## 本步补充只读取证结果\n${evidence.formattedBlock}`
        : basePrompt;

      const tempId = `turn_${record.turnCount + 1}_${speaker.id}`;
      const speech = await this.#streamRoleSpeech(run, speaker, {
        system,
        userText: fullUserPrompt,
        tempId,
        maxTokens: 1300,
      });

      const verified = verifyEvidenceCitations(
        speech.text,
        evidence.traces,
        record.verifiedPathRegistry,
      );
      for (const vp of verified.newlyVerifiedPaths) {
        if (!record.verifiedPathRegistry.includes(vp)) {
          record.verifiedPathRegistry.push(vp);
        }
      }

      const mentions = extractRoleMentions(verified.sanitizedText, roster.participants, speaker.id);
      const msg = {
        id: `msg_${Date.now()}_${speaker.id}`,
        roleId: speaker.id,
        roleName: speaker.name,
        roleBadge: speaker.badge,
        roleColor: speaker.color,
        isBlindOpening: false,
        routingReason: decision.routingReason,
        mentionHop: record.consecutiveMentionHops,
        moderatorNote: decision.moderatorNote || '',
        modelRoute: speech.route,
        evidence: evidence.traces.map(t => ({ kind: t.kind, path: t.path || '', summary: t.summary })),
        verifiedCitations: verified.verifiedCitations,
        unverifiedClaims: verified.unverifiedClaims,
        text: verified.sanitizedText,
        mentions,
        createdAt: new Date().toISOString(),
      };

      record.messages.push(msg);
      record.turnCount += 1;
      this.emit(record.sessionId, 'debate/message', { debateId: run.debateId, message: msg });
      await this.#persistAndBroadcast(run);
    }
  }

  async #runSynthesis(run) {
    const { record, roster } = run;
    const route = resolveRoleModelRoute(this.ctx, record.sessionId, roster.moderator.id, run.settings);

    const fullDigest = record.messages.map((m) => {
      const stageTag = m.isBlindOpening ? '[盲审]' : '[交锋]';
      return `${stageTag} ${m.roleName} (@${m.roleId}):\n${m.text}`;
    }).join('\n\n---\n\n').slice(-22_000);

    const synthSystem = [
      roster.moderator.systemPrompt,
      '现在请对整场科研群组探讨做【反和稀泥终局收敛与监督契约提取】。',
      '铁律：必须原汁原味保留顶会红队审稿人（@skeptic）及其他少数派尚未被完全证伪的方法论异议，严禁强行抹平！',
      '请输出严格 JSON 对象，结构如下：',
      JSON.stringify({
        recommendedDirection: '分步骤的可执行优化方案与最小可行验证实验 (MVP)',
        evidenceSummary: ['经核实的关键代码/论文依据 1', '依据 2'],
        preservedDissent: ['保留的少数派异议或高危假设风险 1', '异议 2'],
        falsificationCriteria: '明确的数值/现象证伪条件与止损线',
        draftContract: {
          objective: '一句话实验执行核心目标',
          immutablePaths: ['eval.py', 'metrics/'],
          allowedPaths: ['允许修改的模型/配置目录'],
          lockedInvariants: ['单变量控制要求 1', '防数据泄漏要求 2'],
          falsificationRule: '实验未达预期触发回流会诊的具体判据',
        },
      }, null, 2),
    ].join('\n');

    const res = await streamRoleLlm(this.ctx, {
      route,
      system: synthSystem,
      userText: `探讨议题：${record.topic}\n\n已核实工作区路径：${record.verifiedPathRegistry.join(', ') || '(无)'}\n\n完整探讨记录：\n${fullDigest}`,
      maxTokens: 2200,
      timeoutMs: 90_000,
      signal: run.abortController.signal,
    });

    const parsed = extractFirstJsonObject(res.text);
    const skepticMsgs = record.messages.filter(m => m.roleId === 'skeptic');
    const fallbackDissent = skepticMsgs.length > 0
      ? [`红队审稿人 (@skeptic) 提示风险：${skepticMsgs[skepticMsgs.length - 1].text.slice(0, 260)}`]
      : ['需在实际消融实验中严格验证是否存在隐性超参耦合。'];

    const preservedDissent = Array.isArray(parsed?.preservedDissent) && parsed.preservedDissent.length > 0
      ? parsed.preservedDissent.map(String)
      : fallbackDissent;

    const draftContract = normalizeSupervisionContract({
      sourceDebateId: record.id,
      objective: parsed?.draftContract?.objective || `按研讨收敛路线实施实验：${record.topic}`,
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
  }
}

export function buildHandoffExecutionPrompt(debateRecord, contract) {
  const syn = debateRecord?.synthesis;
  const dissentLines = (syn?.preservedDissent || contract.preservedRisks || [])
    .map(d => `- ⚠️ ${d}`)
    .join('\n');
  const invariantLines = (contract.lockedInvariants || [])
    .map(i => `- 🔒 ${i}`)
    .join('\n');

  return [
    `<debate_execution_handoff debate_id="${debateRecord?.id || 'manual'}" contract_id="${contract.id}">`,
    `## 多 Agent 科研研讨收敛执行任务：${debateRecord?.topic || contract.objective}`,
    '',
    '### 1. 收敛实施方案与 MVP 实验步骤',
    syn?.recommendedDirection || contract.objective,
    '',
    '### 2. 实验独立督导硬红线（后台 Supervisor Agent 已挂载实时巡检）',
    `- **不可触碰的评测/划分路径**：${contract.immutablePaths.map(p => `\`${p}\``).join(', ') || '(无)'}`,
    contract.allowedPaths.length > 0
      ? `- **允许修改范围**：${contract.allowedPaths.map(p => `\`${p}\``).join(', ')}`
      : '',
    invariantLines,
    '',
    dissentLines ? `### 3. 研讨保留的少数派风险预警（实施时重点防范）\n${dissentLines}\n` : '',
    `### 4. 证伪与止损条件\n${contract.falsificationRule}`,
    '',
    '> 请严格遵循上述单变量控制与评测完整性红线开始执行，并在每轮实验后清晰汇报真实指标与日志路径。',
    '</debate_execution_handoff>',
  ].filter(Boolean).join('\n');
}
