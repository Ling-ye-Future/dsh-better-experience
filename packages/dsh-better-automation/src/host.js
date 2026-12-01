import z from '@deepseek-ai/schemastery';
import {
  checkAdmission,
  detectGateToolInEvent,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionAgent as sharedResolveSessionAgent,
  resolveSessionCwd as sharedResolveSessionCwd,
  sendJson,
} from '@local/dsh-better-shared/host';
import {
  buildHandoffExecutionPrompt,
  DebateEngine,
} from './debate-engine.js';
import { summarizeMainSessionEvents } from './evidence.js';
import {
  buildSessionDeliveryMessage,
  listAvailableCatalog,
} from './model-router.js';
import { summarizeDebateList } from './record-summary.js';
import {
  DEBATE_TEMPLATES,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  sanitizeCustomRoleId,
} from './roles-presets.js';
import {
  DEFAULT_SUPERVISOR_SETTINGS,
  listDebateRecords,
  readActiveContract,
  readAuditRecords,
  readDebateRecord,
  readGlobalSettings,
  readLedgerEntries,
  resolveStepAuditInterval,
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
  defaultStepAuditInterval: z.number().step(1).min(1).max(20).default(DEFAULT_SUPERVISOR_SETTINGS.stepAuditInterval).volatile()
    .description('Number of mutating/execution tool calls per incremental mid-turn supervisor check.'),
});

function readPluginConfig(rawConfig) {
  return {
    enableDebate: readVolatile(rawConfig?.enableDebate, true) !== false,
    enableSupervisor: readVolatile(rawConfig?.enableSupervisor, true) !== false,
    showSuperviseCapsule: readVolatile(rawConfig?.showSuperviseCapsule, true) !== false,
    defaultStepAuditInterval: resolveStepAuditInterval(readVolatile(rawConfig?.defaultStepAuditInterval)),
  };
}

const projectionStateSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid agentsDebate state');
    return {
      superviseActive: Boolean(val.superviseActive),
    };
  },
};

const projectionViewSchema = {
  parse(val) {
    if (!val || typeof val !== 'object') throw new TypeError('Invalid agentsDebate view');
    return {
      active: Boolean(val.active),
    };
  },
};

export const agentsDebateProjection = {
  key: PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: projectionStateSchema,
  init: () => ({
    superviseActive: false,
  }),
  apply(state, event) {
    if (!event || typeof event.type !== 'string') return state;
    if (event.type === 'command/run' && event.data?.name === 'supervise') {
      const arg = String(event.data.args ?? '').trim().toLowerCase();
      if (arg === 'audit') return state;
      const superviseActive = arg !== 'off';
      return superviseActive === state.superviseActive ? state : { superviseActive };
    }
    return state;
  },
  wire: {
    viewSchema: projectionViewSchema,
    view(state) {
      return {
        active: Boolean(state.superviseActive),
      };
    },
  },
};

function extractTitleFromEvents(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
      return ev.data.title.trim();
    }
  }
  return '';
}

const SIDECHAT_TITLE_PREFIX_RE = /^\s*Side:\s*/i;
const SIDECHAT_NEW_THREAD_RE = /^\s*Side:\s*New thread\s*$/i;
const SIDECHAT_BOUNDARY_PREFIX = 'Side conversation boundary';
const SIDECHAT_SOURCE_KIND = 'plugin:dsh-better-sidebar';

export function stripSidechatPrefix(rawTitle = '') {
  const str = String(rawTitle ?? '').trim();
  if (!str || SIDECHAT_NEW_THREAD_RE.test(str)) return '';
  return str.replace(SIDECHAT_TITLE_PREFIX_RE, '').trim();
}

function extractEventLeadText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.text === 'string') return data.text;
  const content = data.content ?? data.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const blk of content) {
      if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
        return blk.text;
      }
    }
  }
  return '';
}

export function detectSidechatEvents(events = []) {
  if (!Array.isArray(events)) return false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev.type !== 'string') continue;
    if (ev.type === 'session/end-seed' && ev.data?.inherited === true) return true;
    if (ev.type === 'user/message') {
      const kind = ev.data?.source?.kind ?? ev.data?.message?.source?.kind;
      if (kind === SIDECHAT_SOURCE_KIND) return true;
      if (extractEventLeadText(ev.data).startsWith(SIDECHAT_BOUNDARY_PREFIX)) return true;
    }
  }
  return false;
}

function sliceSidechatOwnEvents(events = []) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'session/end-seed' && ev.data?.inherited === true) {
      return events.slice(i + 1);
    }
  }
  return events;
}

let lineageEventSeq = 0;

function nextLineageEventId(prefix) {
  lineageEventSeq = (lineageEventSeq + 1) % 1_000_000_000;
  return `${prefix}_${Date.now()}_${lineageEventSeq}`;
}

class SessionLineageTracker {
  constructor(maxEntries = 256) {
    this.maxEntries = maxEntries;
    /** sessionId -> node */
    this.nodes = new Map();
  }

  #ensureNode(sessionOrId, headerHint = null) {
    const isObj = sessionOrId && typeof sessionOrId === 'object';
    const header = isObj ? sessionOrId.header : headerHint;
    const id = isObj ? header?.id : String(sessionOrId || '');
    if (!id) return null;

    const rawTitle = (isObj && typeof sessionOrId.title === 'string' ? sessionOrId.title.trim() : '')
      || (typeof header?.title === 'string' ? header.title.trim() : '');
    const originHint = header?.origin || 'main';
    const sideHint = originHint === 'subagent' && SIDECHAT_TITLE_PREFIX_RE.test(rawTitle);

    let node = this.nodes.get(id);
    if (!node) {
      if (this.nodes.size >= this.maxEntries) {
        const oldestKey = this.nodes.keys().next().value;
        if (oldestKey) this.nodes.delete(oldestKey);
      }
      node = {
        id,
        origin: originHint,
        isSidechat: sideHint,
        parentSession: header?.parentSession || '',
        agentPreset: header?.agentPreset || '',
        delegationDepth: Number(header?.delegationDepth) || 0,
        cwd: header?.cwd || '',
        title: sideHint ? stripSidechatPrefix(rawTitle) : rawTitle,
        isTurnActive: false,
        turnCount: 0,
        lastEndReason: '',
        recentTools: [],
        lastHandoff: null,
        events: [],
        createdAt: header?.createdAt || new Date().toISOString(),
        updatedAt: header?.createdAt || new Date().toISOString(),
      };
      this.nodes.set(id, node);
    } else if (header || rawTitle) {
      if (header?.origin) node.origin = header.origin;
      if (header?.parentSession) node.parentSession = header.parentSession;
      if (header?.agentPreset) node.agentPreset = header.agentPreset;
      if (header?.delegationDepth !== undefined) node.delegationDepth = Number(header.delegationDepth) || 0;
      if (header?.cwd) node.cwd = header.cwd;
      if (node.origin === 'subagent' && SIDECHAT_TITLE_PREFIX_RE.test(rawTitle)) {
        node.isSidechat = true;
      }
      if (rawTitle) {
        const cleanTitle = node.isSidechat ? stripSidechatPrefix(rawTitle) : rawTitle;
        if (cleanTitle || !node.title) node.title = cleanTitle;
      }
    }
    return node;
  }

  #pushRootEvent(rootId, entry) {
    const root = this.#ensureNode(rootId);
    if (!root) return;
    root.events = [entry, ...root.events.filter(e => e.id !== entry.id)].slice(0, 18);
  }

  #hasSidechatAncestor(node, sessionsService = null) {
    let cur = node;
    const visited = new Set();
    for (let depth = 0; depth < 8 && cur && !visited.has(cur.id); depth += 1) {
      visited.add(cur.id);
      if (cur.isSidechat) return true;
      if (cur.origin !== 'subagent' || !cur.parentSession) return false;
      const liveParent = sessionsService?.get?.(cur.parentSession);
      cur = liveParent ? this.#ensureNode(liveParent) : this.nodes.get(cur.parentSession);
    }
    return false;
  }

  resolveRootSessionId(sessionId, sessionsService = null) {
    let curId = sessionId;
    const visited = new Set();
    for (let depth = 0; depth < 8 && curId && !visited.has(curId); depth += 1) {
      visited.add(curId);
      const liveSession = sessionsService?.get?.(curId);
      const node = liveSession ? this.#ensureNode(liveSession) : this.nodes.get(curId);
      if (!node || node.origin !== 'subagent' || !node.parentSession) {
        return curId;
      }
      curId = node.parentSession;
    }
    return curId || sessionId;
  }

  observe(session, event, sessionsService = null) {
    const node = this.#ensureNode(session);
    if (!node || !event || typeof event.type !== 'string') {
      return { rootSessionId: '', shouldPublish: false };
    }
    const nowIso = new Date().toISOString();
    node.updatedAt = nowIso;
    const rootSessionId = this.resolveRootSessionId(node.id, sessionsService);
    const isSub = node.origin === 'subagent';

    if (isSub && !node.isSidechat && detectSidechatEvents([event])) {
      node.isSidechat = true;
      node.title = stripSidechatPrefix(node.title);
      return { rootSessionId, shouldPublish: true };
    }

    if (event.type === 'session/title') {
      const rawNext = typeof event.data?.title === 'string' ? event.data.title.trim() : '';
      const wasSide = Boolean(node.isSidechat);
      if (isSub && SIDECHAT_TITLE_PREFIX_RE.test(rawNext)) {
        node.isSidechat = true;
      }
      const nextTitle = node.isSidechat ? stripSidechatPrefix(rawNext) : rawNext;
      if ((rawNext && nextTitle !== node.title) || wasSide !== Boolean(node.isSidechat)) {
        node.title = nextTitle;
        return { rootSessionId, shouldPublish: true };
      }
      return { rootSessionId, shouldPublish: false };
    }

    if (event.type === 'turn/start') {
      node.isTurnActive = true;
      node.turnCount = Number.isSafeInteger(event.data?.turn) ? event.data.turn : node.turnCount + 1;
      if (isSub && rootSessionId) {
        if (node.isSidechat) {
          const label = node.title || node.id.slice(0, 8);
          this.#pushRootEvent(rootSessionId, {
            id: nextLineageEventId(`side_start_${node.id}_${node.turnCount}`),
            kind: 'sidechat-start',
            unit: 'sidechat',
            sidechatId: node.id,
            text: `侧边对话「${label}」开始回复（第 ${node.turnCount} 轮）`,
            createdAt: nowIso,
          });
        } else {
          const label = node.title || node.agentPreset || node.id.slice(0, 8);
          this.#pushRootEvent(rootSessionId, {
            id: nextLineageEventId(`sub_start_${node.id}_${node.turnCount}`),
            kind: 'subagent-start',
            unit: 'subagent',
            subagentId: node.id,
            preset: node.agentPreset || 'subagent',
            text: `派生子代理「${label}」开始执行（第 ${node.turnCount} 轮）`,
            createdAt: nowIso,
          });
        }
      }
      return { rootSessionId, shouldPublish: true };
    }

    if (event.type === 'turn/end') {
      node.isTurnActive = false;
      node.lastEndReason = event.data?.reason?.kind || 'normal';
      if (isSub && rootSessionId) {
        const abnormal = ['error', 'blocked', 'max-tokens', 'aborted'].includes(node.lastEndReason);
        if (node.isSidechat) {
          const label = node.title || node.id.slice(0, 8);
          this.#pushRootEvent(rootSessionId, {
            id: nextLineageEventId(`side_end_${node.id}_${node.turnCount}`),
            kind: abnormal ? 'sidechat-error' : 'sidechat-end',
            unit: 'sidechat',
            sidechatId: node.id,
            text: abnormal
              ? `侧边对话「${label}」回合中止（${node.lastEndReason}）`
              : `侧边对话「${label}」完成第 ${node.turnCount || 1} 轮回复`,
            createdAt: nowIso,
          });
        } else {
          const label = node.title || node.agentPreset || node.id.slice(0, 8);
          this.#pushRootEvent(rootSessionId, {
            id: nextLineageEventId(`sub_end_${node.id}_${node.turnCount}`),
            kind: abnormal ? 'subagent-error' : 'subagent-end',
            unit: 'subagent',
            subagentId: node.id,
            preset: node.agentPreset || 'subagent',
            text: abnormal
              ? `子代理「${label}」回合中止（${node.lastEndReason}）`
              : `子代理「${label}」完成第 ${node.turnCount || 1} 轮任务`,
            createdAt: nowIso,
          });
        }
      }
      return { rootSessionId, shouldPublish: true };
    }

    if (event.type === 'plan/mode') {
      return { rootSessionId, shouldPublish: true };
    }

    if (event.type === 'tool/call') {
      const toolName = String(event.data?.name || event.data?.toolName || '').trim();
      if (toolName) {
        node.recentTools = [...node.recentTools.filter(t => t !== toolName), toolName].slice(-5);
      }
      const isGateTool = detectGateToolInEvent(event) !== null;
      return { rootSessionId, shouldPublish: isGateTool };
    }

    return { rootSessionId, shouldPublish: false };
  }

  recordHandoff(sessionId, { debateId = '', topic = '', delivered = false, mode = '' } = {}) {
    if (!sessionId) return;
    const nowIso = new Date().toISOString();
    const node = this.#ensureNode(sessionId);
    if (!node) return;
    node.lastHandoff = { debateId, topic, delivered, mode, at: nowIso };
    node.updatedAt = nowIso;
    this.#pushRootEvent(sessionId, {
      id: nextLineageEventId(`handoff_${debateId || 'latest'}`),
      kind: 'handoff',
      unit: 'handoff',
      debateId,
      text: delivered
        ? `群聊「${topic || debateId || '当前讨论'}」结论已移交主对话执行`
        : `群聊「${topic || debateId || '当前讨论'}」尝试移交主对话（未送达：${mode || 'busy'}）`,
      createdAt: nowIso,
    });
  }

  #hydrateFromLiveSession(node, liveSession) {
    if (!node || !liveSession) return;
    const events = typeof liveSession.snapshotEvents === 'function' ? liveSession.snapshotEvents() : [];
    if (events.length > 0) {
      if (node.origin === 'subagent' && !node.isSidechat && detectSidechatEvents(events)) {
        node.isSidechat = true;
        node.title = stripSidechatPrefix(node.title);
      }
      const ownEvents = node.isSidechat ? sliceSidechatOwnEvents(events) : events;
      const summary = summarizeMainSessionEvents(ownEvents);
      node.isTurnActive = summary.isTurnActive;
      node.turnCount = summary.turnCount > 0 ? summary.turnCount : (node.isSidechat ? 0 : node.turnCount);
      if (summary.recentTools?.length > 0) node.recentTools = summary.recentTools.slice(-5);
      if (!node.title) {
        const evTitle = extractTitleFromEvents(ownEvents);
        if (evTitle) {
          if (node.origin === 'subagent' && SIDECHAT_TITLE_PREFIX_RE.test(evTitle)) {
            node.isSidechat = true;
          }
          node.title = node.isSidechat ? stripSidechatPrefix(evTitle) : evTitle;
        }
      }
    }
  }

  #scanLiveSubagents(rootSessionId, sessionsService) {
    if (!sessionsService) return;
    try {
      let candidates = null;
      if (typeof sessionsService.values === 'function') {
        candidates = sessionsService.values();
      } else if (typeof sessionsService.list === 'function') {
        candidates = sessionsService.list();
      } else if (sessionsService instanceof Map) {
        candidates = sessionsService.values();
      }
      if (!candidates || typeof candidates[Symbol.iterator] !== 'function') return;
      for (const item of candidates) {
        const sess = Array.isArray(item) ? item[1] : item;
        if (sess?.header?.origin !== 'subagent' || !sess?.header?.id) continue;
        const node = this.#ensureNode(sess);
        if (this.resolveRootSessionId(node.id, sessionsService) === rootSessionId) {
          this.#hydrateFromLiveSession(node, sess);
        }
      }
    } catch {
      // Optional iterator surface varies across DSH versions.
    }
  }

  getSnapshot(sessionId, { ctx, debateEngine } = {}) {
    if (!sessionId) {
      return { main: null, sidechats: [], subagents: [], events: [] };
    }
    const sessionsService = readService(ctx, 'sessions');
    const liveMain = sessionsService?.get?.(sessionId);
    const mainNode = this.#ensureNode(liveMain || sessionId);
    if (liveMain) {
      this.#hydrateFromLiveSession(mainNode, liveMain);
    }
    this.#scanLiveSubagents(sessionId, sessionsService);

    const projections = readService(ctx, 'sessionProjections');
    const projPlanActive = liveMain
      ? Boolean(projections?.snapshot?.(liveMain, ['plan'])?.values?.plan?.active)
      : false;
    const gate = debateEngine?.getTurnGateState?.(sessionId) || {
      askedUser: false,
      exitedPlan: false,
      planActive: false,
      botPending: false,
    };

    const sidechats = [];
    const subagents = [];
    for (const node of this.nodes.values()) {
      if (node.origin !== 'subagent' || node.id === sessionId) continue;
      if (this.resolveRootSessionId(node.id, sessionsService) !== sessionId) continue;
      const liveSub = sessionsService?.get?.(node.id);
      if (liveSub) this.#hydrateFromLiveSession(node, liveSub);

      const serialized = {
        id: node.id,
        parentSession: node.parentSession,
        agentPreset: node.agentPreset || 'subagent',
        delegationDepth: node.delegationDepth || 1,
        title: node.title || '',
        isTurnActive: Boolean(node.isTurnActive),
        turnCount: node.turnCount || 0,
        lastEndReason: node.lastEndReason || '',
        recentTools: node.recentTools || [],
        updatedAt: node.updatedAt,
      };
      if (node.isSidechat) {
        sidechats.push(serialized);
      } else if (!this.#hasSidechatAncestor(node, sessionsService)) {
        subagents.push(serialized);
      }
    }
    const byActivityAndTime = (a, b) => {
      if (a.isTurnActive !== b.isTurnActive) return a.isTurnActive ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    };
    sidechats.sort(byActivityAndTime);
    subagents.sort(byActivityAndTime);

    return {
      main: {
        id: sessionId,
        title: mainNode?.title || '',
        isTurnActive: Boolean(mainNode?.isTurnActive),
        turnCount: mainNode?.turnCount || 0,
        lastEndReason: mainNode?.lastEndReason || '',
        recentTools: mainNode?.recentTools || [],
        askedUser: Boolean(gate.askedUser),
        exitedPlan: Boolean(gate.exitedPlan),
        planActive: Boolean(projPlanActive || gate.planActive),
        botPending: Boolean(gate.botPending),
        lastHandoff: mainNode?.lastHandoff || null,
        updatedAt: mainNode?.updatedAt || null,
      },
      sidechats: sidechats.slice(0, 12),
      subagents: subagents.slice(0, 12),
      events: (mainNode?.events || []).slice(0, 15),
    };
  }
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

export function createHostRuntime(ctx, { globalDir, readDefaultStepAuditInterval } = {}) {
  const sseHub = new LiveSseHub();
  const lineageTracker = new SessionLineageTracker();

  const resolveSessionCwd = async (sessionId) => {
    const resolved = await sharedResolveSessionCwd(ctx, sessionId);
    return resolved || '';
  };

  const resolveSessionAgent = async (sessionId) => {
    try {
      return await sharedResolveSessionAgent(ctx, sessionId);
    } catch {
      return null;
    }
  };

  const snapshotSessionDeliveryAnchor = (sessionId) => {
    if (!sessionId) return { isTurnActive: false, turnBefore: 0, anchorMessageId: '' };
    const events = readService(ctx, 'sessions')?.get?.(sessionId)?.snapshotEvents?.() ?? [];
    const summary = summarizeMainSessionEvents(events);
    let anchorMessageId = '';
    let latestExplicitTurn = 0;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!latestExplicitTurn && ev?.type === 'turn/start' && Number.isSafeInteger(ev.data?.turn) && ev.data.turn > 0) {
        latestExplicitTurn = ev.data.turn;
      }
      if (!anchorMessageId && (ev?.type === 'assistant/message' || ev?.type === 'user/message')) {
        const mid = ev.data?.id ?? ev.data?.messageId ?? ev.data?.message?.id;
        if (typeof mid === 'string' && mid.trim()) {
          anchorMessageId = mid.trim();
        }
      }
      if (latestExplicitTurn && anchorMessageId) break;
    }
    return {
      isTurnActive: Boolean(summary.isTurnActive),
      turnBefore: latestExplicitTurn || summary.turnCount || 0,
      anchorMessageId,
    };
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
    const anchor = snapshotSessionDeliveryAnchor(sessionId);
    if (anchor.isTurnActive) {
      if (!allowInjectWhenBusy) {
        return { delivered: false, mode: 'busy-skipped' };
      }
      if (typeof agent.inject === 'function') {
        const quietMsg = await buildSessionDeliveryMessage(cleanText, { wake: false });
        agent.inject(quietMsg);
        return {
          delivered: true,
          mode: 'inject',
          messageId: quietMsg?.id || '',
          anchorMessageId: anchor.anchorMessageId,
          turnBefore: anchor.turnBefore,
        };
      }
      if (typeof agent.followup === 'function') {
        const followMsg = await buildSessionDeliveryMessage(cleanText, { wake: true });
        agent.followup(followMsg);
        return {
          delivered: true,
          mode: 'followup',
          messageId: followMsg?.id || '',
          anchorMessageId: anchor.anchorMessageId,
          turnBefore: anchor.turnBefore,
        };
      }
      return { delivered: false, mode: 'busy-unsupported' };
    }

    const wakeMsg = await buildSessionDeliveryMessage(cleanText, { wake: true });
    if (typeof agent.steer === 'function') {
      agent.steer(wakeMsg);
      return {
        delivered: true,
        mode: 'steer',
        messageId: wakeMsg?.id || '',
        anchorMessageId: anchor.anchorMessageId,
        turnBefore: anchor.turnBefore,
      };
    }
    if (typeof agent.followup === 'function') {
      agent.followup(wakeMsg);
      return {
        delivered: true,
        mode: 'followup',
        messageId: wakeMsg?.id || '',
        anchorMessageId: anchor.anchorMessageId,
        turnBefore: anchor.turnBefore,
      };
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
      const delivery = await deliverMessageToSession(record.sessionId, prompt, { allowInjectWhenBusy: true });
      return {
        ...delivery,
        header,
        excerpt: msgBody.slice(0, 120),
        deliveredAt: new Date().toISOString(),
      };
    },
  });

  // Best-effort startup scan of already-open main sessions so timer patrols re-arm immediately on Host boot.
  try {
    const sessionsSvc = readService(ctx, 'sessions');
    const iter = typeof sessionsSvc?.values === 'function'
      ? sessionsSvc.values()
      : (typeof sessionsSvc?.list === 'function' ? sessionsSvc.list() : null);
    if (iter && typeof iter[Symbol.iterator] === 'function') {
      for (const item of iter) {
        const sess = Array.isArray(item) ? item[1] : item;
        if (sess?.header?.origin === 'subagent') continue;
        const sid = sess?.header?.id;
        const scwd = sess?.header?.cwd;
        if (scwd) {
          void debateEngine.rehydrateWorkspacePatrols(scwd, sid).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore optional startup scan failure.
  }

  const supervisorEngine = new SupervisorEngine({
    ctx,
    globalDir,
    readDefaultStepAuditInterval,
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
    lineageTracker.recordHandoff(sessionId, {
      debateId: debate?.id || debateId || '',
      topic: debate?.topic || '',
      delivered: delivery.delivered,
      mode: delivery.mode,
    });
    if (sessionId) {
      sseHub.publish(sessionId, {
        type: 'orchestration/session',
        sessionOrchestration: lineageTracker.getSnapshot(sessionId, { ctx, debateEngine }),
      });
    }

    return { ok: true, delivered: delivery.delivered, mode: delivery.mode, prompt };
  };

  return {
    sseHub,
    lineageTracker,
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

  const runtime = createHostRuntime(ctx, { readDefaultStepAuditInterval: () => getCfg().defaultStepAuditInterval });
  const {
    sseHub,
    lineageTracker,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
  } = runtime;

  // 1. Global session event listener for Execution Supervisor, Auto-Advance Bot & Lineage Tracker.
  if (typeof ctx.on === 'function') {
    const offEvent = ctx.on('session/event', (session, event) => {
      const cfg = getCfg();
      const observed = lineageTracker.observe(session, event, readService(ctx, 'sessions'));
      if (cfg.enableSupervisor) {
        void supervisorEngine.handleSessionEvent(session, event).catch(() => {});
      }
      if (cfg.enableDebate) {
        debateEngine.observeSessionEvent(session, event, {
          isPlanMode: () => {
            const projections = readService(ctx, 'sessionProjections');
            const snap = projections?.snapshot?.(session, ['plan']);
            return Boolean(snap?.values?.plan?.active);
          },
        });
      }
      if (observed.shouldPublish && observed.rootSessionId) {
        sseHub.publish(observed.rootSessionId, {
          type: 'orchestration/session',
          sessionOrchestration: lineageTracker.getSnapshot(observed.rootSessionId, { ctx, debateEngine }),
        });
      }
    }, { global: true });

    if (typeof ctx.effect === 'function' && typeof offEvent === 'function') {
      ctx.effect(() => () => {
        offEvent();
        debateEngine.disposeAll();
        supervisorEngine.disposeAll();
        lineageTracker.nodes.clear();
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
            text: `已携带最新代码改动、测试记录与运行日志拉回群组 [${debateId}] 启动二轮会诊（请在右侧“更好的自动化”面板查看实时流）。`,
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
      description: '开启/关闭独立 Agent 执行督导，或立即检查代码改动与保护规则',
      input: { hint: '[on | off | audit | <自定义本轮目标>]' },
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
          text: `独立执行督导已开启（本轮目标：${contract?.objective || '默认监督规则'}）。使用 /supervise audit 可立即巡检，/supervise off 关闭。`,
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
  ctx.inject(['webServer', 'connection', 'sessions'], (webScope) => {
    const disposeRpc = webScope.webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });

        try {
          const body = await readJsonBody(req);
          const { action, sessionId = '' } = body;
          const cfg = getCfg();
          const settingsOptions = { defaultStepAuditInterval: cfg.defaultStepAuditInterval };
          const cwd = sessionId ? await resolveSessionCwd(sessionId) : '';

          if (action === 'capsule-state') {
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId);
            }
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
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration: lineageTracker.getSnapshot(sessionId, { ctx: webScope, debateEngine }),
            });
          }

          if (action === 'overview') {
            const settings = await readGlobalSettings(settingsOptions);
            const [catalog, activeDebate, recentDebates, activeContract, recentAudits, ledgerEntries] = await Promise.all([
              listAvailableCatalog(webScope, sessionId),
              debateEngine.getSessionDebateSnapshot(cwd, sessionId, body.debateId || ''),
              cwd ? listDebateRecords(cwd, 15) : [],
              cwd ? readActiveContract(cwd) : null,
              cwd && sessionId ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
            ]);
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }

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
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration: lineageTracker.getSnapshot(sessionId, { ctx: webScope, debateEngine }),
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
            }, settingsOptions);
            return sendJson(res, 200, {
              ok: true,
              settings: saved,
              roles: getEffectiveRoles(saved),
            });
          }

          if (action === 'role-add') {
            const current = await readGlobalSettings(settingsOptions);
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
            }, settingsOptions);
            return sendJson(res, 200, { ok: true, settings: saved, roles: getEffectiveRoles(saved) });
          }

          if (action === 'role-remove') {
            const roleId = String(body.roleId ?? '').trim();
            const current = await readGlobalSettings(settingsOptions);
            const nextBindings = { ...current.roleBindings };
            delete nextBindings[roleId];
            const saved = await saveGlobalSettings({
              customRoles: current.customRoles.filter(r => r.id !== roleId),
              roleBindings: nextBindings,
            }, settingsOptions);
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
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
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
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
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
              recentDebates: summarizeDebateList(out.recentDebates, debateEngine),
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
              const recentDebates = cwd ? await listDebateRecords(cwd, 15) : [];
              return sendJson(res, 200, {
                ok: true,
                applied: true,
                activeDebate,
                recentDebates: summarizeDebateList(recentDebates, debateEngine),
              });
            }
            let applied = false;
            if (op === 'pause') applied = debateEngine.pause(debateId);
            else if (op === 'resume') applied = debateEngine.resume(debateId);
            else if (op === 'converge') applied = debateEngine.convergeNow(debateId);
            else if (op === 'abort') applied = debateEngine.abort(debateId);
            const [activeDebate, recentDebates] = await Promise.all([
              debateEngine.getSessionDebateSnapshot(cwd, sessionId, debateId),
              cwd ? listDebateRecords(cwd, 15) : [],
            ]);
            return sendJson(res, 200, {
              ok: true,
              applied,
              activeDebate,
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
            });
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
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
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
