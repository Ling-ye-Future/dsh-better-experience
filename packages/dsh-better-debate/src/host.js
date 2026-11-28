import z from '@deepseek-ai/schemastery';
import {
  buildHandoffExecutionPrompt,
  DebateEngine,
} from './debate-engine.js';
import { summarizeMainSessionEvents } from './evidence.js';
import {
  buildSessionDeliveryMessage,
  listAvailableCatalog,
  readServiceSafe,
} from './model-router.js';
import {
  DEBATE_TEMPLATES,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  sanitizeCustomRoleId,
} from './roles-presets.js';
import {
  listDebateRecords,
  readActiveContract,
  readAuditRecords,
  readDebateRecord,
  readGlobalSettings,
  readLedgerEntries,
  saveActiveContract,
  saveGlobalSettings,
} from './storage.js';
import { SupervisorEngine } from './supervisor-engine.js';

export const PROJECTION_KEY = 'agentsDebate';
export const PROMPT_SECTION_NAME = 'agents-debate:supervision-contract';
export const RPC_PATH = '/agents-debate/api/rpc';
export const STREAM_PATH = '/agents-debate/api/stream';

export {
  buildHandoffExecutionPrompt,
  DebateEngine,
  DEBATE_TEMPLATES,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  SupervisorEngine,
};

export const Config = z.object({
  enableDebate: z.boolean().default(true).volatile()
    .description('Enable /debate anti-misleading multi-agent group discussions.'),
  enableSupervisor: z.boolean().default(true).volatile()
    .description('Enable /supervise independent execution supervisor.'),
  showSuperviseCapsule: z.boolean().default(true).volatile()
    .description('Display the Supervise status capsule in the session composer toolbar.'),
  defaultStepAuditInterval: z.number().min(1).max(20).default(4).volatile()
    .description('Number of mutating/execution tool calls per incremental mid-turn supervisor check.'),
});

function readVolatile(value, fallback) {
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return resolved === undefined ? fallback : resolved;
}

function readPluginConfig(rawConfig) {
  return {
    enableDebate: readVolatile(rawConfig?.enableDebate, true) !== false,
    enableSupervisor: readVolatile(rawConfig?.enableSupervisor, true) !== false,
    showSuperviseCapsule: readVolatile(rawConfig?.showSuperviseCapsule, true) !== false,
    defaultStepAuditInterval: Number(readVolatile(rawConfig?.defaultStepAuditInterval, 4)) || 4,
  };
}

const projectionStateSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid agentsDebate state');
    return {
      superviseActive: Boolean(val.superviseActive),
      wanted: val.wanted === null || val.wanted === undefined ? null : Boolean(val.wanted),
    };
  },
};

const projectionViewSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid agentsDebate view');
    return {
      active: Boolean(val.active),
      pending: Boolean(val.pending),
    };
  },
};

export const agentsDebateProjection = {
  key: PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: projectionStateSchema,
  init: () => ({
    superviseActive: false,
    wanted: null,
  }),
  apply(state, event) {
    if (!event || typeof event.type !== 'string') return state;
    if (event.type === 'command/run' && event.data?.name === 'supervise') {
      const arg = String(event.data.args ?? '').trim().toLowerCase();
      if (arg === 'audit') return state;
      const wanted = arg !== 'off';
      return { ...state, superviseActive: wanted, wanted: null };
    }
    return state;
  },
  wire: {
    viewSchema: projectionViewSchema,
    view(state) {
      return {
        active: Boolean(state.superviseActive),
        pending: state.wanted !== null && state.wanted !== state.superviseActive,
      };
    },
  },
};

function checkAdmission(connection, req) {
  if (!connection) return undefined;
  if (typeof connection.admit === 'function') {
    const outcome = connection.admit(req);
    if (outcome && typeof outcome === 'object' && typeof outcome.rejection === 'number') {
      return outcome.rejection;
    }
    return undefined;
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req);
  }
  return undefined;
}

async function readJsonBody(req, maxBytes = 65_536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > maxBytes) throw new Error('Request payload too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function summarizeDebateList(records = []) {
  return records.map(d => ({
    id: d.id,
    mode: d.mode || 'template',
    topic: d.topic,
    phase: d.phase,
    turnCount: d.turnCount ?? 0,
    maxTurns: d.maxTurns ?? 6,
    isPatrol: Boolean(d.patrol),
    isBot: d.patrol?.trigger === 'turn_end',
    targetChannel: d.patrol?.targetChannel || 'main',
    patrolEnabled: Boolean(d.patrol?.enabled),
    patrolRunCount: d.patrol?.runCount ?? 0,
    patrolMaxRuns: d.patrol?.maxRuns ?? 0,
    membersCount: (Array.isArray(d.participants) ? d.participants.length : 0) + 1,
    messageCount: Array.isArray(d.messages) ? d.messages.filter(m => m.roleId !== 'system').length : 0,
    updatedAt: d.updatedAt,
  }));
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

class LiveSseHub {
  constructor() {
    /** sessionId -> Set<res> */
    this.clientsBySession = new Map();
  }

  subscribe(sessionId, res) {
    const key = sessionId || '*';
    let set = this.clientsBySession.get(key);
    if (!set) {
      set = new Set();
      this.clientsBySession.set(key, set);
    }
    set.add(res);
    return () => {
      set.delete(res);
      if (set.size === 0) this.clientsBySession.delete(key);
    };
  }

  publish(sessionId, event) {
    const frame = `data: ${JSON.stringify({ sessionId, ...event })}\n\n`;
    for (const key of [sessionId, '*']) {
      const set = this.clientsBySession.get(key);
      if (!set) continue;
      for (const res of set) {
        try {
          res.write(frame);
        } catch {
          set.delete(res);
        }
      }
    }
  }

  closeAll() {
    for (const set of this.clientsBySession.values()) {
      for (const res of set) {
        try { res.end(); } catch { /* ignore */ }
      }
    }
    this.clientsBySession.clear();
  }
}

export function createHostRuntime(ctx, { globalDir } = {}) {
  const sseHub = new LiveSseHub();

  const resolveSessionCwd = async (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return '';
    const liveCwd = readServiceSafe(ctx, 'sessions')?.get?.(sessionId)?.header?.cwd;
    if (typeof liveCwd === 'string' && liveCwd) return liveCwd;
    try {
      const persistence = readServiceSafe(ctx, 'sessionPersistence');
      const st = await persistence?.stat?.(sessionId);
      if (typeof st?.header?.cwd === 'string') return st.header.cwd;
    } catch {
      // Optional service in minimal environments.
    }
    return '';
  };

  const resolveSessionAgent = async (sessionId) => {
    const typert = readServiceSafe(ctx, 'typert');
    if (typeof typert?.lookups?.resolve === 'function') {
      return typert.lookups.resolve('agent', sessionId);
    }
    const direct = readServiceSafe(ctx, 'agents')?.get?.(sessionId);
    if (direct) return direct;
    return null;
  };

  const isSessionTurnBusy = (sessionId) => {
    if (!sessionId) return false;
    const events = readServiceSafe(ctx, 'sessions')?.get?.(sessionId)?.snapshotEvents?.() ?? [];
    return summarizeMainSessionEvents(events).isTurnActive;
  };

  const deliverMessageToSession = async (sessionId, text, { allowInjectWhenBusy = false } = {}) => {
    const cleanText = String(text ?? '').trim();
    if (!sessionId || !cleanText) {
      return { delivered: false, mode: 'empty' };
    }
    const agent = await resolveSessionAgent(sessionId);
    if (!agent) {
      return { delivered: false, mode: 'no-agent' };
    }
    if (isSessionTurnBusy(sessionId)) {
      if (!allowInjectWhenBusy) {
        return { delivered: false, mode: 'busy-skipped' };
      }
      if (typeof agent.inject === 'function') {
        const quietMsg = await buildSessionDeliveryMessage(cleanText, { wake: false });
        agent.inject(quietMsg);
        return { delivered: true, mode: 'inject' };
      }
      if (typeof agent.followup === 'function') {
        const followMsg = await buildSessionDeliveryMessage(cleanText, { wake: true });
        agent.followup(followMsg);
        return { delivered: true, mode: 'followup' };
      }
      return { delivered: false, mode: 'busy-unsupported' };
    }

    const wakeMsg = await buildSessionDeliveryMessage(cleanText, { wake: true });
    if (typeof agent.steer === 'function') {
      agent.steer(wakeMsg);
      return { delivered: true, mode: 'steer' };
    }
    if (typeof agent.followup === 'function') {
      agent.followup(wakeMsg);
      return { delivered: true, mode: 'followup' };
    }
    return { delivered: false, mode: 'unsupported' };
  };

  const debateEngine = new DebateEngine({
    ctx,
    globalDir,
    onEvent: (sessionId, payload) => sseHub.publish(sessionId, payload),
    onPatrolAnomaly: async (record, decision) => {
      if (!record?.sessionId) return { delivered: false };
      const msgBody = String(decision?.messageToMain ?? '').trim();
      if (!msgBody) return { delivered: false };
      const isBot = record.patrol?.trigger === 'turn_end';
      const goal = record.participants?.[0]?.task || record.sharedGoal || record.topic;
      const roundNo = record.patrol?.runCount;
      const header = isBot
        ? `[自动推进 Bot · ${roundNo ? `第 ${roundNo} 步` : '下一步'}任务安排]`
        : `[定时巡检 · ${roundNo ? `第 ${roundNo} 次巡检` : '巡检'}跟进提醒]`;
      const prompt = [
        header,
        goal ? `${isBot ? '推进目标' : '巡检目标'}：${goal}` : '',
        '',
        msgBody,
      ].filter(Boolean).join('\n');
      return deliverMessageToSession(record.sessionId, prompt, { allowInjectWhenBusy: true });
    },
  });

  const supervisorEngine = new SupervisorEngine({
    ctx,
    globalDir,
    resolveSessionAgent,
    resolveSessionCwd,
    onEvent: (sessionId, payload) => sseHub.publish(sessionId, payload),
  });

  const handoffDebateToSession = async ({ sessionId, cwd, debateId = '' }) => {
    const resolvedCwd = cwd || (await resolveSessionCwd(sessionId));
    const debate = debateId && resolvedCwd
      ? await readDebateRecord(resolvedCwd, debateId)
      : await debateEngine.getSessionDebateSnapshot(resolvedCwd, sessionId);

    const prompt = buildHandoffExecutionPrompt(debate);
    const delivery = await deliverMessageToSession(sessionId, prompt, { allowInjectWhenBusy: true });

    return { ok: true, delivered: delivery.delivered, mode: delivery.mode, prompt };
  };

  return {
    sseHub,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    resolveSessionAgent,
    handoffDebateToSession,
  };
}

export function apply(ctx, rawConfig) {
  const getCfg = () => readPluginConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  const runtime = createHostRuntime(ctx);
  const {
    sseHub,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
  } = runtime;

  // 1. Global session event listener for Execution Supervisor & Auto-Advance Bot.
  if (typeof ctx.on === 'function') {
    const offEvent = ctx.on('session/event', (session, event) => {
      const cfg = getCfg();
      if (cfg.enableSupervisor) {
        void supervisorEngine.handleSessionEvent(session, event).catch(() => {});
      }
      if (cfg.enableDebate) {
        debateEngine.observeSessionEvent(session, event, {
          isPlanMode: () => {
            const projections = readServiceSafe(ctx, 'sessionProjections');
            const snap = projections?.snapshot?.(session, ['plan']);
            return Boolean(snap?.values?.plan?.active);
          },
        });
      }
    }, { global: true });

    if (typeof ctx.effect === 'function' && typeof offEvent === 'function') {
      ctx.effect(() => () => {
        offEvent();
        debateEngine.disposeAll();
        sseHub.closeAll();
      }, 'dsh-agents-debate: session event listener');
    }
  }

  // 2. Session projection for smooth composer capsule rendering.
  ctx.inject(['sessionProjections'], (projScope) => {
    projScope.sessionProjections.register(agentsDebateProjection);
  });

  // 3. System prompt assembly hook: inject active Supervision Contract + WARN nudges.
  ctx.inject(['systemPrompt'], (promptScope) => {
    if (typeof promptScope?.on !== 'function') return;
    const dispose = promptScope.on('system-prompt/assemble', async (assembly, context, next) => {
      const session = context?.agent?.session;
      const sessionId = session?.header?.id;
      const cwd = session?.header?.cwd;

      if (
        getCfg().enableSupervisor
        && sessionId
        && supervisorEngine.isSessionSupervised(sessionId)
        && Array.isArray(assembly?.sections)
      ) {
        const contract = cwd ? await readActiveContract(cwd) : null;
        if (contract) {
          const warnings = supervisorEngine.consumePromptWarnings(sessionId);
          const text = supervisorEngine.buildSystemPromptSection(contract, warnings);
          if (text && !assembly.sections.some(s => s?.name === PROMPT_SECTION_NAME)) {
            assembly.sections.push({
              name: PROMPT_SECTION_NAME,
              text,
              interpolate: false,
            });
          }
        }
      }
      return next();
    });

    if (typeof promptScope.effect === 'function') {
      promptScope.effect(() => dispose, 'dsh-agents-debate: supervision system prompt');
    }
  });

  // 4. Slash commands (/debate & /supervise).
  ctx.inject(['commands'], (cmdScope) => {
    const disposers = [];
    const reg = (def) => {
      const off = cmdScope.commands.register(def);
      if (typeof off === 'function') disposers.push(off);
    };

    reg({
      name: 'debate',
      description: '启动多 Agent 防误导群组探讨，或执行 handoff / reopen 闭环操作',
      input: { hint: '<议题 | handoff | reopen [说明] | status>' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableDebate) {
          return { kind: 'error', text: '群组探讨功能已在插件设置中关闭。' };
        }
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd || (await resolveSessionCwd(sessionId));
        const input = String(rawInput ?? '').trim();

        if (!input || input === 'status') {
          const cur = await debateEngine.getSessionDebateSnapshot(cwd, sessionId);
          if (!cur) return { kind: 'success', text: '当前工作区尚无群组探讨记录。用法：/debate <架构方案评审、故障会诊或研究议题>' };
          return {
            kind: 'success',
            text: `当前探讨 [${cur.id}] 状态: ${cur.phase}（已交锋 ${cur.turnCount}/${cur.maxTurns} 步）— 议题：${cur.topic}`,
          };
        }

        if (input === 'handoff' || input.startsWith('handoff ')) {
          await handoffDebateToSession({ sessionId, cwd });
          return {
            kind: 'success',
            text: '已将群聊核心结论发送至主会话执行。',
          };
        }

        if (input === 'reopen' || input.startsWith('reopen ')) {
          const note = input.slice('reopen'.length).trim();
          const bundle = await supervisorEngine.collectEmpiricalFeedbackBundle(sessionId, cwd);
          const { debateId } = await debateEngine.reopenWithEmpiricalResult({
            cwd,
            sessionId,
            userNote: note,
            ...bundle,
          });
          return {
            kind: 'success',
            text: `已携带最新 Diff、台账与运行日志拉回群组 [${debateId}] 启动二轮会诊（请打开右侧“群聊与督导”面板查看实时流）。`,
          };
        }

        const { debateId } = await debateEngine.startDebate({
          sessionId,
          cwd,
          topic: input,
        });
        return {
          kind: 'success',
          text: `已启动四重防误导群组探讨 [${debateId}]（阶段一：物理盲审独立立论中… 请在右侧“群聊与督导”面板实时查看与插话）。`,
        };
      },
    });

    reg({
      name: 'supervise',
      description: '开启/关闭独立 Agent 执行督导，或立即触发代码与验证红线巡检',
      input: { hint: '[on | off | audit | <自定义监督目标与约束条件>]' },
      handler: async ({ agent, rawInput }) => {
        if (!getCfg().enableSupervisor) {
          return { kind: 'error', text: '执行督导功能已在插件设置中关闭。' };
        }
        const sessionId = agent?.session?.header?.id;
        const cwd = agent?.session?.header?.cwd || (await resolveSessionCwd(sessionId));
        const arg = String(rawInput ?? '').trim();
        const lower = arg.toLowerCase();

        if (lower === 'off') {
          await supervisorEngine.setSupervisionActive(sessionId, false, { cwd });
          return { kind: 'success', text: '已关闭当前会话的独立执行督导。' };
        }

        if (lower === 'audit') {
          if (!supervisorEngine.isSessionSupervised(sessionId)) {
            await supervisorEngine.setSupervisionActive(sessionId, true, { cwd });
          }
          const audit = await supervisorEngine.auditNow(sessionId, { cwd, trigger: 'slash-audit' });
          return {
            kind: 'success',
            text: `督导巡检完成 [${audit.verdict}]：${audit.summary}`,
          };
        }

        const contractPatch = arg && lower !== 'on'
          ? { objective: arg }
          : undefined;
        const { contract } = await supervisorEngine.setSupervisionActive(sessionId, true, {
          cwd,
          contractPatch,
        });
        return {
          kind: 'success',
          text: `独立执行督导已开启（契约目标：${contract?.objective || '默认执行保护红线'}）。使用 /supervise audit 可立即巡检，/supervise off 关闭。`,
        };
      },
    });

    if (typeof cmdScope.effect === 'function') {
      cmdScope.effect(() => () => {
        for (const fn of disposers) fn();
      }, 'dsh-agents-debate: slash commands');
    }
  });

  // 5. HTTP RPC + SSE stream endpoints for Better Sidebar workbench & Composer capsule.
  ctx.inject(['webServer', 'sessions'], (webScope) => {
    const disposeRpc = webScope.webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        const rejection = checkAdmission(readServiceSafe(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        try {
          const body = await readJsonBody(req);
          const { action, sessionId = '' } = body;
          const cfg = getCfg();
          const cwd = sessionId ? await resolveSessionCwd(sessionId) : '';

          if (action === 'capsule-state') {
            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              supervise: supervisorEngine.getSessionStatus(sessionId),
              debate: debateEngine.getLiveSessionSummary(sessionId),
            });
          }

          if (action === 'debate-snapshot') {
            const [activeDebate, recentDebates] = await Promise.all([
              debateEngine.getSessionDebateSnapshot(cwd, sessionId, body.debateId || ''),
              cwd ? listDebateRecords(cwd, 15) : [],
            ]);
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates),
            });
          }

          if (action === 'overview') {
            const settings = await readGlobalSettings();
            const [catalog, activeDebate, recentDebates, activeContract, recentAudits, ledgerEntries] = await Promise.all([
              listAvailableCatalog(webScope, sessionId),
              debateEngine.getSessionDebateSnapshot(cwd, sessionId, body.debateId || ''),
              cwd ? listDebateRecords(cwd, 15) : [],
              cwd ? readActiveContract(cwd) : null,
              cwd && sessionId ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
            ]);

            return sendJson(res, 200, {
              ok: true,
              config: cfg,
              cwd,
              settings,
              roles: getEffectiveRoles(settings),
              templates: DEBATE_TEMPLATES,
              guardrails: RESEARCH_GUARDRAILS,
              catalog,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates),
              supervise: supervisorEngine.getSessionStatus(sessionId),
              activeContract,
              recentAudits,
              ledgerEntries,
            });
          }

          if (action === 'bindings-save') {
            const saved = await saveGlobalSettings({
              roleBindings: body.roleBindings,
              rolePromptOverrides: body.rolePromptOverrides,
              supervisorDefaults: body.supervisorDefaults,
            });
            return sendJson(res, 200, {
              ok: true,
              settings: saved,
              roles: getEffectiveRoles(saved),
            });
          }

          if (action === 'role-add') {
            const current = await readGlobalSettings();
            const name = String(body.name ?? '').trim();
            if (!name) return sendJson(res, 400, { ok: false, error: 'missing-role-name' });
            const newRole = {
              id: sanitizeCustomRoleId(name),
              name,
              badge: String(body.badge || 'CUSTOM').slice(0, 10).toUpperCase(),
              isSkeptic: Boolean(body.isSkeptic),
              description: String(body.description || '自定义探讨席位').trim(),
              systemPrompt: String(body.systemPrompt || '').trim(),
            };
            const saved = await saveGlobalSettings({
              customRoles: [...current.customRoles, newRole],
            });
            return sendJson(res, 200, { ok: true, settings: saved, roles: getEffectiveRoles(saved) });
          }

          if (action === 'role-remove') {
            const roleId = String(body.roleId ?? '').trim();
            const current = await readGlobalSettings();
            const nextBindings = { ...current.roleBindings };
            delete nextBindings[roleId];
            const saved = await saveGlobalSettings({
              customRoles: current.customRoles.filter(r => r.id !== roleId),
              roleBindings: nextBindings,
            });
            return sendJson(res, 200, { ok: true, settings: saved, roles: getEffectiveRoles(saved) });
          }

          if (action === 'debate-start') {
            if (!cfg.enableDebate) return sendJson(res, 400, { ok: false, error: 'debate-disabled' });
            const started = await debateEngine.startDebate({
              sessionId,
              cwd,
              mode: body.mode,
              topic: body.topic,
              templateId: body.templateId,
              participantIds: body.participantIds,
              agentTasks: body.agentTasks,
              maxTurns: body.maxTurns,
              patrol: body.patrol,
              runImmediately: body.runImmediately,
              enableEvidence: body.enableEvidence !== false,
            });
            const recentDebates = cwd ? await listDebateRecords(cwd, 15) : [started.record];
            return sendJson(res, 200, {
              ok: true,
              debateId: started.debateId,
              activeDebate: started.record,
              recentDebates: summarizeDebateList(recentDebates),
            });
          }

          if (action === 'debate-interject') {
            const out = await debateEngine.sendUserMessage({
              cwd,
              sessionId,
              debateId: body.debateId,
              text: body.text,
              mentions: body.mentions,
              extraTurns: body.extraTurns,
            });
            return sendJson(res, 200, {
              ok: true,
              message: out.message,
              activeDebate: out.activeDebate,
            });
          }

          if (action === 'debate-continue') {
            const out = await debateEngine.continueDebate({
              cwd,
              sessionId,
              debateId: body.debateId || '',
              extraTurns: body.extraTurns,
              isPatrolTick: Boolean(body.isPatrolTick),
            });
            const recentDebates = cwd ? await listDebateRecords(cwd, 15) : [];
            return sendJson(res, 200, {
              ok: true,
              debateId: out.debateId,
              activeDebate: out.activeDebate,
              extendedLive: out.extendedLive,
              recentDebates: summarizeDebateList(recentDebates),
            });
          }

          if (action === 'debate-delete') {
            const out = await debateEngine.deleteDebate({
              cwd,
              sessionId,
              debateId: body.debateId,
            });
            return sendJson(res, 200, {
              ok: true,
              deletedId: out.deletedId,
              activeDebate: out.activeDebate,
              recentDebates: summarizeDebateList(out.recentDebates),
            });
          }

          if (action === 'debate-control') {
            const { debateId, op } = body;
            if (op === 'patrol') {
              const activeDebate = await debateEngine.updatePatrol({
                cwd,
                sessionId,
                debateId,
                patch: body.patrol || {},
              });
              return sendJson(res, 200, { ok: true, applied: true, activeDebate });
            }
            let applied = false;
            if (op === 'pause') applied = debateEngine.pause(debateId);
            else if (op === 'resume') applied = debateEngine.resume(debateId);
            else if (op === 'converge') applied = debateEngine.convergeNow(debateId);
            else if (op === 'abort') applied = debateEngine.abort(debateId);
            const activeDebate = await debateEngine.getSessionDebateSnapshot(cwd, sessionId, debateId);
            return sendJson(res, 200, { ok: true, applied, activeDebate });
          }

          if (action === 'debate-handoff') {
            const out = await handoffDebateToSession({
              sessionId,
              cwd,
              debateId: body.debateId || '',
            });
            return sendJson(res, 200, out);
          }

          if (action === 'debate-reopen-empirical') {
            const bundle = await supervisorEngine.collectEmpiricalFeedbackBundle(sessionId, cwd);
            const out = await debateEngine.reopenWithEmpiricalResult({
              cwd,
              sessionId,
              debateId: body.debateId || '',
              userNote: body.userNote || '',
              ...bundle,
            });
            return sendJson(res, 200, { ok: true, debateId: out.debateId, activeDebate: out.record });
          }

          if (action === 'supervise-toggle') {
            const cur = supervisorEngine.isSessionSupervised(sessionId);
            const desired = typeof body.active === 'boolean' ? body.active : !cur;
            const out = await supervisorEngine.setSupervisionActive(sessionId, desired, {
              cwd,
              contractPatch: body.contractPatch,
            });
            return sendJson(res, 200, { ok: true, ...out });
          }

          if (action === 'contract-save') {
            if (!cwd) return sendJson(res, 400, { ok: false, error: 'missing-workspace-cwd' });
            const saved = await saveActiveContract(cwd, body.contract || {});
            return sendJson(res, 200, { ok: true, activeContract: saved.contract });
          }

          if (action === 'supervise-audit-now') {
            if (!supervisorEngine.isSessionSupervised(sessionId)) {
              await supervisorEngine.setSupervisionActive(sessionId, true, { cwd });
            }
            const audit = await supervisorEngine.auditNow(sessionId, { cwd, trigger: 'sidebar-manual' });
            const [recentAudits, ledgerEntries] = await Promise.all([
              cwd ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
            ]);
            return sendJson(res, 200, {
              ok: true,
              audit,
              supervise: supervisorEngine.getSessionStatus(sessionId),
              recentAudits,
              ledgerEntries,
            });
          }

          return sendJson(res, 400, { ok: false, error: `unknown-action:${action}` });
        } catch (error) {
          return sendJson(res, 500, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });

    const disposeStream = webScope.webServer.register({
      kind: 'exact',
      path: STREAM_PATH,
      handler: (req, res) => {
        const rejection = checkAdmission(readServiceSafe(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        let sessionId = '';
        try {
          const parsedUrl = new URL(req.url || STREAM_PATH, 'http://localhost');
          sessionId = parsedUrl.searchParams.get('sessionId') || '';
        } catch {
          sessionId = '';
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', sessionId })}\n\n`);

        const unsubscribe = sseHub.subscribe(sessionId, res);
        const timer = setInterval(() => {
          try {
            res.write(': heartbeat\n\n');
          } catch {
            clearInterval(timer);
            unsubscribe();
          }
        }, 15_000);
        timer.unref?.();

        req.on?.('close', () => {
          clearInterval(timer);
          unsubscribe();
        });
      },
    });

    if (typeof webScope.effect === 'function') {
      webScope.effect(() => () => {
        disposeRpc?.();
        disposeStream?.();
      }, 'dsh-agents-debate: http rpc & sse routes');
    }
  });
}
