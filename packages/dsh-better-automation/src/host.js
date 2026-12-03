import z from '@deepseek-ai/schemastery';
import {
  checkAdmission,
  detectGateToolInEvent,
  readJsonBody,
  readService,
  readVolatile,
  resolveSessionAgent as sharedResolveSessionAgent,
  sendJson,
} from '@local/dsh-better-shared/host';
import {
  buildHandoffExecutionPrompt,
  DebateEngine,
} from './debate-engine.js';
import { summarizeMainSessionEvents } from './evidence.js';
import { CHECKPOINT_KIND, findCheckpointInsertion } from './checkpoint.js';
import { makeAutomationStartTool, startAutomation } from './automation-start.js';
import {
  buildSessionDeliveryMessage,
  getCachedCatalogSnapshot,
  listAvailableCatalog,
} from './model-router.js';
import {
  summarizeDebateList,
  summarizeDebateRecord,
} from './record-summary.js';
import {
  DEBATE_TEMPLATES,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  sanitizeCustomRoleId,
} from './roles-presets.js';
import {
  computeWorkspaceKey,
  detectSidechatEvents,
  discoverColdSubtreeSessions,
  extractTitleFromEvents,
  listCandidateMainSessions,
  readSessionEventsWithColdFallback,
  resolveSessionCwdWithColdFallback,
  resolveWorkspaceMeta,
  SIDECHAT_TITLE_PREFIX_RE,
  stripSidechatPrefix,
} from './session-bridge.js';
import {
  consumePendingHandoffsForSession,
  DEFAULT_SUPERVISOR_SETTINGS,
  doesRecordInvolveSession,
  enqueuePendingHandoff,
  isMultiSessionConvergedRecord,
  listDebateRecords,
  listSessionDebateRecords,
  mayHavePendingHandoffs,
  readActiveContract,
  readAuditRecords,
  readConvergedDebateMirror,
  readDebateRecord,
  readGlobalSettings,
  readLedgerEntries,
  readPendingHandoffs,
  removePendingHandoff,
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
  detectSidechatEvents,
  getEffectiveRoles,
  RESEARCH_GUARDRAILS,
  stripSidechatPrefix,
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
    const parentHint = String(header?.parentSession ?? header?.parentSessionId ?? header?.parentId ?? '').trim();
    const originHint = header?.origin || (parentHint ? 'subagent' : 'main');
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
        parentSession: parentHint,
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
      else if (parentHint) node.origin = 'subagent';
      if (parentHint) node.parentSession = parentHint;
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
            parentSession: node.parentSession || rootSessionId,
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
            parentSession: node.parentSession || rootSessionId,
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
            parentSession: node.parentSession || rootSessionId,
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
            parentSession: node.parentSession || rootSessionId,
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
      } else if (typeof sessionsService.entries === 'function') {
        candidates = sessionsService.entries();
      } else if (typeof sessionsService[Symbol.iterator] === 'function') {
        candidates = sessionsService;
      }
      if (!candidates || typeof candidates[Symbol.iterator] !== 'function') return;
      const hydrated = new Set();
      for (const item of candidates) {
        const sess = Array.isArray(item) ? item[1] : item;
        const h = sess?.header;
        if (!h?.id) continue;
        const isSub = h.origin === 'subagent' || Boolean(h.parentSession || h.parentSessionId || h.parentId);
        if (!isSub) continue;
        const node = this.#ensureNode(sess);
        if (this.resolveRootSessionId(node.id, sessionsService) === rootSessionId) {
          this.#hydrateFromLiveSession(node, sess);
          hydrated.add(node.id);
        }
      }
      return hydrated;
    } catch {
      // Optional iterator surface varies across DSH versions.
      return new Set();
    }
  }

  ingestSubtreeDescriptors(descriptors = []) {
    if (!Array.isArray(descriptors)) return;
    for (const desc of descriptors) {
      if (!desc || typeof desc !== 'object') continue;
      const id = String(desc.id ?? '').trim();
      const parentSession = String(desc.parentSession ?? desc.parentId ?? '').trim();
      if (!id || !parentSession || id === parentSession) continue;
      const rawTitle = String(desc.title ?? '').trim();
      const isSidechat = Boolean(desc.isSidechat || SIDECHAT_TITLE_PREFIX_RE.test(rawTitle));
      const hintedTitle = isSidechat && !SIDECHAT_TITLE_PREFIX_RE.test(rawTitle) && rawTitle
        ? `Side: ${rawTitle}`
        : rawTitle;
      const node = this.#ensureNode(id, {
        id,
        origin: 'subagent',
        parentSession,
        agentPreset: desc.agentPreset || (isSidechat ? 'sidechat' : 'subagent'),
        delegationDepth: Number(desc.delegationDepth) || 1,
        cwd: typeof desc.cwd === 'string' ? desc.cwd : '',
        title: hintedTitle,
        createdAt: desc.createdAt || undefined,
      });
      if (!node) continue;
      if (isSidechat) {
        node.isSidechat = true;
        node.title = stripSidechatPrefix(node.title || rawTitle);
      }
      if (!node.isTurnActive && desc.isTurnActive) {
        node.isTurnActive = true;
      }
      const tc = Number(desc.turnCount) || 0;
      if (tc > (node.turnCount || 0)) node.turnCount = tc;
      if (!node.lastEndReason && typeof desc.lastEndReason === 'string' && desc.lastEndReason) {
        node.lastEndReason = desc.lastEndReason;
      }
      if ((!node.recentTools || node.recentTools.length === 0) && Array.isArray(desc.recentTools) && desc.recentTools.length > 0) {
        node.recentTools = desc.recentTools.slice(-5);
      }
    }
  }

  getCompanionSubtree(rootId, sessionsService = null) {
    if (!rootId) return { node: null, sidechats: [], subagents: [] };
    const liveRoot = sessionsService?.get?.(rootId);
    const rootNode = this.#ensureNode(liveRoot || rootId);
    if (liveRoot) {
      this.#hydrateFromLiveSession(rootNode, liveRoot);
    }
    const hydratedSubagents = this.#scanLiveSubagents(rootId, sessionsService) || new Set();

    const sidechats = [];
    const subagents = [];
    for (const node of this.nodes.values()) {
      if (node.origin !== 'subagent' || node.id === rootId) continue;
      if (this.resolveRootSessionId(node.id, sessionsService) !== rootId) continue;
      if (!hydratedSubagents.has(node.id)) {
        const liveSub = sessionsService?.get?.(node.id);
        if (liveSub) this.#hydrateFromLiveSession(node, liveSub);
      }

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
      node: rootNode,
      sidechats: sidechats.slice(0, 12),
      subagents: subagents.slice(0, 12),
    };
  }

  getSnapshot(sessionId, { ctx, debateEngine, peerMains = null, canonicalMainSessions = null } = {}) {
    if (!sessionId) {
      return { main: null, sidechats: [], subagents: [], peerMains: [], canonicalMainSessions: [], events: [] };
    }
    const sessionsService = readService(ctx, 'sessions');
    const liveMain = sessionsService?.get?.(sessionId);
    const { node: mainNode, sidechats, subagents } = this.getCompanionSubtree(sessionId, sessionsService);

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
    const wsMeta = resolveWorkspaceMeta(ctx, { sessionId, cwd: mainNode?.cwd || liveMain?.header?.cwd || '' });

    return {
      main: {
        id: sessionId,
        title: mainNode?.title || '',
        workspaceKey: wsMeta.workspaceKey,
        workspaceLabel: wsMeta.workspaceLabel,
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
      sidechats,
      subagents,
      peerMains: Array.isArray(peerMains) ? peerMains : [],
      canonicalMainSessions: Array.isArray(canonicalMainSessions) ? canonicalMainSessions : [],
      events: (mainNode?.events || []).slice(0, 15),
    };
  }
}

export class LiveSseHub {
  constructor() {
    /** sessionId -> Set<res> */
    this.clientsBySession = new Map();
  }

  hasSubscribers(sessionId) {
    const exact = sessionId ? this.clientsBySession.get(sessionId) : null;
    if (exact && exact.size > 0) return true;
    const wild = this.clientsBySession.get('*');
    return Boolean(wild && wild.size > 0);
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
    if (!this.hasSubscribers(sessionId)) return;
    const frame = `data: ${JSON.stringify({ sessionId, ...event })}\n\n`;
    const keys = sessionId && sessionId !== '*' ? [sessionId, '*'] : ['*'];
    for (const key of keys) {
      const set = this.clientsBySession.get(key);
      if (!set || set.size === 0) continue;
      for (const res of [...set]) {
        try {
          res.write(frame);
        } catch {
          set.delete(res);
        }
      }
      if (set.size === 0) {
        this.clientsBySession.delete(key);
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
    const resolved = await resolveSessionCwdWithColdFallback(ctx, sessionId, {
      lineageNodes: lineageTracker.nodes,
    });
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

  const deliverMessageToSession = async (sessionId, text, { allowInjectWhenBusy = false, checkpoint } = {}) => {
    const cleanText = String(text ?? '').trim();
    if (!sessionId || !cleanText) return { delivered: false, mode: 'empty' };
    const agent = await resolveSessionAgent(sessionId);
    if (!agent) return { delivered: false, mode: 'no-agent' };
    const [wakeMessage, quietMessage] = await Promise.all([
      buildSessionDeliveryMessage(cleanText, { wake: true }),
      allowInjectWhenBusy && typeof agent.inject === 'function'
        ? buildSessionDeliveryMessage(cleanText, { wake: false })
        : undefined,
    ]);
    // Read activity after async message preparation, immediately before choosing delivery.
    const anchor = snapshotSessionDeliveryAnchor(sessionId);
    if (anchor.isTurnActive && !allowInjectWhenBusy) return { delivered: false, mode: 'busy-skipped' };
    const mode = anchor.isTurnActive && quietMessage ? 'inject'
      : !anchor.isTurnActive && typeof agent.steer === 'function' ? 'steer'
      : typeof agent.followup === 'function' ? 'followup' : null;
    if (!mode) return { delivered: false, mode: anchor.isTurnActive ? 'busy-unsupported' : 'unsupported' };

    const base = mode === 'inject' ? quietMessage : wakeMessage;
    const msg = checkpoint ? { ...base, source: { ...base.source, [CHECKPOINT_KIND]: { ...checkpoint, mode } } } : base;
    agent[mode](msg);
    const session = agent.session ?? readService(ctx, 'sessions')?.get?.(sessionId);
    const inserted = checkpoint ? findCheckpointInsertion(session?.snapshotEvents?.() ?? [], msg.id) : undefined;
    return {
      delivered: true,
      mode,
      messageId: msg.id,
      eventSeq: Number.isSafeInteger(inserted?.seq) ? inserted.seq : null,
      anchorMessageId: anchor.anchorMessageId,
      turnBefore: anchor.turnBefore,
    };
  };

  const clusterRefreshTimers = new Map();
  let scheduleClusterRefresh = () => {};

  const clearClusterRefreshTimers = () => {
    for (const timer of clusterRefreshTimers.values()) {
      clearTimeout(timer);
    }
    clusterRefreshTimers.clear();
  };

  const debateEngine = new DebateEngine({
    ctx,
    globalDir,
    onEvent: (sessionId, payload) => sseHub.publish(sessionId, payload),
    onRecordStateChange: (rec) => {
      if (rec?.sessionId) scheduleClusterRefresh(rec.sessionId);
    },
    onPatrolAnomaly: async (record, decision, round) => {
      if (!record?.sessionId) return { delivered: false };
      const msgBody = String(decision?.messageToMain ?? '').trim();
      if (!msgBody) return { delivered: false };
      const isBot = record.patrol?.trigger === 'turn_end';
      const goal = record.participants?.[0]?.task || record.sharedGoal || record.topic;
      const roundNo = round || record.patrol?.runCount || 1;
      const header = isBot
        ? `[自动推进 Bot · ${roundNo ? `第 ${roundNo} 步` : '下一步'}任务安排]`
        : `[定时巡检 · ${roundNo ? `第 ${roundNo} 次巡检` : '巡检'}跟进提醒]`;
      const prompt = [
        header,
        goal ? `${isBot ? '推进目标' : '巡检目标'}：${goal}` : '',
        '',
        msgBody,
      ].filter(Boolean).join('\n');
      const delivery = await deliverMessageToSession(record.sessionId, prompt, {
        allowInjectWhenBusy: true,
        checkpoint: { debateId: record.id, kind: isBot ? 'bot' : 'patrol', round: roundNo, excerpt: msgBody.slice(0, 120) },
      });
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

  const storageOpts = globalDir ? { globalDir } : {};
  const cachedClusterBySession = new Map();
  const pendingColdDiscoverySessions = new Set();
  const flushingHandoffSessions = new Set();

  const serializeTriggerRecord = (r, targetSid) => {
    const isBot = r.patrol.trigger === 'turn_end';
    const running = Boolean(debateEngine.activeRuns.has(r.id) && r.phase !== 'paused');
    return {
      id: r.id,
      sessionId: r.sessionId || targetSid,
      kind: isBot ? 'bot' : 'patrol',
      isBot,
      topic: r.topic || '',
      title: r.topic || '',
      enabled: Boolean(r.patrol.enabled),
      patrolEnabled: Boolean(r.patrol.enabled),
      running,
      runCount: r.patrol.runCount || 0,
      patrolRunCount: r.patrol.runCount || 0,
      maxRuns: r.patrol.maxRuns || 0,
      patrolMaxRuns: r.patrol.maxRuns || 0,
      intervalMinutes: r.patrol.intervalMinutes || 60,
      nextRunAt: r.patrol.nextRunAt || null,
      lastVerdict: r.patrol.lastVerdict || null,
      targetChannel: r.patrol.targetChannel || 'main',
      targetDebateId: r.patrol.targetDebateId || '',
    };
  };

  const refreshUnitLiveState = (unit, sessionsService) => {
    const sub = lineageTracker.getCompanionSubtree(unit.id, sessionsService);
    const memSup = supervisorEngine.getSessionStatus(unit.id);
    const prevSup = unit.companions?.supervise || {};
    const prevTriggers = Array.isArray(unit.companions?.triggers) ? unit.companions.triggers : [];
    const triggerMap = new Map(prevTriggers.map(tr => [tr.id, tr]));
    for (const rec of debateEngine.patrolRecords.values()) {
      if (!rec?.patrol || rec.sessionId !== unit.id) continue;
      triggerMap.set(rec.id, serializeTriggerRecord(rec, unit.id));
    }
    const refreshedTriggers = [...triggerMap.values()].slice(0, 10);
    const prevGroups = Array.isArray(unit.companions?.groups) ? unit.companions.groups : [];
    const groupMap = new Map(prevGroups.map(g => [g.id, g]));
    for (const run of debateEngine.activeRuns.values()) {
      const r = run?.record;
      if (!r?.id || r.patrol || isMultiSessionConvergedRecord(r)) continue;
      if (r.sessionId === unit.id) {
        groupMap.set(r.id, summarizeDebateRecord(r, { debateEngine, prevItem: groupMap.get(r.id) }));
      }
    }
    const refreshedGroups = [...groupMap.values()].map((g) => {
      const liveRun = debateEngine.activeRuns.get(g.id)?.record;
      return liveRun ? summarizeDebateRecord(liveRun, { debateEngine, prevItem: g }) : g;
    });
    return {
      ...unit,
      isTurnActive: Boolean(sub.node?.isTurnActive ?? unit.isTurnActive),
      turnCount: sub.node?.turnCount || unit.turnCount || 0,
      recentTools: (sub.node?.recentTools?.length ? sub.node.recentTools : unit.recentTools) || [],
      companions: {
        ...(unit.companions || {}),
        triggers: refreshedTriggers,
        sidechats: sub.sidechats,
        subagents: sub.subagents,
        groups: refreshedGroups,
        supervise: {
          ...prevSup,
          ...memSup,
          lastVerdict: memSup.lastVerdict && memSup.lastVerdict !== 'IDLE'
            ? memSup.lastVerdict
            : (prevSup.lastVerdict || 'IDLE'),
          contractObjective: prevSup.contractObjective || '',
          sourceDebateId: prevSup.sourceDebateId || '',
        },
      },
    };
  };

  const getSyncSessionOrchestration = (sessionId, scope = ctx) => {
    const cachedCanonical = cachedClusterBySession.get(sessionId) || [];
    const sessionsService = readService(scope, 'sessions');
    const refreshedCanonical = cachedCanonical.map(u => refreshUnitLiveState(u, sessionsService));
    const refreshedPeers = refreshedCanonical.filter(u => !u.isCurrent);
    return lineageTracker.getSnapshot(sessionId, {
      ctx: scope,
      debateEngine,
      peerMains: refreshedPeers,
      canonicalMainSessions: refreshedCanonical,
    });
  };

  const buildSessionOrchestration = async (sessionId, {
    cwd = '',
    recentDebates = null,
    clientHints = [],
    clientCompanionHints = [],
    webScope = ctx,
    skipColdDiscovery = false,
  } = {}) => {
    if (!sessionId) {
      return { main: null, sidechats: [], subagents: [], peerMains: [], canonicalMainSessions: [], events: [] };
    }
    const scope = webScope || ctx;
    if (Array.isArray(clientCompanionHints) && clientCompanionHints.length > 0) {
      lineageTracker.ingestSubtreeDescriptors(clientCompanionHints);
    }
    const resolvedCwd = cwd || (await resolveSessionCwdWithColdFallback(scope, sessionId, {
      lineageNodes: lineageTracker.nodes,
      clientHints,
    }));
    const mainWsMeta = resolveWorkspaceMeta(scope, { sessionId, cwd: resolvedCwd });
    const debates = Array.isArray(recentDebates)
      ? recentDebates
      : await listSessionDebateRecords(resolvedCwd, sessionId, { limit: 15, ...storageOpts });

    /** targetSessionId -> { linkedDebateIds: Set, seatHints: object, receipt: object } */
    const sessionBuckets = new Map();
    const upsertSessionBucket = (targetSid, debateRec) => {
      if (!targetSid) return;
      let bucket = sessionBuckets.get(targetSid);
      if (!bucket) {
        bucket = { linkedDebateIds: new Set(), seatHints: null, receipt: null };
        sessionBuckets.set(targetSid, bucket);
      }
      if (debateRec?.id) bucket.linkedDebateIds.add(debateRec.id);
      const seat = (debateRec?.participants || []).find(p => p?.linkedSessionId === targetSid);
      if (seat && !bucket.seatHints) bucket.seatHints = seat;
      const recReceipt = debateRec?.handoffReceipts?.[targetSid];
      if (recReceipt && !bucket.receipt) {
        bucket.receipt = { ...recReceipt, debateId: debateRec.id };
      }
    };

    const allCandidateDebates = [
      ...[...debateEngine.activeRuns.values()].map(r => r.record).filter(Boolean),
      ...debates,
    ];
    const seenDebateIds = new Set();
    const orderedSessionIds = [];
    const pushOrderedSid = (sid) => {
      const clean = String(sid ?? '').trim();
      if (clean && !orderedSessionIds.includes(clean)) orderedSessionIds.push(clean);
    };

    for (const d of allCandidateDebates) {
      if (!d?.id || d.patrol || seenDebateIds.has(d.id)) continue;
      seenDebateIds.add(d.id);
      if (!isMultiSessionConvergedRecord(d) || !doesRecordInvolveSession(d, sessionId)) continue;
      if (d.sessionId) pushOrderedSid(d.sessionId);
      for (const p of (d.participants || [])) {
        if (p?.linkedSessionId) pushOrderedSid(p.linkedSessionId);
      }
      for (const sid of (d.linkedSessionIds || [])) {
        pushOrderedSid(sid);
      }
      for (const sid of debateEngine.collectParticipatingSessionIds(d)) {
        pushOrderedSid(sid);
        upsertSessionBucket(sid, d);
      }
    }

    const hasConvergence = orderedSessionIds.length >= 2;
    if (!skipColdDiscovery) {
      pendingColdDiscoverySessions.delete(sessionId);
      const coldSubtree = await discoverColdSubtreeSessions(
        scope,
        hasConvergence ? orderedSessionIds : [sessionId],
        { knownIds: lineageTracker.nodes },
      ).catch(() => []);
      if (coldSubtree.length > 0) {
        lineageTracker.ingestSubtreeDescriptors(coldSubtree);
      }
    } else {
      pendingColdDiscoverySessions.add(sessionId);
    }

    const pendingItems = hasConvergence ? await readPendingHandoffs(storageOpts) : [];
    const sessionsService = readService(scope, 'sessions');
    const projections = readService(scope, 'sessionProjections');
    const peerRecordsByCwd = new Map();
    const contractByCwd = new Map();

    const readCachedWorkspaceDebates = async (unitCwd) => {
      if (!unitCwd) return [];
      const wsCacheKey = computeWorkspaceKey(unitCwd) || unitCwd;
      if (!peerRecordsByCwd.has(wsCacheKey)) {
        peerRecordsByCwd.set(wsCacheKey, await listDebateRecords(unitCwd, 60).catch(() => []));
      }
      return peerRecordsByCwd.get(wsCacheKey) || [];
    };

    const readCachedWorkspaceContract = async (unitCwd) => {
      if (!unitCwd) return null;
      const wsCacheKey = computeWorkspaceKey(unitCwd) || unitCwd;
      if (!contractByCwd.has(wsCacheKey)) {
        contractByCwd.set(wsCacheKey, await readActiveContract(unitCwd).catch(() => null));
      }
      return contractByCwd.get(wsCacheKey) || null;
    };

    const canonicalMainSessions = hasConvergence
      ? await Promise.all(orderedSessionIds.slice(0, 10).map(async (targetSid, canonicalIndex) => {
        const bucket = sessionBuckets.get(targetSid) || null;
        const [{ events, isLive, header }, rawUnitCwd] = await Promise.all([
          readSessionEventsWithColdFallback(scope, targetSid),
          targetSid === sessionId && resolvedCwd
            ? resolvedCwd
            : resolveSessionCwdWithColdFallback(scope, targetSid, {
              lineageNodes: lineageTracker.nodes,
              clientHints,
            }),
        ]);
        const unitCwd = rawUnitCwd || header?.cwd || '';
        const wsMeta = resolveWorkspaceMeta(scope, { sessionId: targetSid, cwd: unitCwd });
        const effectiveWsKey = wsMeta.workspaceKey || bucket?.seatHints?.workspaceKey || '';
        const effectiveWsLabel = (wsMeta.workspaceLabel && wsMeta.workspaceLabel !== 'workspace')
          ? wsMeta.workspaceLabel
          : (bucket?.seatHints?.workspaceLabel || wsMeta.workspaceLabel || 'workspace');
        const isSameWorkspace = Boolean(
          mainWsMeta.workspaceKey && effectiveWsKey && mainWsMeta.workspaceKey === effectiveWsKey,
        );

        const subTree = lineageTracker.getCompanionSubtree(targetSid, sessionsService);
        const evSummary = events.length > 0 ? summarizeMainSessionEvents(events) : null;
        const cleanSeatName = String(bucket?.seatHints?.sessionTitle || bucket?.seatHints?.name || '')
          .replace(/^\[[^\]]+\]\s*/, '')
          .trim();
        const title = subTree.node?.title
          || String(header?.title || '').trim()
          || (events.length > 0 ? extractTitleFromEvents(events) : '')
          || cleanSeatName
          || '';

        const [unitDebates, unitContract, unitAudits] = await Promise.all([
          readCachedWorkspaceDebates(unitCwd),
          readCachedWorkspaceContract(unitCwd),
          unitCwd ? readAuditRecords(unitCwd, targetSid, 1).catch(() => []) : [],
        ]);

        const triggerMap = new Map();
        for (const rec of debateEngine.patrolRecords.values()) {
          if (rec?.patrol && rec.sessionId === targetSid) triggerMap.set(rec.id, rec);
        }
        for (const rec of unitDebates) {
          if (!rec?.patrol || triggerMap.has(rec.id)) continue;
          if (rec.sessionId === targetSid || (!rec.sessionId && targetSid === sessionId)) {
            triggerMap.set(rec.id, rec);
          }
        }
        const sortedTriggers = [...triggerMap.values()].sort(
          (a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0),
        );
        const triggers = sortedTriggers.slice(0, 10).map(r => serializeTriggerRecord(r, targetSid));

        // Gather this participating session's own single-session group chats (`localGroups`)
        const localGroupMap = new Map();
        for (const run of debateEngine.activeRuns.values()) {
          const r = run?.record;
          if (!r?.id || r.patrol || isMultiSessionConvergedRecord(r)) continue;
          if (r.sessionId === targetSid) localGroupMap.set(r.id, r);
        }
        for (const rec of unitDebates) {
          if (!rec?.id || rec.patrol || isMultiSessionConvergedRecord(rec) || localGroupMap.has(rec.id)) continue;
          if (rec.sessionId === targetSid || (!rec.sessionId && targetSid === sessionId)) {
            localGroupMap.set(rec.id, rec);
          }
        }
        const groups = [...localGroupMap.values()]
          .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || '') || 0) - (Date.parse(a.updatedAt || a.createdAt || '') || 0))
          .slice(0, 8)
          .map(r => summarizeDebateRecord(r, { debateEngine }));

        const supMem = supervisorEngine.getSessionStatus(targetSid);
        const latestAudit = Array.isArray(unitAudits) && unitAudits.length > 0 ? unitAudits[0] : null;
        const effectiveVerdict = supMem.lastVerdict && supMem.lastVerdict !== 'IDLE'
          ? supMem.lastVerdict
          : (latestAudit?.verdict || 'IDLE');
        const supervise = {
          ...supMem,
          lastVerdict: effectiveVerdict,
          contractObjective: unitContract?.objective || '',
          sourceDebateId: unitContract?.sourceDebateId || '',
          triggeredDimensions: Array.isArray(latestAudit?.triggeredDimensions) ? latestAudit.triggeredDimensions : [],
        };

        const liveSess = sessionsService?.get?.(targetSid);
        const projPlanActive = liveSess
          ? Boolean(projections?.snapshot?.(liveSess, ['plan'])?.values?.plan?.active)
          : false;
        const gate = debateEngine.getTurnGateState(targetSid);

        const pendingHit = pendingItems.find(x => x.targetSessionId === targetSid);
        const handoffReceipt = pendingHit
          ? {
            status: 'queued',
            mode: 'pending-wake',
            pendingId: pendingHit.id,
            debateId: pendingHit.debateId,
            summary: pendingHit.summary || '',
            at: pendingHit.createdAt,
          }
          : (bucket?.receipt || null);

        return {
          id: targetSid,
          isCurrent: targetSid === sessionId,
          canonicalIndex,
          title,
          workspaceKey: effectiveWsKey,
          workspaceLabel: effectiveWsLabel,
          isSameWorkspace,
          isLive,
          isTurnActive: evSummary ? evSummary.isTurnActive : Boolean(subTree.node?.isTurnActive),
          turnCount: evSummary && evSummary.turnCount > 0 ? evSummary.turnCount : (subTree.node?.turnCount || 0),
          lastEndReason: evSummary?.lastEndReason || subTree.node?.lastEndReason || '',
          recentTools: (evSummary?.recentTools?.length ? evSummary.recentTools : subTree.node?.recentTools) || [],
          askedUser: Boolean(gate.askedUser),
          exitedPlan: Boolean(gate.exitedPlan),
          planActive: Boolean(projPlanActive || gate.planActive),
          botPending: Boolean(gate.botPending),
          linkedDebateIds: bucket ? [...bucket.linkedDebateIds] : [],
          handoffReceipt,
          updatedAt: subTree.node?.updatedAt || header?.createdAt || null,
          companions: {
            triggers,
            sidechats: subTree.sidechats,
            subagents: subTree.subagents,
            groups,
            supervise,
          },
        };
      }))
      : [];

    const peerMains = canonicalMainSessions.filter(m => !m.isCurrent);

    if (cachedClusterBySession.size >= 128 && !cachedClusterBySession.has(sessionId)) {
      const oldest = cachedClusterBySession.keys().next().value;
      if (oldest) cachedClusterBySession.delete(oldest);
    }
    cachedClusterBySession.set(sessionId, canonicalMainSessions);

    const snap = lineageTracker.getSnapshot(sessionId, {
      ctx: scope,
      debateEngine,
      peerMains,
      canonicalMainSessions,
    });
    if (snap.main) {
      if (mainWsMeta.workspaceKey) {
        snap.main.workspaceKey = mainWsMeta.workspaceKey;
        snap.main.workspaceLabel = mainWsMeta.workspaceLabel;
      }
      const selfCanonical = canonicalMainSessions.find(m => m.isCurrent);
      if (selfCanonical) {
        if (!snap.main.title && selfCanonical.title) snap.main.title = selfCanonical.title;
        if (selfCanonical.handoffReceipt) snap.main.handoffReceipt = selfCanonical.handoffReceipt;
      }
    }
    return snap;
  };

  const collectClusterSessionIds = (seedSessionId, extraSessionIds = []) => {
    const notifySet = new Set();
    if (seedSessionId) notifySet.add(seedSessionId);
    for (const sid of extraSessionIds) {
      if (sid) notifySet.add(sid);
    }
    const cached = seedSessionId ? cachedClusterBySession.get(seedSessionId) : null;
    if (Array.isArray(cached)) {
      for (const unit of cached) {
        if (unit?.id) notifySet.add(unit.id);
      }
    }
    for (const run of debateEngine.activeRuns.values()) {
      if (!run?.record || !isMultiSessionConvergedRecord(run.record)) continue;
      if (seedSessionId && doesRecordInvolveSession(run.record, seedSessionId)) {
        for (const sid of debateEngine.collectParticipatingSessionIds(run.record)) {
          notifySet.add(sid);
        }
      }
    }
    return notifySet;
  };

  const hasClusterSubscribers = (seedSessionId, extraSessionIds = []) => {
    if (sseHub.hasSubscribers(seedSessionId)) return true;
    const clusterIds = collectClusterSessionIds(seedSessionId, extraSessionIds);
    for (const sid of clusterIds) {
      if (sseHub.hasSubscribers(sid)) return true;
    }
    return false;
  };

  const publishOrchestrationCluster = async (seedSessionId, extraSessionIds = [], webScope = ctx) => {
    const notifySet = collectClusterSessionIds(seedSessionId, extraSessionIds);
    const subscribedSids = [...notifySet].filter(sid => sseHub.hasSubscribers(sid));
    if (subscribedSids.length === 0) return;
    await Promise.all(subscribedSids.map(async (sid) => {
      const orch = await buildSessionOrchestration(sid, { webScope }).catch(() => getSyncSessionOrchestration(sid, webScope));
      sseHub.publish(sid, { type: 'orchestration/session', sessionOrchestration: orch });
    }));
  };

  scheduleClusterRefresh = (seedSessionId) => {
    const sid = String(seedSessionId ?? '').trim();
    if (!sid || debateEngine.disposed) return;
    const prev = clusterRefreshTimers.get(sid);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      clusterRefreshTimers.delete(sid);
      if (debateEngine.disposed) return;
      void publishOrchestrationCluster(sid).catch(() => {});
    }, 65);
    timer.unref?.();
    clusterRefreshTimers.set(sid, timer);
  };

  const resolveDebateSnapshotAcrossCluster = async (cwd, sessionId, explicitDebateId = '') => {
    const snap = await debateEngine.getSessionDebateSnapshot(cwd, sessionId, explicitDebateId);
    if (!explicitDebateId || snap?.id === explicitDebateId) return snap;
    const cachedUnits = sessionId ? cachedClusterBySession.get(sessionId) : null;
    if (Array.isArray(cachedUnits)) {
      for (const u of cachedUnits) {
        if (!u?.id || u.id === sessionId) continue;
        const peerCwd = await resolveSessionCwd(u.id);
        if (!peerCwd) continue;
        const peerLoaded = await readDebateRecord(peerCwd, explicitDebateId);
        if (peerLoaded) return peerLoaded;
      }
    }
    return snap;
  };

  const flushPendingHandoffsForSession = async (targetSessionId) => {
    const sid = String(targetSessionId ?? '').trim();
    if (!sid || flushingHandoffSessions.has(sid)) return [];
    if (!mayHavePendingHandoffs(sid, storageOpts)) return [];
    const agent = await resolveSessionAgent(sid);
    if (!agent) return [];

    flushingHandoffSessions.add(sid);
    try {
      const allPending = await readPendingHandoffs(storageOpts);
      if (!allPending.some(it => it.targetSessionId === sid)) return [];

      const consumed = await consumePendingHandoffsForSession(sid, storageOpts);
      const flushed = [];
      for (const item of consumed) {
        const delivery = await deliverMessageToSession(sid, item.prompt, { allowInjectWhenBusy: true });
        if (!delivery.delivered && delivery.mode === 'no-agent') {
          await enqueuePendingHandoff(item, storageOpts);
          continue;
        }
        lineageTracker.recordHandoff(sid, {
          debateId: item.debateId || '',
          topic: item.topic || '',
          delivered: delivery.delivered,
          mode: delivery.mode,
        });
        if (delivery.delivered && item.debateId) {
          const targetCwd = await resolveSessionCwd(sid);
          const rec = debateEngine.activeRuns.get(item.debateId)?.record
            || (targetCwd ? await readDebateRecord(targetCwd, item.debateId) : null)
            || (await readConvergedDebateMirror(item.debateId, storageOpts));
          if (rec) {
            rec.handoffReceipts = {
              ...(rec.handoffReceipts || {}),
              [sid]: {
                status: 'delivered',
                mode: delivery.mode,
                flushedFromQueue: true,
                at: new Date().toISOString(),
              },
            };
            rec.updatedAt = new Date().toISOString();
            await debateEngine.persistRecordAcrossParticipatingWorkspaces(rec, targetCwd);
            debateEngine.emitForRecord(rec, 'debate/state', {
              debateId: rec.id,
              phase: rec.phase,
              record: rec,
            });
          }
        }
        flushed.push({ ...item, delivered: delivery.delivered, mode: delivery.mode });
      }
      if (flushed.length > 0) {
        await publishOrchestrationCluster(sid);
      }
      return flushed;
    } finally {
      flushingHandoffSessions.delete(sid);
    }
  };

  const cancelPendingHandoff = async ({
    sessionId = '',
    cwd = '',
    pendingId = '',
    targetSessionId = '',
    debateId = '',
  } = {}) => {
    const existing = await readPendingHandoffs(storageOpts);
    const matched = existing.find((x) => {
      if (pendingId && x.id === pendingId) return true;
      if (targetSessionId && debateId && x.targetSessionId === targetSessionId && x.debateId === debateId) return true;
      return false;
    });
    const removed = await removePendingHandoff({ id: pendingId, targetSessionId, debateId }, storageOpts);
    const effectiveDebateId = debateId || matched?.debateId || '';
    const effectiveTargetSid = targetSessionId || matched?.targetSessionId || '';
    const resolvedCwd = cwd || (sessionId ? await resolveSessionCwd(sessionId) : '');

    let activeDebate = null;
    if (effectiveDebateId) {
      activeDebate = debateEngine.activeRuns.get(effectiveDebateId)?.record
        || (resolvedCwd ? await readDebateRecord(resolvedCwd, effectiveDebateId) : null)
        || (await readConvergedDebateMirror(effectiveDebateId, storageOpts));
      if (activeDebate && effectiveTargetSid && activeDebate.handoffReceipts?.[effectiveTargetSid]?.status === 'queued') {
        const nextReceipts = { ...activeDebate.handoffReceipts };
        delete nextReceipts[effectiveTargetSid];
        activeDebate.handoffReceipts = nextReceipts;
        activeDebate.updatedAt = new Date().toISOString();
        await debateEngine.persistRecordAcrossParticipatingWorkspaces(activeDebate, resolvedCwd);
        debateEngine.emitForRecord(activeDebate, 'debate/state', {
          debateId: activeDebate.id,
          phase: activeDebate.phase,
          record: activeDebate,
        });
      }
    }

    const pendingHandoffs = await readPendingHandoffs(storageOpts);
    const affectedSids = activeDebate ? debateEngine.collectParticipatingSessionIds(activeDebate) : [];
    await publishOrchestrationCluster(sessionId, [effectiveTargetSid, ...affectedSids]);
    return { ok: true, removed, activeDebate, pendingHandoffs };
  };

  const handoffDebateToSession = async ({ sessionId, cwd, debateId = '', targetSessionIds } = {}) => {
    const resolvedCwd = cwd || (await resolveSessionCwd(sessionId));
    const debate = (debateId && debateEngine.activeRuns.get(debateId)?.record)
      || (debateId && resolvedCwd ? await readDebateRecord(resolvedCwd, debateId) : null)
      || (debateId ? await readConvergedDebateMirror(debateId, storageOpts) : null)
      || (await debateEngine.getSessionDebateSnapshot(resolvedCwd, sessionId, debateId));

    const explicitTargets = Array.isArray(targetSessionIds)
      ? [...new Set(targetSessionIds.map(s => String(s ?? '').trim()).filter(Boolean))]
      : [];
    const targets = explicitTargets.length > 0
      ? explicitTargets
      : (sessionId ? [sessionId] : []);

    const nowIso = new Date().toISOString();
    const results = [];
    let receiptsMutated = false;

    for (const targetSid of targets) {
      const prompt = buildHandoffExecutionPrompt(debate, { targetSessionId: targetSid });
      const matchedAction = debate?.synthesis?.sessionActions?.find(a => a?.sessionId === targetSid);
      const seat = debate?.participants?.find(p => p?.linkedSessionId === targetSid);
      const wsLabel = matchedAction?.workspaceLabel || seat?.workspaceLabel || '';
      const sessTitle = matchedAction?.sessionTitle || seat?.sessionTitle || seat?.name || '';

      const delivery = await deliverMessageToSession(targetSid, prompt, { allowInjectWhenBusy: true });
      if (delivery.delivered) {
        await removePendingHandoff(
          { targetSessionId: targetSid, debateId: debate?.id || debateId || '' },
          storageOpts,
        );
        if (debate) {
          debate.handoffReceipts = {
            ...(debate.handoffReceipts || {}),
            [targetSid]: { status: 'delivered', mode: delivery.mode, at: nowIso },
          };
          receiptsMutated = true;
        }
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: true,
          mode: delivery.mode,
        });
        results.push({ sessionId: targetSid, delivered: true, queued: false, mode: delivery.mode, prompt });
      } else if (delivery.mode === 'no-agent') {
        const queued = await enqueuePendingHandoff({
          targetSessionId: targetSid,
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          workspaceLabel: wsLabel,
          sessionTitle: sessTitle,
          summary: matchedAction?.summary || '',
          prompt,
          createdAt: nowIso,
        }, storageOpts);
        if (debate) {
          debate.handoffReceipts = {
            ...(debate.handoffReceipts || {}),
            [targetSid]: {
              status: 'queued',
              mode: 'pending-wake',
              pendingId: queued?.id || '',
              at: nowIso,
            },
          };
          receiptsMutated = true;
        }
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: false,
          mode: 'pending-wake',
        });
        results.push({
          sessionId: targetSid,
          delivered: false,
          queued: true,
          mode: 'pending-wake',
          pendingId: queued?.id || '',
          prompt,
        });
      } else {
        lineageTracker.recordHandoff(targetSid, {
          debateId: debate?.id || debateId || '',
          topic: debate?.topic || '',
          delivered: false,
          mode: delivery.mode,
        });
        results.push({ sessionId: targetSid, delivered: false, queued: false, mode: delivery.mode, prompt });
      }
    }

    if (debate && receiptsMutated) {
      debate.updatedAt = nowIso;
      await debateEngine.persistRecordAcrossParticipatingWorkspaces(debate, resolvedCwd);
      debateEngine.emitForRecord(debate, 'debate/state', {
        debateId: debate.id,
        phase: debate.phase,
        record: debate,
      });
    }

    const debateParticipating = debate ? debateEngine.collectParticipatingSessionIds(debate) : [];
    await publishOrchestrationCluster(sessionId, [...targets, ...debateParticipating]);

    const primary = results.find(r => r.sessionId === sessionId) || results[0] || {
      delivered: false,
      queued: false,
      mode: 'empty',
      prompt: buildHandoffExecutionPrompt(debate),
    };
    const deliveredCount = results.filter(r => r.delivered).length;
    const queuedCount = results.filter(r => r.queued).length;
    const pendingHandoffs = await readPendingHandoffs(storageOpts);

    return {
      ok: true,
      delivered: primary.delivered,
      queued: primary.queued,
      mode: primary.mode,
      prompt: primary.prompt,
      deliveredCount,
      queuedCount,
      results: results.map(({ prompt: _p, ...rest }) => rest),
      activeDebate: debate || null,
      pendingHandoffs,
    };
  };

  const listSessionsForOrchestration = async ({ sessionId = '', cwd = '', clientHints = [], webScope = ctx } = {}) => {
    const resolvedCwd = cwd || (sessionId ? await resolveSessionCwd(sessionId) : '');
    return listCandidateMainSessions(webScope || ctx, {
      currentSessionId: sessionId,
      currentCwd: resolvedCwd,
      lineageNodes: lineageTracker.nodes,
      clientHints,
    });
  };

  return {
    sseHub,
    lineageTracker,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    resolveSessionAgent,
    handoffDebateToSession,
    flushPendingHandoffsForSession,
    cancelPendingHandoff,
    buildSessionOrchestration,
    getSyncSessionOrchestration,
    hasClusterSubscribers,
    publishOrchestrationCluster,
    scheduleClusterRefresh,
    clearClusterRefreshTimers,
    resolveDebateSnapshotAcrossCluster,
    listSessionsForOrchestration,
  };
}

export function apply(ctx, rawConfig, { globalDir } = {}) {
  const getCfg = () => readPluginConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  const runtime = createHostRuntime(ctx, {
    globalDir,
    readDefaultStepAuditInterval: () => getCfg().defaultStepAuditInterval,
  });
  const {
    sseHub,
    lineageTracker,
    debateEngine,
    supervisorEngine,
    resolveSessionCwd,
    handoffDebateToSession,
    flushPendingHandoffsForSession,
    cancelPendingHandoff,
    buildSessionOrchestration,
    getSyncSessionOrchestration,
    hasClusterSubscribers,
    publishOrchestrationCluster,
    scheduleClusterRefresh,
    clearClusterRefreshTimers,
    resolveDebateSnapshotAcrossCluster,
    listSessionsForOrchestration,
  } = runtime;

  const startWorkbenchAutomation = async (args, scope = ctx) => {
    if (!getCfg().enableDebate) throw new Error('debate-disabled');
    const started = await startAutomation(input => debateEngine.startDebate(input), args);
    if (!started.reused) void publishOrchestrationCluster(args.sessionId, [], scope).catch(() => {});
    return started;
  };
  ctx.inject(['tools', 'sessionProjections'], scope => {
    const tool = makeAutomationStartTool({
      start: args => startWorkbenchAutomation(args, scope),
      enabled: () => getCfg().enableDebate,
      planning: session => {
        const plan = scope.sessionProjections.snapshot(session, ['plan'])?.values?.plan;
        return Boolean(plan?.active || plan?.pending || debateEngine.getTurnGateState(session.header.id).planActive);
      },
    });
    scope.effect(() => scope.tools.register(tool.definition, tool.options), 'dsh-better-automation: start tool');
  });

  // 1. Global session event listener for Execution Supervisor, Auto-Advance Bot & Lineage Tracker.
  if (typeof ctx.on === 'function') {
    const offEvent = ctx.on('session/event', (session, event) => {
      const cfg = getCfg();
      const observed = lineageTracker.observe(session, event, readService(ctx, 'sessions'));
      if (session?.header?.origin !== 'subagent' && session?.header?.id) {
        void flushPendingHandoffsForSession(session.header.id).catch(() => {});
      }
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
      if (observed.shouldPublish && observed.rootSessionId && hasClusterSubscribers(observed.rootSessionId)) {
        if (sseHub.hasSubscribers(observed.rootSessionId)) {
          const rootSync = getSyncSessionOrchestration(observed.rootSessionId);
          sseHub.publish(observed.rootSessionId, {
            type: 'orchestration/session',
            sessionOrchestration: rootSync,
          });
        }
        scheduleClusterRefresh(observed.rootSessionId);
      }
    }, { global: true });

    if (typeof ctx.effect === 'function' && typeof offEvent === 'function') {
      ctx.effect(() => () => {
        offEvent();
        clearClusterRefreshTimers();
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
          const settingsOptions = {
            ...(globalDir ? { globalDir } : {}),
            defaultStepAuditInterval: cfg.defaultStepAuditInterval,
          };
          const storageOpts = globalDir ? { globalDir } : {};
          const cwd = sessionId ? await resolveSessionCwd(sessionId) : '';

          if (action === 'capsule-state') {
            if (sessionId) {
              await flushPendingHandoffsForSession(sessionId).catch(() => {});
            }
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

          if (action === 'sessions-list') {
            const candidateMainSessions = await listSessionsForOrchestration({
              sessionId,
              cwd,
              clientHints: body.clientHints,
              webScope,
            });
            return sendJson(res, 200, {
              ok: true,
              candidateMainSessions,
            });
          }

          if (action === 'catalog-list') {
            const catalog = await listAvailableCatalog(webScope, sessionId, {
              forceRefresh: Boolean(body.forceRefresh),
            });
            return sendJson(res, 200, {
              ok: true,
              catalog,
            });
          }

          if (action === 'debate-get') {
            const targetDebateId = String(body.debateId ?? '').trim();
            const activeDebate = targetDebateId
              ? await resolveDebateSnapshotAcrossCluster(cwd, sessionId, targetDebateId)
              : null;
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
            });
          }

          if (action === 'debate-snapshot') {
            const [activeDebate, recentDebates] = await Promise.all([
              resolveDebateSnapshotAcrossCluster(cwd, sessionId, body.debateId || ''),
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
            ]);
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              clientHints: body.clientHints,
              clientCompanionHints: body.clientCompanionHints,
              webScope,
            });
            return sendJson(res, 200, {
              ok: true,
              activeDebate,
              debate: debateEngine.getLiveSessionSummary(sessionId),
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration,
            });
          }

          if (action === 'overview') {
            if (sessionId && mayHavePendingHandoffs(sessionId, storageOpts)) {
              void flushPendingHandoffsForSession(sessionId).catch(() => {});
            }
            const catalog = getCachedCatalogSnapshot(webScope, sessionId);
            const explicitDebateId = String(body.debateId || '').trim();
            const [
              settings,
              recentDebates,
              activeContract,
              recentAudits,
              ledgerEntries,
              pendingHandoffs,
              candidateMainSessions,
            ] = await Promise.all([
              readGlobalSettings(settingsOptions),
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
              cwd ? readActiveContract(cwd) : null,
              cwd && sessionId ? readAuditRecords(cwd, sessionId, 25) : [],
              cwd ? readLedgerEntries(cwd, 30) : [],
              readPendingHandoffs(storageOpts),
              body.includeCandidateSessions
                ? listSessionsForOrchestration({ sessionId, cwd, clientHints: body.clientHints, webScope })
                : [],
            ]);
            if (cwd) {
              await debateEngine.rehydrateWorkspacePatrols(cwd, sessionId, recentDebates);
            }
            let activeDebate = null;
            if (explicitDebateId) {
              activeDebate = debateEngine.activeRuns.get(explicitDebateId)?.record
                || recentDebates.find(r => r?.id === explicitDebateId)
                || await resolveDebateSnapshotAcrossCluster(cwd, sessionId, explicitDebateId);
            } else {
              const liveId = debateEngine.latestDebateBySession.get(sessionId);
              activeDebate = (liveId && debateEngine.activeRuns.get(liveId)?.record)
                || (liveId && recentDebates.find(r => r?.id === liveId))
                || recentDebates[0]
                || null;
            }
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              clientHints: body.clientHints,
              clientCompanionHints: body.clientCompanionHints,
              webScope,
              skipColdDiscovery: true,
            });
            // Hydrate cold subagents in background and stream updates over SSE without blocking initial paint.
            if (sessionId) {
              scheduleClusterRefresh(sessionId);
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
              sessionOrchestration,
              candidateMainSessions,
              pendingHandoffs,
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

          if (action === 'automation-start') {
            const started = await startWorkbenchAutomation({
              sessionId, cwd, input: body, seat: body.seat,
              targetChannel: body.targetChannel, targetDebateId: body.targetDebateId,
            }, webScope);
            const recentDebates = await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts });
            return sendJson(res, 200, { ok: true, debateId: started.debateId, activeDebate: started.record,
              recentDebates: summarizeDebateList(recentDebates, debateEngine) });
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
            const recentDebates = (cwd || sessionId)
              ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
              : [started.record];
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates,
              webScope,
            });
            const peerNotifyIds = debateEngine
              .collectParticipatingSessionIds(started.record)
              .filter(sid => sid && sid !== sessionId);
            if (peerNotifyIds.length > 0) {
              void publishOrchestrationCluster(sessionId, peerNotifyIds, webScope).catch(() => {});
            } else {
              void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            }
            return sendJson(res, 200, {
              ok: true,
              debateId: started.debateId,
              activeDebate: started.record,
              recentDebates: summarizeDebateList(recentDebates, debateEngine),
              sessionOrchestration,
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
            const recentDebates = (cwd || sessionId)
              ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
              : [];
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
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
            const sessionOrchestration = await buildSessionOrchestration(sessionId, {
              cwd,
              recentDebates: out.recentDebates,
              webScope,
            });
            const otherAffected = (out.affectedSids || []).filter(sid => sid && sid !== sessionId);
            if (otherAffected.length > 0) {
              void publishOrchestrationCluster(sessionId, otherAffected, webScope).catch(() => {});
            }
            return sendJson(res, 200, {
              ok: true,
              deletedId: out.deletedId,
              activeDebate: out.activeDebate,
              recentDebates: summarizeDebateList(out.recentDebates, debateEngine),
              sessionOrchestration,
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
              const recentDebates = (cwd || sessionId)
                ? await listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts })
                : [];
              void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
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
              (cwd || sessionId) ? listSessionDebateRecords(cwd, sessionId, { limit: 15, ...storageOpts }) : [],
            ]);
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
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
              targetSessionIds: body.targetSessionIds,
            });
            return sendJson(res, 200, out);
          }

          if (action === 'handoff-cancel-pending') {
            const out = await cancelPendingHandoff({
              sessionId,
              cwd,
              pendingId: body.pendingId || '',
              targetSessionId: body.targetSessionId || '',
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
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
            return sendJson(res, 200, { ok: true, ...out });
          }

          if (action === 'contract-save') {
            if (!cwd) return sendJson(res, 400, { ok: false, error: 'missing-workspace-cwd' });
            const saved = await saveActiveContract(cwd, body.contract || {});
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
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
            void publishOrchestrationCluster(sessionId, [], webScope).catch(() => {});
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
        if (sessionId && pendingColdDiscoverySessions.has(sessionId)) {
          scheduleClusterRefresh(sessionId);
        }
        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          unsubscribe();
        };
        const timer = setInterval(() => {
          try {
            res.write(': heartbeat\n\n');
          } catch {
            cleanup();
          }
        }, 15_000);
        timer.unref?.();

        req.on?.('close', cleanup);
        res.on?.('close', cleanup);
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
