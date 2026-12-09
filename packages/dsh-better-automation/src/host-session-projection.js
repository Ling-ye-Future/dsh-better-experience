import { detectGateToolInEvent, readService } from '@local/dsh-better-shared/host';
import { summarizeMainSessionEvents } from './evidence.js';
import { detectSidechatEvents, extractTitleFromEvents, resolveWorkspaceMeta, SIDECHAT_TITLE_PREFIX_RE, stripSidechatPrefix } from './session-bridge.js';

export const PROJECTION_KEY = 'agentsDebate';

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
  constructor(maxEntries = 256, { toolPublishThrottleMs = 1500 } = {}) {
    this.maxEntries = maxEntries;
    this.toolPublishThrottleMs = Math.max(0, Number(toolPublishThrottleMs) || 0);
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
        lastToolPublishAt: 0,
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
      node.lastToolPublishAt = 0;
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
      node.lastToolPublishAt = 0;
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
      let tailChanged = false;
      if (toolName) {
        tailChanged = node.recentTools[node.recentTools.length - 1] !== toolName;
        node.recentTools = [...node.recentTools.filter(t => t !== toolName), toolName].slice(-5);
      }
      const isGateTool = detectGateToolInEvent(event) !== null;
      const nowMs = Date.now();
      if (isGateTool) {
        node.lastToolPublishAt = nowMs;
        return { rootSessionId, shouldPublish: true, lightweight: false };
      }
      if (tailChanged && nowMs - (node.lastToolPublishAt || 0) >= this.toolPublishThrottleMs) {
        node.lastToolPublishAt = nowMs;
        return { rootSessionId, shouldPublish: true, lightweight: true };
      }
      return { rootSessionId, shouldPublish: false };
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
    const len = events.length;
    if (len > 0) {
      const tail = events[len - 1];
      if (node._hydratedLen === len && node._hydratedTail === tail && node._hydratedSession === liveSession) {
        return;
      }
      node._hydratedLen = len;
      node._hydratedTail = tail;
      node._hydratedSession = liveSession;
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

export { SessionLineageTracker };
