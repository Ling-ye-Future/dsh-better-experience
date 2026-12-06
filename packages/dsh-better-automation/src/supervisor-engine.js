import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { extractFirstJsonObject } from './debate-engine.js';
import {
  inspectGitDiff,
  tailExperimentLog,
  toPosixRelPath,
} from './evidence.js';
import {
  buildSessionDeliveryMessage,
  readServiceSafe,
  resolveRoleModelRoute,
  streamRoleLlm,
} from './model-router.js';
import { getEffectiveRoles, RESEARCH_GUARDRAILS } from './roles-presets.js';
import {
  appendAuditRecord,
  appendLedgerEntry,
  normalizeSupervisionContract,
  readActiveContract,
  readAuditRecords,
  readGlobalSettings,
  readLedgerEntries,
  saveActiveContract,
} from './storage.js';

const MUTATING_OR_EXEC_TOOL_RE = /(?:write|edit|patch|replace|create|delete|remove|rename|bash|shell|cmd|command|exec|terminal|python|run)/i;
const READ_ONLY_TOOL_RE = /^(?:read|view|cat|grep|search|glob|find|list|ls|ask_user|ask_question)/i;
export const MAX_TURN_TOUCHED_PATHS = 64;
export const MAX_TURN_COMMANDS_RUN = 64;
export const MAX_PENDING_PROMPT_WARNINGS = 32;

export function isSubagentSession(session) {
  return session?.header?.origin === 'subagent';
}

export function extractToolTargetPaths(args = {}) {
  if (!args || typeof args !== 'object') return [];
  const candidates = [
    args.path,
    args.file,
    args.filePath,
    args.FilePath,
    args.TargetFile,
    args.targetFile,
    args.filename,
    ...(Array.isArray(args.paths) ? args.paths : []),
  ];
  return candidates
    .filter(v => typeof v === 'string' && v.trim() !== '')
    .map(toPosixRelPath)
    .filter(Boolean);
}

export function extractToolCommand(args = {}) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim();
    }
  }
  return '';
}

function isPluginInternalPath(relPosix = '') {
  const norm = toPosixRelPath(relPosix);
  return norm === '.agents' || norm.startsWith('.agents/');
}

export function matchImmutablePathViolations(paths = [], immutablePatterns = []) {
  const cleanImmutables = (Array.isArray(immutablePatterns) ? immutablePatterns : [])
    .map(toPosixRelPath)
    .filter(Boolean);
  if (cleanImmutables.length === 0) return [];

  const hits = new Set();
  for (const rawP of paths) {
    const p = toPosixRelPath(rawP);
    if (!p || isPluginInternalPath(p)) continue;
    for (const rule of cleanImmutables) {
      if (rule.endsWith('/')) {
        if (p.startsWith(rule) || `${p}/` === rule) hits.add(p);
      } else if (!rule.includes('/')) {
        if (p === rule || p.endsWith(`/${rule}`)) hits.add(p);
      } else if (p === rule || p.startsWith(`${rule}/`)) {
        hits.add(p);
      }
    }
  }
  return [...hits];
}

export function matchOutOfScopePaths(paths = [], allowedPatterns = [], immutablePatterns = []) {
  const cleanAllowed = (Array.isArray(allowedPatterns) ? allowedPatterns : [])
    .map(toPosixRelPath)
    .filter(Boolean);
  if (cleanAllowed.length === 0) return [];

  const immutableSet = new Set(matchImmutablePathViolations(paths, immutablePatterns));
  const out = [];
  for (const rawP of paths) {
    const p = toPosixRelPath(rawP);
    if (!p || isPluginInternalPath(p) || immutableSet.has(p)) continue;
    const isAllowed = cleanAllowed.some((rule) => {
      const cleanRule = rule.replace(/\/+$/, '');
      if (!cleanRule) return true;
      return p === cleanRule || p.startsWith(`${cleanRule}/`) || (!cleanRule.includes('/') && p.endsWith(`/${cleanRule}`));
    });
    if (!isAllowed) out.push(p);
  }
  return out;
}

async function findRecentExperimentLog(cwd) {
  if (!cwd) return null;
  const candidates = [];
  const searchDirs = ['.', 'logs', 'test-results', 'outputs', 'runs', 'experiments'];

  for (const sub of searchDirs) {
    const dirAbs = path.join(cwd, sub);
    try {
      const names = await readdir(dirAbs);
      for (const name of names) {
        if (!/\.(?:log|out|jsonl|csv|txt)$/i.test(name)) continue;
        if (/^(?:requirements|license|readme|cmakelists)/i.test(name)) continue;
        const full = path.join(dirAbs, name);
        const info = await stat(full).catch(() => null);
        if (info?.isFile() && info.size > 0) {
          candidates.push({
            relPosix: toPosixRelPath(path.relative(cwd, full)),
            mtimeMs: info.mtimeMs,
          });
        }
      }
    } catch {
      // Optional log directory absent.
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0].relPosix;
}

export class SupervisorEngine {
  constructor({ ctx, globalDir, readDefaultStepAuditInterval, resolveSessionAgent, resolveSessionCwd, onEvent, maxSessions = 256 } = {}) {
    this.ctx = ctx;
    this.globalDir = globalDir;
    this.readDefaultStepAuditInterval = readDefaultStepAuditInterval;
    this.resolveSessionAgent = resolveSessionAgent;
    this.resolveSessionCwd = resolveSessionCwd;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.maxSessions = Math.max(16, Number(maxSessions) || 256);
    /** sessionId -> supervision state */
    this.sessions = new Map();
    /** sessionId -> serialized event processing promise chain */
    this.eventQueues = new Map();
  }

  disposeAll() {
    this.sessions.clear();
    this.eventQueues.clear();
  }

  emit(sessionId, type, data) {
    try {
      this.onEvent(sessionId, { type, timestamp: Date.now(), ...data });
    } catch {
      // Never throw into session event bus.
    }
  }

  #ensureState(sessionId) {
    let st = this.sessions.get(sessionId);
    if (!st) {
      if (this.sessions.size >= this.maxSessions) {
        let evictKey;
        for (const [k, v] of this.sessions.entries()) {
          if (!v.active && !v.auditing) {
            evictKey = k;
            break;
          }
        }
        if (evictKey === undefined) {
          evictKey = this.sessions.keys().next().value;
        }
        if (evictKey !== undefined) {
          this.sessions.delete(evictKey);
        }
      }
      st = {
        active: false,
        lastVerdict: 'IDLE',
        lastAudit: null,
        pendingPromptWarnings: [],
        consecutiveFailureTurns: 0,
        auditing: false,
        pendingUrgentAudit: null,
        turnBuffer: this.#freshTurnBuffer(null),
      };
      this.sessions.set(sessionId, st);
    } else {
      // Refresh LRU insertion order
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, st);
    }
    return st;
  }

  #freshTurnBuffer(turn = null) {
    return {
      turn,
      mutatingOrExecCount: 0,
      stepsSinceCheckpoint: 0,
      touchedPaths: new Set(),
      commandsRun: [],
      toolErrors: 0,
    };
  }

  isSessionSupervised(sessionId) {
    return Boolean(sessionId && this.sessions.get(sessionId)?.active);
  }

  getSessionStatus(sessionId) {
    if (!sessionId) {
      return { active: false, lastVerdict: 'IDLE', pendingWarningsCount: 0, lastAudit: null };
    }
    const st = this.sessions.get(sessionId);
    if (!st) {
      return { active: false, lastVerdict: 'IDLE', pendingWarningsCount: 0, lastAudit: null };
    }
    return {
      active: st.active,
      lastVerdict: st.active ? st.lastVerdict : 'IDLE',
      pendingWarningsCount: st.pendingPromptWarnings.length,
      consecutiveFailureTurns: st.consecutiveFailureTurns,
      auditing: st.auditing,
      lastAudit: st.lastAudit,
    };
  }

  consumePromptWarnings(sessionId) {
    const st = this.sessions.get(sessionId);
    if (!st || st.pendingPromptWarnings.length === 0) return [];
    const copy = [...st.pendingPromptWarnings];
    st.pendingPromptWarnings.length = 0;
    return copy;
  }

  async setSupervisionActive(sessionId, active, { cwd = '', contractPatch } = {}) {
    if (!sessionId) throw new Error('sessionId is required');
    const st = this.#ensureState(sessionId);
    st.active = Boolean(active);
    if (st.active && st.lastVerdict === 'IDLE') {
      st.lastVerdict = 'PASS';
    }

    const resolvedCwd = cwd || (await this.resolveSessionCwd?.(sessionId)) || '';
    let contract = resolvedCwd ? await readActiveContract(resolvedCwd) : null;

    if (st.active && resolvedCwd && (!contract || contractPatch)) {
      const saved = await saveActiveContract(resolvedCwd, {
        ...(contract || {}),
        ...(contractPatch || {}),
        active: true,
      });
      contract = saved.contract;
    } else if (!st.active && resolvedCwd && contract) {
      const saved = await saveActiveContract(resolvedCwd, { ...contract, active: false });
      contract = saved.contract;
    }

    this.emit(sessionId, 'supervise/state', {
      status: this.getSessionStatus(sessionId),
      contract,
    });
    return {
      status: this.getSessionStatus(sessionId),
      contract,
    };
  }

  buildSystemPromptSection(contract, pendingWarnings = []) {
    if (!contract) return '';
    const lines = [
      '<active_execution_supervision>',
      '## 独立执行督导契约已生效（Independent Execution Supervisor Active）',
      `- **核心目标**：${contract.objective}`,
      `- **严禁触碰的保护路径（触碰即判定 CRITICAL 并要求回退）**：${contract.immutablePaths.map(p => `\`${p}\``).join(', ') || '(无)'}`,
      contract.allowedPaths?.length > 0
        ? `- **受控允许修改路径**：${contract.allowedPaths.map(p => `\`${p}\``).join(', ')}`
        : '',
      '- **必须遵守的约束条件与硬红线**：',
      ...(contract.lockedInvariants || []).map(inv => `  - ${inv}`),
      `- **止损与回流条件**：${contract.falsificationRule}`,
    ];

    if (Array.isArray(pendingWarnings) && pendingWarnings.length > 0) {
      lines.push(
        '',
        '### 来自独立督导 Agent 的最新偏离提醒（请在本步立即自查纠偏）',
        ...pendingWarnings.map(w => `- ${w}`),
      );
    }

    lines.push('</active_execution_supervision>');
    return lines.filter(Boolean).join('\n');
  }

  /**
   * Handle live `session/event` emissions from DSH host.
   * Serialized per `sessionId` so rapid `turn/start`/`tool/call`/`turn/end`
   * events cannot race on `st.turnBuffer`.
   */
  handleSessionEvent(session, event) {
    if (!session || !event || isSubagentSession(session)) return Promise.resolve();
    const evType = event.type;
    if (evType !== 'turn/start' && evType !== 'tool/call' && evType !== 'tool/result' && evType !== 'turn/end') {
      return Promise.resolve();
    }
    const sessionId = session?.header?.id;
    if (!sessionId || !this.isSessionSupervised(sessionId)) return Promise.resolve();

    const prev = this.eventQueues.get(sessionId) ?? Promise.resolve();
    const run = () => this.#processSessionEvent(session, event, sessionId);
    const next = prev.then(run, run);
    const settled = next.then(() => undefined, () => undefined);
    this.eventQueues.set(sessionId, settled);
    settled.finally(() => {
      if (this.eventQueues.get(sessionId) === settled) {
        this.eventQueues.delete(sessionId);
      }
    });
    return next;
  }

  async #processSessionEvent(session, event, sessionId) {
    if (!this.isSessionSupervised(sessionId)) return;
    const evType = event.type;
    const st = this.#ensureState(sessionId);

    if (evType === 'turn/start') {
      st.turnBuffer = this.#freshTurnBuffer(event.data?.turn ?? null);
      return;
    }

    if (evType === 'tool/call') {
      const toolName = String(event.data?.name || event.data?.toolName || '');
      const args = event.data?.args ?? event.data?.input ?? event.data?.arguments ?? {};
      const isReadOnly = READ_ONLY_TOOL_RE.test(toolName) && !MUTATING_OR_EXEC_TOOL_RE.test(toolName);

      if (!isReadOnly && (MUTATING_OR_EXEC_TOOL_RE.test(toolName) || Object.keys(args).length > 0)) {
        const settings = await readGlobalSettings({
          globalDir: this.globalDir,
          defaultStepAuditInterval: this.readDefaultStepAuditInterval?.(),
        });
        const interval = settings.supervisorDefaults.stepAuditInterval;
        st.turnBuffer.mutatingOrExecCount += 1;
        st.turnBuffer.stepsSinceCheckpoint += 1;

        const paths = extractToolTargetPaths(args);
        for (const p of paths) {
          if (!isPluginInternalPath(p)) {
            if (st.turnBuffer.touchedPaths.has(p)) {
              st.turnBuffer.touchedPaths.delete(p);
            } else if (st.turnBuffer.touchedPaths.size >= MAX_TURN_TOUCHED_PATHS) {
              const oldest = st.turnBuffer.touchedPaths.values().next().value;
              if (oldest !== undefined) st.turnBuffer.touchedPaths.delete(oldest);
            }
            st.turnBuffer.touchedPaths.add(p);
          }
        }

        const cmd = extractToolCommand(args);
        if (cmd) {
          st.turnBuffer.commandsRun.push(cmd.slice(0, 240));
          if (st.turnBuffer.commandsRun.length > MAX_TURN_COMMANDS_RUN) {
            st.turnBuffer.commandsRun.splice(0, st.turnBuffer.commandsRun.length - MAX_TURN_COMMANDS_RUN);
          }
        }

        // Immediate deterministic check for immutable evaluation files!
        const cwd = session?.header?.cwd || (await this.resolveSessionCwd?.(sessionId)) || '';
        const contract = cwd ? await readActiveContract(cwd) : null;
        if (contract && paths.length > 0) {
          const hits = matchImmutablePathViolations(paths, contract.immutablePaths);
          if (hits.length > 0) {
            void this.auditNow(sessionId, {
              cwd,
              trigger: 'immutable-path-guard',
              urgentImmutableHits: hits,
            })?.catch?.(() => {});
            return;
          }
        }

        if (st.turnBuffer.stepsSinceCheckpoint >= interval) {
          st.turnBuffer.stepsSinceCheckpoint = 0;
          void this.auditNow(sessionId, { cwd, trigger: 'step-checkpoint' })?.catch?.(() => {});
        }
      }
      return;
    }

    if (event.type === 'tool/result') {
      const failed = Boolean(
        event.data?.isError
        || event.data?.ok === false
        || event.data?.status === 'error'
        || event.data?.error,
      );
      if (failed) st.turnBuffer.toolErrors += 1;
      return;
    }

    if (event.type === 'turn/end') {
      const abnormal = ['error', 'blocked', 'max-tokens'].includes(event.data?.reason?.kind);
      if (abnormal || st.turnBuffer.toolErrors > 0) {
        st.consecutiveFailureTurns += 1;
      }
      if (st.turnBuffer.mutatingOrExecCount > 0 || st.turnBuffer.toolErrors > 0 || abnormal) {
        const cwd = session?.header?.cwd || (await this.resolveSessionCwd?.(sessionId)) || '';
        await this.auditNow(sessionId, {
          cwd,
          trigger: 'turn-end',
          turn: event.data?.turn ?? st.turnBuffer.turn,
          turnEndReason: event.data?.reason?.kind || 'normal',
        });
      }
    }
  }

  async auditNow(sessionId, {
    cwd: explicitCwd = '',
    trigger = 'manual',
    turn = null,
    turnEndReason = 'normal',
    urgentImmutableHits = [],
  } = {}) {
    const st = this.#ensureState(sessionId);
    if (st.auditing) {
      if (urgentImmutableHits.length > 0) {
        const mergedHits = new Set([
          ...(st.pendingUrgentAudit?.urgentImmutableHits || []),
          ...urgentImmutableHits,
        ]);
        st.pendingUrgentAudit = {
          cwd: explicitCwd || st.pendingUrgentAudit?.cwd || '',
          trigger,
          turn: turn ?? st.pendingUrgentAudit?.turn ?? null,
          turnEndReason,
          urgentImmutableHits: [...mergedHits],
        };
      }
      return st.lastAudit;
    }

    st.auditing = true;
    this.emit(sessionId, 'supervise/state', { status: this.getSessionStatus(sessionId) });

    try {
      const cwd = explicitCwd || (await this.resolveSessionCwd?.(sessionId)) || '';
      const settings = await readGlobalSettings({
        globalDir: this.globalDir,
        defaultStepAuditInterval: this.readDefaultStepAuditInterval?.(),
      });
      const contract = (cwd ? await readActiveContract(cwd) : null) ?? normalizeSupervisionContract({});

      const gitDiff = cwd ? await inspectGitDiff(cwd) : { ok: false, changedPaths: [], content: '' };
      const externalChangedPaths = (gitDiff.changedPaths || []).filter(p => !isPluginInternalPath(p));
      const allObservedPaths = [
        ...new Set([
          ...externalChangedPaths,
          ...st.turnBuffer.touchedPaths,
          ...urgentImmutableHits,
        ]),
      ];

      const immutableHits = matchImmutablePathViolations(allObservedPaths, contract.immutablePaths);
      const outOfScopeHits = matchOutOfScopePaths(
        allObservedPaths,
        contract.allowedPaths,
        contract.immutablePaths,
      );
      const thrashingHit = st.consecutiveFailureTurns >= 3;

      const recentLogPath = cwd ? await findRecentExperimentLog(cwd) : null;
      const logTail = cwd && recentLogPath
        ? await tailExperimentLog(cwd, { path: recentLogPath, tailLines: 45 })
        : null;

      let llmAudit = null;
      const route = resolveRoleModelRoute(this.ctx, sessionId, 'supervisor', settings);
      const llmAvailable = Boolean(readServiceSafe(this.ctx, 'llm')?.stream && route);

      if (llmAvailable) {
        const supervisorRole = getEffectiveRoles(settings).find(r => r.id === 'supervisor');
        const auditPrompt = [
          '请根据生效的《监督契约》与以下工作区实证快照，输出严格 JSON 审计结论：',
          JSON.stringify({
            verdict: 'PASS 或 WARN 或 CRITICAL',
            guardrailsTriggered: ['eval_integrity', 'ablation_control', 'paper_fidelity', 'anti_thrashing_ledger 中实际触发的项，无则空数组'],
            summary: '120字以内的高信噪比督导结论',
            evidenceRefs: ['涉及的相对文件路径#行号'],
            correctiveAction: '若为 WARN/CRITICAL，写明给主执行 Agent 的具体可执行整改要求；PASS 则为空字符串',
            ledgerEntry: {
              shouldRecord: true,
              hypothesisOrChange: '本步核心代码改动或验证配置简述',
              metrics: '从输出/日志提取的真实测试或指标结果（若本步未运行验证填“代码实现步/待验证”）',
              logRef: recentLogPath || '-',
            },
          }, null, 2),
          '',
          `## 触发来源: ${trigger} (连续异常回合数: ${st.consecutiveFailureTurns}, 回合结束状态: ${turnEndReason})`,
          `## 生效监督契约\n- 目标: ${contract.objective}\n- 保护路径: ${contract.immutablePaths.join(', ')}\n- 允许范围: ${contract.allowedPaths.join(', ') || '(未限制)'}\n- 硬红线:\n${contract.lockedInvariants.map(x => `  * ${x}`).join('\n')}\n- 止损条件: ${contract.falsificationRule}`,
          `## 代码层静态预检结果\n- 触碰不可变保护路径: ${immutableHits.join(', ') || '无'}\n- 超出允许改动范围路径: ${outOfScopeHits.join(', ') || '无'}\n- 疑似盲改死循环: ${thrashingHit ? '是 (>=3 轮异常)' : '否'}`,
          `## 本轮终端执行命令 (${st.turnBuffer.commandsRun.length})\n${st.turnBuffer.commandsRun.join('\n') || '(无命令执行)'}`,
          `## 工作区 Git Diff 快照 (${externalChangedPaths.length} 个文件)\n${(gitDiff.content || '(无)').slice(0, 7500)}`,
          logTail?.ok ? `## 最近运行日志尾部 (${recentLogPath})\n\`\`\`text\n${logTail.content.slice(0, 3500)}\n\`\`\`` : '',
        ].filter(Boolean).join('\n\n');

        try {
          const res = await streamRoleLlm(this.ctx, {
            route,
            system: supervisorRole?.systemPrompt || '',
            userText: auditPrompt,
            maxTokens: 900,
            timeoutMs: 60_000,
          });
          llmAudit = { parsed: extractFirstJsonObject(res.text), rawText: res.text, route: res.route };
        } catch {
          llmAudit = null;
        }
      }

      // Merge LLM judgment with deterministic hard-code floors (never allow LLM to waive eval tampering!).
      const guardrailsSet = new Set(
        Array.isArray(llmAudit?.parsed?.guardrailsTriggered)
          ? llmAudit.parsed.guardrailsTriggered.filter(id => RESEARCH_GUARDRAILS.some(g => g.id === id))
          : [],
      );

      let verdict = ['PASS', 'WARN', 'CRITICAL'].includes(llmAudit?.parsed?.verdict)
        ? llmAudit.parsed.verdict
        : 'PASS';

      const deterministicNotes = [];
      if (immutableHits.length > 0) {
        verdict = 'CRITICAL';
        guardrailsSet.add('eval_integrity');
        deterministicNotes.push(`检测到禁止修改的保护路径被触碰或改动：${immutableHits.map(p => `\`${p}\``).join(', ')}`);
      }
      if (outOfScopeHits.length > 0 && verdict === 'PASS') {
        verdict = 'WARN';
        guardrailsSet.add('ablation_control');
        deterministicNotes.push(`检测到超出允许目录范围的文件改动：${outOfScopeHits.map(p => `\`${p}\``).join(', ')}`);
      }
      if (thrashingHit && verdict === 'PASS') {
        verdict = 'WARN';
        guardrailsSet.add('anti_thrashing_ledger');
        deterministicNotes.push(`已连续 ${st.consecutiveFailureTurns} 轮出现执行错误或异常中止，请停止反复盲试，先排查根因。`);
      }

      const summary = [
        ...deterministicNotes,
        typeof llmAudit?.parsed?.summary === 'string' ? llmAudit.parsed.summary.trim() : '',
      ].filter(Boolean).join('；') || '本轮代码改动与验证操作符合监督规则。';

      const correctiveAction = typeof llmAudit?.parsed?.correctiveAction === 'string' && llmAudit.parsed.correctiveAction.trim()
        ? llmAudit.parsed.correctiveAction.trim()
        : (verdict === 'CRITICAL'
          ? `立即使用 git checkout / 恢复操作回退对保护路径（${immutableHits.join(', ')}）的改动，严禁通过修改保护测试/评测文件绕过验证！`
          : deterministicNotes.join(' '));

      const auditEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        sessionId,
        turn: turn ?? st.turnBuffer.turn,
        trigger,
        verdict,
        guardrailsTriggered: [...guardrailsSet],
        summary,
        evidenceRefs: Array.isArray(llmAudit?.parsed?.evidenceRefs)
          ? llmAudit.parsed.evidenceRefs.map(String)
          : allObservedPaths.slice(0, 6),
        correctiveAction,
        modelRoute: llmAudit?.route || route || null,
        intervened: false,
      };

      if (verdict === 'PASS') {
        st.consecutiveFailureTurns = 0;
      }

      // Record verification ledger when commanded or when verification/test/experiment command ran.
      const ledgerSpec = llmAudit?.parsed?.ledgerEntry;
      const ranVerifyCmd = st.turnBuffer.commandsRun.some(c => /(?:python|pytest|npm\s+test|pnpm\s+(?:test|run)|yarn\s+test|node\s+--test|vitest|jest|cargo\s+test|go\s+test|tsc|bash|sh|train|eval|torchrun)/i.test(c));
      if (cwd && (ledgerSpec?.shouldRecord || ranVerifyCmd)) {
        const ledgerRow = await appendLedgerEntry(cwd, {
          turn: auditEntry.turn,
          hypothesisOrChange: ledgerSpec?.hypothesisOrChange || st.turnBuffer.commandsRun[0] || externalChangedPaths.slice(0, 3).join(', ') || '执行验证步',
          metrics: ledgerSpec?.metrics || (verdict === 'PASS' ? '已执行（详见日志）' : `异常 (${verdict})`),
          verdict,
          logRef: ledgerSpec?.logRef || recentLogPath || '-',
        });
        this.emit(sessionId, 'supervise/ledger', { entry: ledgerRow });
      }

      // Execute three-tier graded intervention!
      auditEntry.intervened = await this.#applyIntervention(sessionId, st, auditEntry, settings);

      st.lastVerdict = verdict;
      st.lastAudit = auditEntry;
      if (cwd) {
        await appendAuditRecord(cwd, sessionId, auditEntry);
      }

      this.emit(sessionId, 'supervise/audit', {
        audit: auditEntry,
        status: this.getSessionStatus(sessionId),
      });
      return auditEntry;
    } finally {
      st.auditing = false;
      this.emit(sessionId, 'supervise/state', { status: this.getSessionStatus(sessionId) });
      const pendingUrgent = st.pendingUrgentAudit;
      if (pendingUrgent && this.sessions.get(sessionId) === st) {
        st.pendingUrgentAudit = null;
        void this.auditNow(sessionId, pendingUrgent)?.catch?.(() => {});
      }
    }
  }

  async #applyIntervention(sessionId, st, auditEntry, settings) {
    if (auditEntry.verdict === 'PASS') {
      return false;
    }

    if (auditEntry.verdict === 'WARN') {
      const warnNote = `[督导提醒 · ${auditEntry.guardrailsTriggered.join(', ') || '契约偏离'}] ${auditEntry.summary}${auditEntry.correctiveAction ? ` -> 建议整改：${auditEntry.correctiveAction}` : ''}`;
      st.pendingPromptWarnings.push(warnNote);
      if (st.pendingPromptWarnings.length > MAX_PENDING_PROMPT_WARNINGS) {
        st.pendingPromptWarnings.splice(0, st.pendingPromptWarnings.length - MAX_PENDING_PROMPT_WARNINGS);
      }

      try {
        const agent = await this.resolveSessionAgent?.(sessionId);
        if (agent && typeof agent.inject === 'function') {
          const msg = await buildSessionDeliveryMessage(
            `<supervisor_warning>\n${warnNote}\n</supervisor_warning>`,
            { wake: false },
          );
          agent.inject(msg);
          return true;
        }
      } catch {
        // Prompt warning queue still covers next turn via system-prompt/assemble.
      }
      return true;
    }

    if (auditEntry.verdict === 'CRITICAL') {
      const supCfg = settings?.supervisorDefaults ?? {};
      if (supCfg.autoSteerOnCritical === false) return false;

      const directive = [
        '<supervisor_critical_intervention>',
        `**独立执行督导紧急拦截（CRITICAL: ${auditEntry.guardrailsTriggered.join(', ') || '硬红线违规'}）**`,
        '',
        `- **违规诊断**：${auditEntry.summary}`,
        auditEntry.evidenceRefs?.length > 0 ? `- **涉及路径**：${auditEntry.evidenceRefs.map(r => `\`${r}\``).join(', ')}` : '',
        `- **强制整改要求**：${auditEntry.correctiveAction}`,
        '',
        '请立即停止当前偏离操作，优先完成上述回退/整改并核实无误后再继续推进！',
        '</supervisor_critical_intervention>',
      ].filter(Boolean).join('\n');

      try {
        const agent = await this.resolveSessionAgent?.(sessionId);
        if (!agent) return false;

        if (supCfg.autoInterruptOnCritical && typeof agent.interrupt === 'function') {
          await Promise.resolve(agent.interrupt()).catch(() => {});
        }

        const steerMsg = await buildSessionDeliveryMessage(directive, { wake: true });
        if (typeof agent.steer === 'function') {
          agent.steer(steerMsg);
          return true;
        }
        if (typeof agent.followup === 'function') {
          agent.followup(steerMsg);
          return true;
        }
      } catch {
        return false;
      }
    }

    return false;
  }

  async collectEmpiricalFeedbackBundle(sessionId, cwd) {
    const resolvedCwd = cwd || (await this.resolveSessionCwd?.(sessionId)) || '';
    const [gitDiff, audits, ledger] = await Promise.all([
      resolvedCwd ? inspectGitDiff(resolvedCwd) : { ok: false, content: '' },
      resolvedCwd ? readAuditRecords(resolvedCwd, sessionId, 5) : [],
      resolvedCwd ? readLedgerEntries(resolvedCwd, 8) : [],
    ]);
    const recentLogPath = resolvedCwd ? await findRecentExperimentLog(resolvedCwd) : null;
    const logTail = resolvedCwd && recentLogPath
      ? await tailExperimentLog(resolvedCwd, { path: recentLogPath, tailLines: 60 })
      : null;

    const auditSummary = audits
      .slice(0, 3)
      .map(a => `- [${a.verdict}] (${a.guardrailsTriggered?.join(', ') || 'general'}): ${a.summary}`)
      .join('\n');

    return {
      gitDiffStat: gitDiff.ok ? gitDiff.content : '',
      auditSummary,
      ledgerEntries: ledger,
      logExcerpt: logTail?.ok ? `文件: ${recentLogPath}\n${logTail.content}` : '',
    };
  }
}
