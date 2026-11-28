import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { BUILTIN_ROLES, DEBATE_TEMPLATES, DEFAULT_BOT_TASKS, DEFAULT_PATROL_TASKS } from './roles-presets.js';
import css from './styles.css';

const PLUGIN_ID = '@local/dsh-better-automation';
const LOCALE_NS = 'agentsDebate';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
export const WORKBENCH_TAB_ID = 'agents-debate:workbench';

export const inject = ['slots', 'locale'];

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  const selector = `style[data-plugin-css=${JSON.stringify(PLUGIN_ID)}]`;
  if (document.head.querySelector(selector)) return;
  const tag = document.createElement('style');
  tag.dataset.plugin = PLUGIN_ID;
  tag.dataset.pluginCss = PLUGIN_ID;
  tag.textContent = css;
  document.head.appendChild(tag);
}

function resolveApiUrl(subPath, betterSidebar) {
  const clean = String(subPath ?? '').replace(/^\/+/, '');
  if (typeof betterSidebar?.hostRouteUrl === 'function') {
    try {
      const resolved = betterSidebar.hostRouteUrl(clean);
      if (resolved) return resolved;
    } catch {
      // Fallback to origin-anchored route below.
    }
  }
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return `${window.location.origin}/${clean}`;
  }
  return `/${clean}`;
}

async function callDebateRpc(payload, betterSidebar) {
  const res = await fetch(resolveApiUrl('agents-debate/api/rpc', betterSidebar), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function encodeRouteValue(route) {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}:::${route.model}`;
}

function decodeRouteValue(val) {
  if (!val || typeof val !== 'string' || !val.includes(':::')) return null;
  const [provider, ...rest] = val.split(':::');
  const model = rest.join(':::');
  return provider && model ? { provider: provider.trim(), model: model.trim() } : null;
}

function formatShortTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const parsed = new Date(iso);
  if (!Number.isNaN(parsed.getTime())) {
    const hh = String(parsed.getHours()).padStart(2, '0');
    const mm = String(parsed.getMinutes()).padStart(2, '0');
    const ss = String(parsed.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  const timePart = iso.slice(11, 19);
  if (timePart) return timePart;
  return iso.slice(0, 16);
}

function createInitialTaskRows(seedTasks = ['', '']) {
  return seedTasks.map((task, idx) => ({
    id: `task_${idx + 1}`,
    task,
    showModel: false,
    route: '',
  }));
}

function formatCountdown(nextIso, nowMs) {
  if (!nextIso) return '--:--';
  const diffSec = Math.max(0, Math.ceil((Date.parse(nextIso) - nowMs) / 1000));
  const mins = String(Math.floor(diffSec / 60)).padStart(2, '0');
  const secs = String(diffSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function parsePositiveInt(raw, fallback, min = 1) {
  const n = Math.floor(Number(String(raw ?? '').trim()));
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function summarizeClientRecord(rec, prevItem = null) {
  const linkedSet = new Set(prevItem?.linkedDebateIds || []);
  const milestones = [];
  for (const m of rec.messages || []) {
    if (m?.linkedDebateId) linkedSet.add(m.linkedDebateId);
    if (!m || m.roleId !== 'system' || !m.text) continue;
    const text = String(m.text).trim();
    let kind = '';
    if (m.linkedDebateId || /派发协作任务/.test(text)) kind = 'dispatch-group';
    else if (/派发下一步任务|自动提醒主对话/.test(text)) kind = 'dispatch-main';
    else if (/自动避让/.test(text)) kind = 'yield';
    else if (/已自动完成|停表/.test(text)) kind = 'done';
    else if (/群聊已建立|实证反馈/.test(text)) kind = 'group-lifecycle';
    if (kind) {
      milestones.push({
        id: m.id || `${rec.id}_${milestones.length}`,
        debateId: rec.id,
        topic: rec.topic || '',
        isBot: rec.patrol?.trigger === 'turn_end',
        isPatrol: Boolean(rec.patrol),
        kind,
        text,
        linkedDebateId: m.linkedDebateId || '',
        createdAt: m.createdAt || rec.updatedAt || '',
      });
    }
  }
  if (!rec.patrol && rec.synthesis?.consensus) {
    milestones.push({
      id: `${rec.id}_synth`,
      debateId: rec.id,
      topic: rec.topic || '',
      isBot: false,
      isPatrol: false,
      kind: 'summary',
      text: `[群小结] ${String(rec.synthesis.consensus).replace(/\s+/g, ' ').slice(0, 96)}`,
      linkedDebateId: '',
      createdAt: rec.updatedAt || '',
    });
  }
  return {
    id: rec.id,
    sessionId: rec.sessionId || prevItem?.sessionId || '',
    mode: rec.mode || 'template',
    topic: rec.topic,
    phase: rec.phase,
    running: ['blind_round', 'free_debate', 'synthesizing'].includes(rec.phase),
    turnCount: rec.turnCount ?? 0,
    maxTurns: rec.maxTurns ?? 6,
    isPatrol: Boolean(rec.patrol),
    isBot: rec.patrol?.trigger === 'turn_end',
    targetChannel: rec.patrol?.targetChannel || 'main',
    targetDebateId: rec.patrol?.targetDebateId || '',
    patrolEnabled: Boolean(rec.patrol?.enabled),
    patrolRunCount: rec.patrol?.runCount ?? 0,
    patrolMaxRuns: rec.patrol?.maxRuns ?? 0,
    intervalMinutes: rec.patrol?.intervalMinutes ?? prevItem?.intervalMinutes ?? 0,
    nextRunAt: rec.patrol?.nextRunAt || null,
    lastVerdict: rec.patrol?.lastVerdict || '',
    membersCount: (rec.participants?.length || 0) + 1,
    participantsBrief: (rec.participants || []).slice(0, 8).map(p => ({
      id: p.id,
      name: p.name,
      badge: p.badge || '',
      isSkeptic: Boolean(p.isSkeptic),
      task: String(p.task || p.description || '').replace(/\s+/g, ' ').trim().slice(0, 64),
      model: rec.taskModelOverrides?.[p.id]?.model || '',
    })),
    linkedDebateIds: [...linkedSet],
    milestones: milestones.slice(-5).reverse(),
    messageCount: (rec.messages || []).filter(m => m.roleId !== 'system').length,
    updatedAt: rec.updatedAt,
  };
}

function AlarmClockIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="13" r="7.5" />
      <path d="M4.2 6.2 7.2 3.5" />
      <path d="M19.8 6.2 16.8 3.5" />
      <path d="M12 9v4.2l2.8 1.8" />
      <path d="M7.5 19.5 5.8 21.2" />
      <path d="M16.5 19.5 18.2 21.2" />
    </svg>
  );
}

function AlarmClockMiniIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8.8" r="5.1" />
      <path d="M2.8 4.3 5 2.4M13.2 4.3 11 2.4" />
      <path d="M8 6.1v2.8l1.9 1.2" />
    </svg>
  );
}

const COMPOSER_HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
const COMPOSER_HUB_EVENT = 'dsh-experience-composer-hub';

function useComposerHubActive() {
  const [hubActive, setHubActive] = useState(
    () => typeof window !== 'undefined' && Boolean(window[COMPOSER_HUB_FLAG]),
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const sync = () => setHubActive(Boolean(window[COMPOSER_HUB_FLAG]));
    sync();
    window.addEventListener(COMPOSER_HUB_EVENT, sync);
    return () => window.removeEventListener(COMPOSER_HUB_EVENT, sync);
  }, []);
  return hubActive;
}

export function SuperviseCapsuleControl(props) {
  const {
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    openWorkbench,
    t: rawT,
    locked = false,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);
  const hubActive = useComposerHubActive();

  useEffect(ensureStyles, []);

  const projected = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const [liveState, setLiveState] = useState({ active: false, lastVerdict: 'IDLE' });
  const [debateLive, setDebateLive] = useState({ running: false, paused: false, debateId: null });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [debateEnabledInConfig, setDebateEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);

  const refreshCapsule = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callDebateRpc({ action: 'capsule-state', sessionId });
      if (data.config) {
        if (typeof data.config.enableSupervisor === 'boolean') {
          setEnabledInConfig(data.config.enableSupervisor);
        }
        if (typeof data.config.enableDebate === 'boolean') {
          setDebateEnabledInConfig(data.config.enableDebate);
        }
        if (typeof data.config.showSuperviseCapsule === 'boolean') {
          setShowCapsuleInConfig(data.config.showSuperviseCapsule);
        }
      }
      if (data.supervise) setLiveState(data.supervise);
      if (data.debate) setDebateLive(data.debate);
    } catch {
      // Ignore transient poll error.
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    void refreshCapsule();
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined;
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshCapsule();
      }
    }, 4000);
    return () => window.clearInterval(timer);
  }, [sessionId, hubActive, refreshCapsule]);

  if (hubActive || !sessionId || !showCapsuleInConfig) return null;
  if (!enabledInConfig && !debateEnabledInConfig) return null;

  const isOn = Boolean(liveState.active || projected?.active);
  const verdict = isOn ? (liveState.lastVerdict === 'IDLE' ? 'PASS' : liveState.lastVerdict) : 'IDLE';
  const chatRunning = Boolean(debateLive?.running || debateLive?.patrolActive);

  const titleKey = !isOn
    ? 'capsuleOff'
    : verdict === 'CRITICAL'
      ? 'capsuleCritical'
      : verdict === 'WARN'
        ? 'capsuleWarn'
        : 'capsulePass';

  const onToggle = async () => {
    if (busy || locked) return;
    const desired = !isOn;
    setBusy(true);
    try {
      const data = await callDebateRpc({ action: 'supervise-toggle', sessionId, active: desired });
      if (data.status) setLiveState(data.status);
      if (typeof executeCommand === 'function') {
        await executeCommand(desired ? '/supervise on' : '/supervise off').catch(() => {});
      }
    } catch {
      // Keep current view on failure.
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="dad-capsule-wrap" data-plugin={PLUGIN_ID}>
      {debateEnabledInConfig && typeof openWorkbench === 'function' && (
        <button
          type="button"
          className="dad-capsule-btn"
          data-chat-live={String(chatRunning)}
          aria-label={t('tabTitle')}
          title={t(chatRunning ? 'quickChatRunningTitle' : 'quickChatIdleTitle')}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => openWorkbench(sessionId)}
        >
          {chatRunning && <span className="dad-dot" data-verdict="PASS" />}
          <AlarmClockMiniIcon size={13} />
        </button>
      )}
      {enabledInConfig && (
        <button
          type="button"
          className="dad-capsule-btn"
          data-active={String(isOn)}
          data-verdict={verdict}
          aria-pressed={isOn}
          title={t(titleKey)}
          disabled={busy || Boolean(locked)}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
          onClick={() => { void onToggle(); }}
        >
          <span className="dad-dot" data-verdict={verdict} />
          <span>{t('capsuleLabel')}</span>
        </button>
      )}
    </span>
  );
}

const DEFAULT_TEMPLATE = DEBATE_TEMPLATES[0];

const GUARDRAIL_LABEL_KEYS = {
  eval_integrity: 'guardEval',
  ablation_control: 'guardAblation',
  paper_fidelity: 'guardFidelity',
  anti_thrashing_ledger: 'guardThrash',
};

function formatAuditTrigger(trigger, t) {
  if (trigger === 'immutable-path-guard') return t('triggerImmutable');
  if (trigger === 'step-checkpoint') return t('triggerStep');
  if (trigger === 'turn-end') return t('triggerTurnEnd');
  return t('triggerManual');
}

function buildWorkflowGraph({
  t,
  nowMs,
  activeDebateId,
  triggerItems,
  groupItems,
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  subagents,
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
  expandedGroupIds,
  streamingMap,
  activityMap,
}) {
  const COL_X = [28, 320, 616, 912];
  const NODE_W = 216;
  const SEAT_W = 192;
  const GAP_Y = 18;
  const PAD_TOP = 38;

  const col0 = [];
  if (triggerItems.length === 0) {
    col0.push({
      id: 'trigger:empty',
      col: 0,
      w: NODE_W,
      h: 74,
      kind: 'placeholder',
      tone: 'idle',
      placeholder: true,
      hasIn: false,
      hasOut: true,
      outLive: false,
    });
  } else {
    for (const item of triggerItems) {
      const isLive = Boolean(item.running || item.patrolEnabled);
      const statusText = item.running
        ? t(item.isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
        : item.lastVerdict === 'DONE'
          ? `${t('orchDoneTag')} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
          : item.isBot
            ? item.patrolEnabled
              ? t('botListeningBadge')
                .replace('{count}', String(item.patrolRunCount ?? 0))
                .replace('{max}', String(item.patrolMaxRuns || 10))
              : t('phaseBotIdle')
            : item.patrolEnabled
              ? t('patrolActiveBadge')
                .replace('{next}', formatCountdown(item.nextRunAt, nowMs))
                .replace('{count}', String(item.patrolRunCount ?? 0))
                .replace('{max}', String(item.patrolMaxRuns || 15))
              : t('phasePatrolIdle');

      col0.push({
        id: `trigger:${item.id}`,
        col: 0,
        w: NODE_W,
        h: 88,
        kind: item.isBot ? 'bot' : 'patrol',
        tone: isLive ? 'live' : 'idle',
        current: item.id === activeDebateId,
        hasIn: Boolean(item.isBot),
        hasOut: true,
        outLive: isLive,
        item,
        statusText,
      });
    }
  }

  const col1 = [
    {
      id: 'main:hub',
      col: 1,
      w: 224,
      h: mainInfo?.recentTools?.length > 0 ? 96 : 80,
      kind: 'main',
      tone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'idle',
      hasIn: true,
      hasOut: true,
      outLive: Boolean(mainInfo?.isTurnActive || subagents.some(s => s.isTurnActive)),
      mainInfo,
      mainVerdict,
      mainStatusLabel,
    },
  ];

  const col2 = [];
  const subIdSet = new Set(subagents.map(s => s.id));
  for (const sub of subagents) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    col2.push({
      id: `sub:${sub.id}`,
      col: 2,
      w: NODE_W,
      h: 72,
      kind: 'subagent',
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      hasIn: true,
      hasOut: subagents.some(c => c.parentSession === sub.id),
      outLive: Boolean(sub.isTurnActive),
      sub,
      isSubErr,
    });
  }

  const visibleGroups = groupItems.slice(0, 6);
  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
    const gPaused = g.phase === 'paused';
    const expanded = Boolean(expandedGroupIds[g.id]);
    col2.push({
      id: `group:${g.id}`,
      col: 2,
      w: NODE_W,
      h: 90,
      kind: 'group',
      tone: gLive ? 'live' : gPaused ? 'warn' : 'idle',
      current: g.id === activeDebateId,
      hasIn: true,
      hasOut: Boolean(expanded || contractSourceId === g.id || mainInfo?.lastHandoff?.debateId === g.id),
      outLive: gLive,
      group: g,
      gLive,
      gPaused,
      expanded,
    });
  }

  col2.push({
    id: 'supervise:hub',
    col: 2,
    w: NODE_W,
    h: 88,
    kind: 'supervise',
    tone: activeVerdict === 'CRITICAL'
      ? 'critical'
      : activeVerdict === 'WARN'
        ? 'warn'
        : superviseState.active
          ? 'live'
          : 'idle',
    hasIn: true,
    hasOut: false,
    outLive: false,
  });

  const calcStackHeight = list => (
    list.length === 0
      ? 0
      : list.reduce((acc, n) => acc + n.h, 0) + (list.length - 1) * GAP_Y
  );

  const h0 = calcStackHeight(col0);
  const h1 = calcStackHeight(col1);
  const h2 = calcStackHeight(col2);
  const maxCoreH = Math.max(200, h0, h1, h2);

  const placeColumn = (list, colIdx, stackH) => {
    let cursorY = PAD_TOP + Math.round((maxCoreH - stackH) / 2);
    for (const n of list) {
      n.x = COL_X[colIdx];
      n.y = cursorY;
      cursorY += n.h + GAP_Y;
    }
  };

  placeColumn(col0, 0, h0);
  placeColumn(col1, 1, h1);
  placeColumn(col2, 2, h2);

  // Stage 3: Expanded Group Chat Participant Seats (aligned near their parent group node)
  const col3 = [];
  let seatCursorY = PAD_TOP;
  for (const gNode of col2) {
    if (gNode.kind !== 'group' || !gNode.expanded) continue;
    const g = gNode.group;
    const seats = g.participantsBrief || [];
    if (seats.length === 0) continue;
    const seatBlockH = seats.length * 72 + (seats.length - 1) * 12;
    let sy = Math.max(seatCursorY, Math.round(gNode.y + gNode.h / 2 - seatBlockH / 2));
    for (const p of seats) {
      const liveStream = streamingMap?.[p.id]?.debateId === g.id ? streamingMap[p.id] : null;
      const liveAct = activityMap?.[p.id]?.debateId === g.id ? activityMap[p.id] : null;
      const seatLive = Boolean(liveStream || liveAct?.detail);
      col3.push({
        id: `seat:${g.id}:${p.id}`,
        col: 3,
        x: COL_X[3],
        y: sy,
        w: SEAT_W,
        h: 72,
        kind: 'seat',
        tone: seatLive ? 'live' : 'idle',
        hasIn: true,
        hasOut: false,
        outLive: false,
        parentGroupId: g.id,
        seat: p,
        seatDetail: liveStream ? t('speakingSuffix') : (liveAct?.detail || p.task || ''),
      });
      sy += 72 + 12;
    }
    seatCursorY = sy + GAP_Y;
  }

  const nodes = [...col0, ...col1, ...col2, ...col3];
  const groupNodeIdSet = new Set(visibleGroups.map(g => `group:${g.id}`));
  const edges = [];

  if (triggerItems.length === 0) {
    edges.push({
      id: 'e_empty_main',
      from: 'trigger:empty',
      to: 'main:hub',
      dashed: true,
      tone: 'idle',
      animated: false,
      label: '',
    });
  } else {
    for (const item of triggerItems) {
      const srcId = `trigger:${item.id}`;
      const isLive = Boolean(item.running || item.patrolEnabled);
      if (item.isBot) {
        const isYielding = Boolean(mainInfo?.askedUser || mainInfo?.planActive || mainInfo?.exitedPlan);
        edges.push({
          id: `e_watch_${item.id}`,
          from: 'main:hub',
          to: srcId,
          isFeedback: true,
          archDir: 'up',
          dashed: true,
          tone: isYielding ? 'warn' : item.patrolEnabled ? 'accent' : 'idle',
          animated: Boolean(item.patrolEnabled && !isYielding && (mainInfo?.isTurnActive || mainInfo?.botPending)),
          label: t(isYielding ? 'orchEdgeYield' : 'orchEdgeWatch'),
        });

        if (item.targetChannel !== 'group') {
          edges.push({
            id: `e_bot_main_${item.id}`,
            from: srcId,
            to: 'main:hub',
            tone: isLive ? 'live' : 'idle',
            animated: Boolean(item.running),
            label: t('orchEdgeWake'),
          });
        }

        const linkedGroups = new Set([
          ...(item.targetDebateId ? [item.targetDebateId] : []),
          ...(item.linkedDebateIds || []),
        ]);
        if (item.targetChannel === 'group' && linkedGroups.size === 0 && visibleGroups[0]?.id) {
          linkedGroups.add(visibleGroups[0].id);
        }
        for (const gid of linkedGroups) {
          if (groupNodeIdSet.has(`group:${gid}`)) {
            edges.push({
              id: `e_bot_grp_${item.id}_${gid}`,
              from: srcId,
              to: `group:${gid}`,
              tone: isLive ? 'accent' : 'idle',
              animated: Boolean(item.running),
              label: t('orchEdgeBotGroup'),
            });
          }
        }
      } else {
        edges.push({
          id: `e_patrol_main_${item.id}`,
          from: srcId,
          to: 'main:hub',
          dashed: !item.running,
          tone: isLive ? 'live' : 'idle',
          animated: Boolean(item.running),
          label: t('orchEdgePatrol'),
        });
      }
    }
  }

  for (const sub of subagents) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    const fromId = sub.parentSession && subIdSet.has(sub.parentSession)
      ? `sub:${sub.parentSession}`
      : 'main:hub';
    edges.push({
      id: `e_sub_${sub.id}`,
      from: fromId,
      to: `sub:${sub.id}`,
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      animated: Boolean(sub.isTurnActive),
      label: t('orchEdgeDelegate'),
    });
  }

  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
    edges.push({
      id: `e_main_grp_${g.id}`,
      from: 'main:hub',
      to: `group:${g.id}`,
      tone: gLive ? 'live' : 'idle',
      animated: gLive,
      label: t('orchEdgeDeliberate'),
    });

    if (mainInfo?.lastHandoff?.debateId === g.id) {
      edges.push({
        id: `e_handoff_${g.id}`,
        from: `group:${g.id}`,
        to: 'main:hub',
        isFeedback: true,
        archDir: 'down',
        dashed: true,
        tone: 'accent',
        animated: false,
        label: t('orchEdgeHandoff'),
      });
    }

    if (contractSourceId === g.id) {
      edges.push({
        id: `e_contract_${g.id}`,
        from: `group:${g.id}`,
        to: 'supervise:hub',
        sameColLoop: true,
        dashed: true,
        tone: 'accent',
        animated: false,
        label: t('orchEdgeContract'),
      });
    }
  }

  edges.push({
    id: 'e_main_sup',
    from: 'main:hub',
    to: 'supervise:hub',
    dashed: !superviseState.active,
    tone: activeVerdict === 'CRITICAL'
      ? 'critical'
      : activeVerdict === 'WARN'
        ? 'warn'
        : superviseState.active
          ? 'live'
          : 'idle',
    animated: Boolean(superviseState.active && (superviseState.auditing || mainInfo?.isTurnActive)),
    label: t('orchEdgeAudit'),
  });

  for (const seatNode of col3) {
    edges.push({
      id: `e_seat_${seatNode.id}`,
      from: `group:${seatNode.parentGroupId}`,
      to: seatNode.id,
      tone: seatNode.tone === 'live' ? 'live' : 'idle',
      animated: seatNode.tone === 'live',
      label: '',
    });
  }

  return { nodes, edges, contractObjective };
}

function computeWorkflowEdgePath(edge, rectMap) {
  const src = rectMap.get(edge.from);
  const dst = rectMap.get(edge.to);
  if (!src || !dst) return null;

  if (edge.isFeedback) {
    const down = edge.archDir === 'down';
    const sx = src.x + src.w * 0.36;
    const sy = down ? src.y + src.h : src.y;
    const tx = dst.x + dst.w * 0.64;
    const ty = down ? dst.y + dst.h : dst.y;
    const apexY = down ? Math.max(sy, ty) + 38 : Math.min(sy, ty) - 36;
    const path = `M ${sx} ${sy} C ${sx} ${apexY}, ${tx} ${apexY}, ${tx} ${ty}`;
    const mx = Math.round((sx + tx) / 2);
    const my = Math.round(0.125 * sy + 0.75 * apexY + 0.125 * ty);
    return { path, mx, my };
  }

  if (edge.sameColLoop && Math.abs(src.x - dst.x) < 48) {
    const sx = src.x + src.w;
    const sy = src.y + src.h * 0.65;
    const tx = dst.x + dst.w;
    const ty = dst.y + dst.h * 0.35;
    const loopX = Math.max(sx, tx) + 44;
    const path = `M ${sx} ${sy} C ${loopX} ${sy}, ${loopX} ${ty}, ${tx} ${ty}`;
    return { path, mx: Math.round(loopX - 8), my: Math.round((sy + ty) / 2) };
  }

  const sx = src.x + src.w;
  const sy = src.y + src.h / 2;
  const tx = dst.x;
  const ty = dst.y + dst.h / 2;
  const dx = Math.max(52, Math.abs(tx - sx) * 0.46);
  const path = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
  const mx = Math.round((sx + tx) / 2);
  const my = Math.round((sy + ty) / 2);
  return { path, mx, my };
}

function WorkflowCanvas(props) {
  const {
    t,
    nowMs,
    busy,
    activeDebateId,
    triggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    contractSourceGroup,
    streamingMap,
    activityMap,
    onOpenDebate,
    onOpenQuickSetup,
    onOpenSupervise,
    onPatchPatrol,
    onContinueDebate,
    onDebateControl,
    onToggleSupervise,
    onAuditNow,
  } = props;

  const [expandedGroupIds, setExpandedGroupIds] = useState({});
  const [customPos, setCustomPos] = useState({});
  const [measuredHeights, setMeasuredHeights] = useState({});
  const [viewport, setViewport] = useState({ x: 16, y: 12, scale: 0.72 });
  const [isPanning, setIsPanning] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState('');

  const shellRef = useRef(null);
  const nodeElsRef = useRef(new Map());
  const dragRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const graph = useMemo(() => buildWorkflowGraph({
    t,
    nowMs,
    activeDebateId,
    triggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    expandedGroupIds,
    streamingMap,
    activityMap,
  }), [
    t,
    nowMs,
    activeDebateId,
    triggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    expandedGroupIds,
    streamingMap,
    activityMap,
  ]);

  const resolvedRects = useMemo(() => {
    const map = new Map();
    let maxX = 400;
    let maxY = 260;
    let minX = Infinity;
    let minY = Infinity;
    for (const n of graph.nodes) {
      const override = customPos[n.id];
      const x = override ? override.x : n.x;
      const y = override ? override.y : n.y;
      const h = measuredHeights[n.id] || n.h;
      map.set(n.id, { x, y, w: n.w, h });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + n.w > maxX) maxX = x + n.w;
      if (y + h > maxY) maxY = y + h;
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
    }
    return {
      map,
      minX: Math.min(0, minX - 10),
      minY: Math.min(0, minY - 28),
      maxX: maxX + 36,
      maxY: maxY + 36,
    };
  }, [graph.nodes, customPos, measuredHeights]);

  const fitView = useCallback((overrideMap = null) => {
    const el = shellRef.current;
    if (!el) return;
    const cw = el.clientWidth || 420;
    const ch = el.clientHeight || 320;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const posLookup = overrideMap !== null ? overrideMap : customPos;
    for (const n of graph.nodes) {
      const p = posLookup[n.id] || n;
      const h = measuredHeights[n.id] || n.h;
      if (p.x < minX) minX = p.x;
      if (p.y - 24 < minY) minY = p.y - 24;
      if (p.x + n.w > maxX) maxX = p.x + n.w;
      if (p.y + h + 16 > maxY) maxY = p.y + h + 16;
    }
    if (!Number.isFinite(minX)) return;
    const gw = Math.max(240, maxX - minX);
    const gh = Math.max(160, maxY - minY);
    const pad = 22;
    const scale = Math.min(1.04, Math.max(0.38, Math.min((cw - pad * 2) / gw, (ch - pad * 2) / gh)));
    const x = Math.round((cw - gw * scale) / 2 - minX * scale);
    const y = Math.round((ch - gh * scale) / 2 - minY * scale);
    setViewport({ x, y, scale: Number(scale.toFixed(3)) });
  }, [graph.nodes, customPos, measuredHeights]);

  // Measure actual rendered card heights so left/right ports align cleanly with Bezier endpoints
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let changed = false;
    const next = { ...measuredHeights };
    for (const [id, el] of nodeElsRef.current.entries()) {
      if (el && el.offsetHeight > 20 && Math.abs((next[id] || 0) - el.offsetHeight) > 1) {
        next[id] = el.offsetHeight;
        changed = true;
      }
    }
    if (changed) setMeasuredHeights(next);
  });

  // Auto-fit when mounted, resized, or node count changes (until user manually pans/zooms)
  const nodeSignature = graph.nodes.map(n => n.id).join('|');
  useEffect(() => {
    if (!userAdjustedRef.current) {
      fitView();
    }
  }, [nodeSignature, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
      if (!userAdjustedRef.current) fitView();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitView]);

  // Smooth wheel zoom around cursor
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    const onWheel = (ev) => {
      ev.preventDefault();
      userAdjustedRef.current = true;
      const rect = el.getBoundingClientRect();
      const cx = ev.clientX - rect.left;
      const cy = ev.clientY - rect.top;
      setViewport((prev) => {
        const factor = ev.deltaY < 0 ? 1.1 : 0.91;
        const nextScale = Math.min(1.65, Math.max(0.35, Number((prev.scale * factor).toFixed(3))));
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          x: Math.round(cx - (cx - prev.x) * ratio),
          y: Math.round(cy - (cy - prev.y) * ratio),
        };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const handlePointerMove = useCallback((ev) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = ev.clientX - d.startX;
    const dy = ev.clientY - d.startY;
    if (d.mode === 'pan') {
      if (Math.hypot(dx, dy) >= 2) userAdjustedRef.current = true;
      setViewport(prev => ({ ...prev, x: Math.round(d.origX + dx), y: Math.round(d.origY + dy) }));
    } else if (d.mode === 'node') {
      if (!d.moved && Math.hypot(dx, dy) >= 4) {
        d.moved = true;
      }
      if (d.moved) {
        const sc = viewportRef.current.scale || 1;
        setCustomPos(prev => ({
          ...prev,
          [d.nodeId]: {
            x: Math.round(d.origX + dx / sc),
            y: Math.round(d.origY + dy / sc),
          },
        }));
      }
    }
  }, []);

  const finishDrag = useCallback(() => {
    const d = dragRef.current;
    dragRef.current = null;
    setIsPanning(false);
    setDraggingNodeId('');
    if (d && d.mode === 'node' && !d.moved && typeof d.onActivate === 'function') {
      d.onActivate();
    }
  }, []);

  const startCanvasPan = (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target.closest('.dad-wf-toolbar')) return;
    dragRef.current = {
      mode: 'pan',
      startX: ev.clientX,
      startY: ev.clientY,
      origX: viewport.x,
      origY: viewport.y,
    };
    setIsPanning(true);
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
  };

  const startNodeInteraction = (ev, node, pos, onActivate) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target.closest('button')) return;
    ev.stopPropagation();
    dragRef.current = {
      mode: 'node',
      nodeId: node.id,
      startX: ev.clientX,
      startY: ev.clientY,
      origX: pos.x,
      origY: pos.y,
      moved: false,
      onActivate,
    };
    setDraggingNodeId(node.id);
    shellRef.current?.setPointerCapture?.(ev.pointerId);
  };

  const zoomBy = (factor) => {
    const el = shellRef.current;
    const cw = (el?.clientWidth || 400) / 2;
    const ch = (el?.clientHeight || 300) / 2;
    userAdjustedRef.current = true;
    setViewport((prev) => {
      const nextScale = Math.min(1.65, Math.max(0.35, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: Math.round(cw - (cw - prev.x) * ratio),
        y: Math.round(ch - (ch - prev.y) * ratio),
      };
    });
  };

  const handleResetLayout = () => {
    userAdjustedRef.current = false;
    setCustomPos({});
    fitView({});
  };

  const toggleGroupSeats = (groupId) => {
    setExpandedGroupIds(prev => ({ ...prev, [groupId]: !prev[groupId] }));
  };

  const renderedEdges = useMemo(() => {
    const out = [];
    for (const edge of graph.edges) {
      const geom = computeWorkflowEdgePath(edge, resolvedRects.map);
      if (geom) out.push({ ...edge, ...geom });
    }
    return out;
  }, [graph.edges, resolvedRects.map]);

  const registerNodeRef = (id, el) => {
    if (el) nodeElsRef.current.set(id, el);
    else nodeElsRef.current.delete(id);
  };

  return (
    <div
      ref={shellRef}
      className="dad-wf-shell"
      data-panning={String(isPanning)}
      onPointerDown={startCanvasPan}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
    >
      {/* Floating Zoom / Fit / Auto-Layout Toolbar */}
      <div className="dad-wf-toolbar" onPointerDown={e => e.stopPropagation()}>
        <button
          type="button"
          className="dad-btn dad-btn-xs dad-btn-ghost"
          onClick={() => zoomBy(0.88)}
          aria-label="zoom out"
        >
          −
        </button>
        <span className="dad-wf-zoom-readout">{Math.round(viewport.scale * 100)}%</span>
        <button
          type="button"
          className="dad-btn dad-btn-xs dad-btn-ghost"
          onClick={() => zoomBy(1.14)}
          aria-label="zoom in"
        >
          +
        </button>
        <button
          type="button"
          className="dad-btn dad-btn-xs"
          onClick={() => {
            userAdjustedRef.current = false;
            fitView();
          }}
        >
          {t('orchFitView')}
        </button>
        {Object.keys(customPos).length > 0 && (
          <button
            type="button"
            className="dad-btn dad-btn-xs"
            onClick={handleResetLayout}
          >
            {t('orchResetLayout')}
          </button>
        )}
      </div>

      <div className="dad-wf-hint">{t('orchCanvasHint')}</div>

      <div
        className="dad-wf-stage"
        style={{
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
        }}
      >
        {/* SVG Directed Bezier Edges Layer */}
        <svg
          className="dad-wf-edges"
          width={Math.max(480, resolvedRects.maxX)}
          height={Math.max(320, resolvedRects.maxY)}
        >
          <defs>
            <marker id="wf-arrow-idle" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.6))" />
            </marker>
            <marker id="wf-arrow-live" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--dsw-alias-state-success-primary, var(--dsw-alias-link))" />
            </marker>
            <marker id="wf-arrow-accent" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--dsw-alias-link, var(--dsw-alias-brand-primary))" />
            </marker>
            <marker id="wf-arrow-warn" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--dsw-alias-state-warn-primary)" />
            </marker>
            <marker id="wf-arrow-critical" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--dsw-alias-state-error-primary)" />
            </marker>
          </defs>
          {renderedEdges.map(edge => (
            <path
              key={edge.id}
              d={edge.path}
              className="dad-wf-edge-path"
              data-tone={edge.tone || 'idle'}
              data-dashed={String(Boolean(edge.dashed))}
              data-animated={String(Boolean(edge.animated))}
              markerEnd={`url(#wf-arrow-${edge.tone || 'idle'})`}
            />
          ))}
        </svg>

        {/* Edge Midpoint Labels */}
        {renderedEdges.map(edge => (
          edge.label ? (
            <span
              key={`lbl_${edge.id}`}
              className="dad-wf-edge-label"
              data-tone={edge.tone || 'idle'}
              style={{ left: edge.mx, top: edge.my }}
            >
              {edge.label}
            </span>
          ) : null
        ))}

        {/* Workflow Nodes Layer */}
        {graph.nodes.map((node) => {
          const rect = resolvedRects.map.get(node.id) || node;
          const isDragging = draggingNodeId === node.id;

          if (node.kind === 'placeholder') {
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-placeholder="true"
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, () => onOpenQuickSetup('bot'))}
              >
                <span className="dad-wf-port dad-wf-port-out" />
                <div className="dad-wf-node-title">{t('orchEmptyTriggerNode')}</div>
                <div className="dad-wf-node-sub">{t('orchEmptyTriggerSub')}</div>
              </div>
            );
          }

          if (node.kind === 'bot' || node.kind === 'patrol') {
            const { item } = node;
            const isLive = Boolean(item.running || item.patrolEnabled);
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind={node.kind}
                data-tone={node.tone}
                data-current={String(Boolean(node.current))}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, () => onOpenDebate(item.id))}
              >
                {node.hasIn && <span className="dad-wf-port dad-wf-port-in" data-live={String(isLive)} />}
                <span className="dad-wf-port dad-wf-port-out" data-live={String(isLive)} />

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 4, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={isLive ? 'PASS' : 'IDLE'} />
                    <span className="dad-pill">{item.isBot ? t('orchUnitBot') : t('orchUnitPatrol')}</span>
                    <span className="dad-wf-node-title" title={item.topic}>{item.topic}</span>
                  </div>
                </div>

                <div className="dad-wf-node-sub" title={node.statusText}>{node.statusText}</div>

                <div className="dad-row" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    disabled={busy}
                    onClick={() => { void onPatchPatrol({ enabled: !item.patrolEnabled }, item.id); }}
                  >
                    {item.isBot
                      ? t(item.patrolEnabled ? 'botPauseBtn' : 'botEnableBtn')
                      : item.patrolEnabled
                        ? t('patrolPauseBtn')
                        : t('patrolEnableBtn').replace('{min}', String(item.intervalMinutes || 60))}
                  </button>
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs dad-btn-primary"
                    disabled={busy || item.running}
                    onClick={() => { void onContinueDebate(1, true, item.id); }}
                  >
                    {t(item.isBot ? 'botNowBtn' : 'patrolNowBtn')}
                  </button>
                </div>
              </div>
            );
          }

          if (node.kind === 'main') {
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind="main"
                data-tone={node.tone}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, null)}
              >
                <span className="dad-wf-port dad-wf-port-in" data-live={String(node.tone === 'live')} />
                <span className="dad-wf-port dad-wf-port-out" data-live={String(Boolean(node.outLive))} />

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 5, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={mainVerdict} />
                    <span className="dad-wf-node-title" title={mainInfo?.title || t('orchMainLabel')}>
                      {t('orchMainLabel')}
                      {mainInfo?.title ? ` · ${mainInfo.title}` : ''}
                    </span>
                  </div>
                  {(mainInfo?.turnCount || 0) > 0 && (
                    <span className="dad-subtle dad-code">#{mainInfo.turnCount}</span>
                  )}
                </div>

                <div className="dad-wf-node-sub">{mainStatusLabel}</div>

                {mainInfo?.recentTools?.length > 0 && (
                  <div className="dad-row" style={{ gap: 3 }}>
                    {mainInfo.recentTools.slice(-3).map(tool => (
                      <span key={tool} className="dad-role-tag dad-code" style={{ maxInlineSize: 92 }}>
                        {tool}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          }

          if (node.kind === 'subagent') {
            const { sub, isSubErr } = node;
            const subStatus = sub.isTurnActive
              ? t('orchSubRunning')
              : isSubErr
                ? t('orchSubError').replace('{reason}', sub.lastEndReason)
                : t('orchSubDone');
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind="subagent"
                data-tone={node.tone}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, null)}
              >
                <span className="dad-wf-port dad-wf-port-in" data-live={String(Boolean(sub.isTurnActive))} />
                {node.hasOut && <span className="dad-wf-port dad-wf-port-out" data-live={String(Boolean(sub.isTurnActive))} />}

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 4, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={sub.isTurnActive ? 'PASS' : isSubErr ? 'CRITICAL' : 'IDLE'} />
                    <span className="dad-pill dad-code">{sub.agentPreset || 'subagent'}</span>
                    <span className="dad-wf-node-title" title={sub.title || sub.id}>
                      {sub.title || sub.id.slice(0, 8)}
                    </span>
                  </div>
                </div>

                <div className="dad-wf-node-sub">
                  {subStatus}
                  {sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}
                  {sub.updatedAt ? ` · ${formatShortTime(sub.updatedAt)}` : ''}
                </div>
              </div>
            );
          }

          if (node.kind === 'group') {
            const { group: g, gLive, gPaused, expanded } = node;
            const seatCount = g.participantsBrief?.length || 0;
            const phaseShort = g.phase === 'blind_round'
              ? t('phaseBlind')
              : g.phase === 'free_debate'
                ? t('phaseFree')
                : g.phase === 'synthesizing'
                  ? t('phaseSynth')
                  : gPaused
                    ? t('phasePaused')
                    : g.phase === 'completed'
                      ? t('phaseCompleted')
                      : g.phase;
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind="group"
                data-tone={node.tone}
                data-current={String(Boolean(node.current))}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, () => onOpenDebate(g.id))}
              >
                <span className="dad-wf-port dad-wf-port-in" data-live={String(gLive)} />
                {node.hasOut && <span className="dad-wf-port dad-wf-port-out" data-live={String(gLive)} />}

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 4, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={gLive ? 'PASS' : gPaused ? 'WARN' : 'IDLE'} />
                    <span className="dad-pill">{t('orchUnitGroup')}</span>
                    <span className="dad-wf-node-title" title={g.topic}>{g.topic}</span>
                  </div>
                </div>

                <div className="dad-wf-node-sub" title={phaseShort}>
                  {t('stepsProgress')
                    .replace('{current}', String(g.turnCount ?? 0))
                    .replace('{max}', String(g.maxTurns ?? 6))}
                  {phaseShort ? ` · ${phaseShort}` : ''}
                </div>

                <div className="dad-space-between" style={{ gap: 4 }}>
                  {seatCount > 0 ? (
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      data-active={String(expanded)}
                      onClick={() => toggleGroupSeats(g.id)}
                    >
                      {t(expanded ? 'orchSeatsCollapse' : 'orchSeatsExpand').replace('{count}', String(seatCount))}
                    </button>
                  ) : <span />}

                  {(gLive || gPaused) && (
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      disabled={busy}
                      onClick={() => { void onDebateControl(gPaused ? 'resume' : 'pause', g.id); }}
                    >
                      {t(gPaused ? 'resumeBtn' : 'pauseBtn')}
                    </button>
                  )}
                </div>
              </div>
            );
          }

          if (node.kind === 'supervise') {
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind="supervise"
                data-tone={node.tone}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, onOpenSupervise)}
              >
                <span className="dad-wf-port dad-wf-port-in" data-live={String(Boolean(superviseState.active))} />

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 4, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={activeVerdict} />
                    <span className="dad-wf-node-title">{t('orchSuperviseTitle')}</span>
                  </div>
                  <span
                    className="dad-pill"
                    data-tone={activeVerdict === 'CRITICAL' ? 'critical' : activeVerdict === 'WARN' ? 'warn' : undefined}
                  >
                    {superviseState.active ? activeVerdict : 'OFF'}
                  </span>
                </div>

                <div className="dad-wf-node-sub" title={contractObjective || t('defaultRuleSummary')}>
                  {contractSourceGroup
                    ? t('orchSuperviseSource').replace('{topic}', contractSourceGroup.topic.slice(0, 16))
                    : (contractObjective || t('defaultRuleSummary'))}
                </div>

                <div className="dad-row" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className={`dad-btn dad-btn-xs ${superviseState.active ? 'dad-btn-primary' : ''}`}
                    disabled={busy}
                    onClick={() => { void onToggleSupervise(); }}
                  >
                    {superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}
                  </button>
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    disabled={busy || superviseState.auditing}
                    onClick={() => { void onAuditNow(); }}
                  >
                    {superviseState.auditing ? t('auditingBtn') : t('auditNowBtn')}
                  </button>
                </div>
              </div>
            );
          }

          if (node.kind === 'seat') {
            const { seat, seatDetail, parentGroupId } = node;
            const seatLive = node.tone === 'live';
            return (
              <div
                key={node.id}
                ref={el => registerNodeRef(node.id, el)}
                className="dad-wf-node"
                data-kind="seat"
                data-tone={node.tone}
                data-dragging={String(isDragging)}
                style={{ left: rect.x, top: rect.y, width: node.w, minHeight: node.h }}
                onPointerDown={ev => startNodeInteraction(ev, node, rect, () => onOpenDebate(parentGroupId))}
              >
                <span className="dad-wf-port dad-wf-port-in" data-live={String(seatLive)} />

                <div className="dad-wf-node-head">
                  <div className="dad-row" style={{ gap: 4, flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                    <span className="dad-dot" data-verdict={seatLive ? 'PASS' : 'IDLE'} />
                    <span className="dad-wf-node-title" title={seat.name}>{seat.name}</span>
                  </div>
                  {seat.isSkeptic && <span className="dad-pill" data-tone="warn">{t('skepticTag')}</span>}
                </div>

                <div className="dad-wf-node-sub" title={seatDetail || seat.model}>
                  {seatDetail || seat.model || t('orchSeatDefaultModel')}
                </div>
              </div>
            );
          }

          return null;
        })}
      </div>
    </div>
  );
}

function OrchestrationView(props) {
  const {
    t,
    nowMs,
    busy,
    defaultOrchMode = 'graph',
    activeDebateId,
    recentDebates,
    sessionOrch,
    superviseState,
    activeVerdict,
    contractObjective,
    activeContractMeta,
    recentAudits,
    streamingMap,
    activityMap,
    onOpenDebate,
    onOpenQuickSetup,
    onOpenSupervise,
    onPatchPatrol,
    onContinueDebate,
    onDebateControl,
    onToggleSupervise,
    onAuditNow,
  } = props;

  const [viewMode, setViewMode] = useState(defaultOrchMode);

  const triggerItems = useMemo(() => recentDebates.filter(d => d.isPatrol), [recentDebates]);
  const groupItems = useMemo(() => recentDebates.filter(d => !d.isPatrol), [recentDebates]);

  const botTargetIds = useMemo(() => {
    const ids = new Set();
    for (const item of triggerItems) {
      if (item.targetDebateId) ids.add(item.targetDebateId);
      for (const lid of item.linkedDebateIds || []) {
        if (lid) ids.add(lid);
      }
    }
    return ids;
  }, [triggerItems]);

  const contractSourceId = activeContractMeta?.sourceDebateId || '';
  const contractSourceGroup = useMemo(
    () => (contractSourceId ? groupItems.find(g => g.id === contractSourceId) || null : null),
    [contractSourceId, groupItems],
  );

  const mainInfo = sessionOrch?.main || null;
  const subagents = sessionOrch?.subagents || [];
  const mainVerdict = mainInfo?.isTurnActive
    ? 'PASS'
    : (mainInfo?.askedUser || mainInfo?.planActive || mainInfo?.exitedPlan)
      ? 'WARN'
      : 'IDLE';
  const mainStatusLabel = mainInfo?.isTurnActive
    ? t('orchMainRunning').replace('{turn}', String(mainInfo.turnCount || 1))
    : mainInfo?.askedUser
      ? t('orchMainYieldAsk')
      : (mainInfo?.planActive || mainInfo?.exitedPlan)
        ? t('orchMainYieldPlan')
        : mainInfo?.botPending
          ? t('orchMainBotPending')
          : t('orchMainIdle');

  const triggerLive = triggerItems.some(d => d.running || d.patrolEnabled);
  const collabLive = Boolean(
    superviseState.active
    || groupItems.some(g => g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase)),
  );

  const timelineEvents = useMemo(() => {
    const merged = [];
    for (const ev of sessionOrch?.events || []) {
      merged.push({
        id: ev.id,
        unit: ev.unit === 'subagent' ? 'subagent' : 'main',
        tone: ev.kind === 'subagent-error' ? 'critical' : undefined,
        text: ev.text,
        createdAt: ev.createdAt || '',
        debateId: ev.debateId || '',
      });
    }
    for (const d of recentDebates) {
      for (const m of d.milestones || []) {
        merged.push({
          id: m.id,
          unit: d.isBot ? 'bot' : d.isPatrol ? 'patrol' : 'group',
          tone: m.kind === 'yield' ? 'warn' : undefined,
          text: m.text,
          createdAt: m.createdAt || d.updatedAt || '',
          debateId: m.linkedDebateId || m.debateId || d.id,
        });
      }
    }
    for (const a of (recentAudits || []).slice(0, 10)) {
      merged.push({
        id: `audit_${a.id}`,
        unit: 'supervise',
        tone: a.verdict === 'CRITICAL' ? 'critical' : a.verdict === 'WARN' ? 'warn' : undefined,
        text: `[${a.verdict}] ${a.summary || ''}`,
        createdAt: a.timestamp || '',
        isSupervise: true,
      });
    }
    return merged
      .sort((x, y) => (Date.parse(y.createdAt || '') || 0) - (Date.parse(x.createdAt || '') || 0))
      .slice(0, 25);
  }, [sessionOrch?.events, recentDebates, recentAudits]);

  const unitLabelOf = (unit) => {
    if (unit === 'bot') return t('orchUnitBot');
    if (unit === 'patrol') return t('orchUnitPatrol');
    if (unit === 'subagent') return t('orchUnitSub');
    if (unit === 'group') return t('orchUnitGroup');
    if (unit === 'supervise') return t('orchUnitSupervise');
    return t('orchUnitMain');
  };

  return (
    <>
      <div className="dad-wf-header">
        <div className="dad-seg" role="tablist">
          <button
            type="button"
            className="dad-seg-btn"
            data-active={String(viewMode === 'graph')}
            onClick={() => setViewMode('graph')}
          >
            {t('orchViewGraph')}
          </button>
          <button
            type="button"
            className="dad-seg-btn"
            data-active={String(viewMode === 'list')}
            onClick={() => setViewMode('list')}
          >
            {t('orchViewList')}
          </button>
        </div>

        <div className="dad-row" style={{ gap: 4 }}>
          <button
            type="button"
            className="dad-btn dad-btn-xs"
            onClick={() => onOpenQuickSetup('bot')}
          >
            {t('orchQuickAddBot')}
          </button>
          <button
            type="button"
            className="dad-btn dad-btn-xs"
            onClick={() => onOpenQuickSetup('patrol')}
          >
            {t('orchQuickAddPatrol')}
          </button>
        </div>
      </div>

      {viewMode === 'graph' ? (
        <WorkflowCanvas
          t={t}
          nowMs={nowMs}
          busy={busy}
          activeDebateId={activeDebateId}
          triggerItems={triggerItems}
          groupItems={groupItems}
          mainInfo={mainInfo}
          mainVerdict={mainVerdict}
          mainStatusLabel={mainStatusLabel}
          subagents={subagents}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractObjective}
          contractSourceId={contractSourceId}
          contractSourceGroup={contractSourceGroup}
          streamingMap={streamingMap}
          activityMap={activityMap}
          onOpenDebate={onOpenDebate}
          onOpenQuickSetup={onOpenQuickSetup}
          onOpenSupervise={onOpenSupervise}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onDebateControl={onDebateControl}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
        />
      ) : (
      <div className="dad-orch-topology">
        {/* Layer 1: Upstream Automation Triggers (Auto-Advance Bot & Scheduled Patrol) */}
        <div className="dad-orch-lane">
          <div className="dad-space-between">
            <span className="dad-sec-title">{t('orchTriggersTitle')}</span>
            <div className="dad-row" style={{ gap: 4 }}>
              <button
                type="button"
                className="dad-btn dad-btn-xs"
                onClick={() => onOpenQuickSetup('bot')}
              >
                {t('orchQuickAddBot')}
              </button>
              <button
                type="button"
                className="dad-btn dad-btn-xs"
                onClick={() => onOpenQuickSetup('patrol')}
              >
                {t('orchQuickAddPatrol')}
              </button>
            </div>
          </div>

          {triggerItems.length === 0 ? (
            <div className="dad-subtle">{t('orchTriggersEmpty')}</div>
          ) : (
            <div className="dad-orch-grid">
              {triggerItems.map((item) => {
                const isLive = Boolean(item.running || item.patrolEnabled);
                const routeLabel = item.isBot
                  ? item.targetChannel === 'group'
                    ? t('orchRouteToGroup')
                    : item.targetChannel === 'auto'
                      ? t('orchRouteToAuto')
                      : t('orchRouteToMain')
                  : t('orchRouteToMain');
                const statusText = item.running
                  ? t(item.isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
                  : item.lastVerdict === 'DONE'
                    ? `${t('orchDoneTag')} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
                    : item.isBot
                      ? item.patrolEnabled
                        ? t('botListeningBadge')
                          .replace('{count}', String(item.patrolRunCount ?? 0))
                          .replace('{max}', String(item.patrolMaxRuns || 10))
                        : t('phaseBotIdle')
                      : item.patrolEnabled
                        ? t('patrolActiveBadge')
                          .replace('{next}', formatCountdown(item.nextRunAt, nowMs))
                          .replace('{count}', String(item.patrolRunCount ?? 0))
                          .replace('{max}', String(item.patrolMaxRuns || 12))
                        : t('phasePatrolIdle');

                return (
                  <div
                    key={item.id}
                    className="dad-orch-node"
                    data-live={String(isLive)}
                    data-current={String(item.id === activeDebateId)}
                    onClick={() => onOpenDebate(item.id)}
                  >
                    <div className="dad-space-between" style={{ flexWrap: 'nowrap' }}>
                      <div className="dad-row" style={{ flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                        <span className="dad-dot" data-verdict={isLive ? 'PASS' : 'IDLE'} />
                        <span className="dad-pill">{item.isBot ? t('orchUnitBot') : t('orchUnitPatrol')}</span>
                        <span className="dad-orch-title" title={item.topic}>{item.topic}</span>
                      </div>
                      <span className="dad-subtle dad-code">{routeLabel}</span>
                    </div>

                    <div className="dad-space-between">
                      <span className="dad-subtle">{statusText}</span>
                      <div className="dad-row" style={{ gap: 4 }} onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          disabled={busy}
                          onClick={() => { void onPatchPatrol({ enabled: !item.patrolEnabled }, item.id); }}
                        >
                          {item.isBot
                            ? t(item.patrolEnabled ? 'botPauseBtn' : 'botEnableBtn')
                            : item.patrolEnabled
                              ? t('patrolPauseBtn')
                              : t('patrolEnableBtn').replace('{min}', String(item.intervalMinutes || 5))}
                        </button>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs dad-btn-primary"
                          disabled={busy || item.running}
                          onClick={() => { void onContinueDebate(1, true, item.id); }}
                        >
                          {t(item.isBot ? 'botNowBtn' : 'patrolNowBtn')}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Directed Connector: Triggers <-> Main Session */}
        <div className="dad-orch-connector" data-live={String(triggerLive)}>
          <span className="dad-orch-edge-pill" data-live={String(triggerLive)}>
            {t('orchFlowTriggerToMain')}
          </span>
        </div>

        {/* Layer 2: Core Session Hub (Main Session + Native Subagent Children) */}
        <div className="dad-orch-lane dad-orch-lane-hub">
          <div className="dad-space-between">
            <div className="dad-row" style={{ minInlineSize: 0, flex: '1 1 auto' }}>
              <span className="dad-dot" data-verdict={mainVerdict} />
              <span className="dad-sec-title">{t('orchMainLabel')}</span>
              {mainInfo?.title && (
                <span className="dad-orch-title dad-meta" title={mainInfo.title}>
                  · {mainInfo.title}
                </span>
              )}
            </div>
            <div className="dad-row" style={{ gap: 5 }}>
              <span
                className="dad-pill"
                data-tone={mainVerdict === 'WARN' ? 'warn' : undefined}
              >
                {mainStatusLabel}
              </span>
              {(mainInfo?.turnCount || 0) > 0 && (
                <span className="dad-subtle">
                  {t('orchTurnBadge').replace('{turn}', String(mainInfo.turnCount))}
                </span>
              )}
            </div>
          </div>

          {mainInfo?.recentTools?.length > 0 && (
            <div className="dad-row" style={{ gap: 4 }}>
              {mainInfo.recentTools.map(tool => (
                <span key={tool} className="dad-pill dad-code">{tool}</span>
              ))}
            </div>
          )}

          <div className="dad-subtle">
            {t('orchSubagentsTitle').replace('{count}', String(subagents.length))}
          </div>
          {subagents.length === 0 ? (
            <div className="dad-subtle">{t('orchSubagentsEmpty')}</div>
          ) : (
            <div className="dad-orch-sublist">
              {subagents.map((sub) => {
                const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
                const subDot = sub.isTurnActive ? 'PASS' : isSubErr ? 'CRITICAL' : 'IDLE';
                const subStatus = sub.isTurnActive
                  ? t('orchSubRunning')
                  : isSubErr
                    ? t('orchSubError').replace('{reason}', sub.lastEndReason)
                    : t('orchSubDone');
                return (
                  <div key={sub.id} className="dad-orch-subitem">
                    <div className="dad-row" style={{ minInlineSize: 0, flex: '1 1 auto', flexWrap: 'nowrap' }}>
                      <span className="dad-dot" data-verdict={subDot} />
                      <span className="dad-pill dad-code">
                        {sub.agentPreset || 'subagent'}
                        {sub.delegationDepth > 1 ? ` · L${sub.delegationDepth}` : ''}
                      </span>
                      <span className="dad-orch-title" title={sub.title || sub.id}>
                        {sub.title || sub.id.slice(0, 10)}
                      </span>
                    </div>
                    <span className="dad-subtle">
                      {subStatus}
                      {sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}
                      {sub.updatedAt ? ` · ${formatShortTime(sub.updatedAt)}` : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Directed Connector: Main Session <-> Group Chats & Execution Supervisor */}
        <div className="dad-orch-connector" data-live={String(collabLive)}>
          <span className="dad-orch-edge-pill" data-live={String(collabLive)}>
            {t('orchFlowMainToCollab')}
          </span>
        </div>

        {/* Layer 3: Parallel Group Chats & Execution Supervisor */}
        <div className="dad-orch-split">
          <div className="dad-orch-lane">
            <div className="dad-space-between">
              <span className="dad-sec-title">
                {t('orchGroupsTitle').replace('{count}', String(groupItems.length))}
              </span>
              <button
                type="button"
                className="dad-btn dad-btn-xs"
                onClick={() => onOpenQuickSetup('tasks')}
              >
                {t('orchQuickAddGroup')}
              </button>
            </div>

            {groupItems.length === 0 ? (
              <div className="dad-subtle">{t('orchGroupsEmpty')}</div>
            ) : (
              groupItems.slice(0, 6).map((g) => {
                const gLive = Boolean(g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
                const gPaused = g.phase === 'paused';
                const phaseText = g.phase === 'blind_round'
                  ? t('phaseBlind')
                  : g.phase === 'free_debate'
                    ? t('phaseFree')
                    : g.phase === 'synthesizing'
                      ? t('phaseSynth')
                      : gPaused
                        ? t('phasePaused')
                        : g.phase === 'completed'
                          ? t('phaseCompleted')
                          : g.phase;
                return (
                  <div
                    key={g.id}
                    className="dad-orch-node"
                    data-live={String(gLive)}
                    data-current={String(g.id === activeDebateId)}
                    onClick={() => onOpenDebate(g.id)}
                  >
                    <div className="dad-space-between" style={{ flexWrap: 'nowrap' }}>
                      <div className="dad-row" style={{ flexWrap: 'nowrap', minInlineSize: 0, flex: '1 1 auto' }}>
                        <span className="dad-dot" data-verdict={gLive ? 'PASS' : gPaused ? 'WARN' : 'IDLE'} />
                        <span className="dad-orch-title" title={g.topic}>{g.topic}</span>
                        {g.membersCount > 0 && <span className="dad-subtle">({g.membersCount})</span>}
                      </div>
                      <div className="dad-row" style={{ gap: 3, flex: 'none' }}>
                        {botTargetIds.has(g.id) && <span className="dad-pill">{t('orchBotLinkedTag')}</span>}
                        {contractSourceId === g.id && <span className="dad-pill">{t('orchContractLinkedTag')}</span>}
                      </div>
                    </div>

                    {g.participantsBrief?.length > 0 && (
                      <div className="dad-row" style={{ gap: 4 }}>
                        {g.participantsBrief.slice(0, 4).map(p => (
                          <span key={p.id} className="dad-role-tag">
                            {p.name}{p.model ? ` · ${p.model}` : ''}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="dad-space-between">
                      <span className="dad-subtle">
                        {t('stepsProgress')
                          .replace('{current}', String(g.turnCount ?? 0))
                          .replace('{max}', String(g.maxTurns ?? 6))}
                        {phaseText ? ` · ${phaseText}` : ''}
                      </span>
                      {(gLive || gPaused) && (
                        <div className="dad-row" style={{ gap: 4 }} onClick={e => e.stopPropagation()}>
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs"
                            disabled={busy}
                            onClick={() => { void onDebateControl(gPaused ? 'resume' : 'pause', g.id); }}
                          >
                            {t(gPaused ? 'resumeBtn' : 'pauseBtn')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="dad-orch-lane">
            <div className="dad-space-between">
              <span className="dad-sec-title">{t('orchSuperviseTitle')}</span>
              {recentAudits.length > 0 && (
                <span className="dad-subtle">
                  {t('orchAuditCount').replace('{count}', String(recentAudits.length))}
                </span>
              )}
            </div>

            <div
              className="dad-orch-node"
              data-live={String(Boolean(superviseState.active))}
              onClick={onOpenSupervise}
            >
              <div className="dad-space-between">
                <span
                  className="dad-pill"
                  data-tone={activeVerdict === 'CRITICAL' ? 'critical' : activeVerdict === 'WARN' ? 'warn' : undefined}
                >
                  <span className="dad-dot" data-verdict={activeVerdict} />
                  <span>{superviseState.active ? activeVerdict : 'OFF'}</span>
                </span>
                {contractSourceGroup && (
                  <span className="dad-subtle" title={contractSourceGroup.topic}>
                    {t('orchSuperviseSource').replace('{topic}', contractSourceGroup.topic.slice(0, 18))}
                  </span>
                )}
              </div>

              <div className="dad-meta">
                {contractObjective || t('defaultRuleSummary')}
              </div>

              <div className="dad-row" style={{ gap: 5 }} onClick={e => e.stopPropagation()}>
                <button
                  type="button"
                  className={`dad-btn dad-btn-xs ${superviseState.active ? 'dad-btn-primary' : ''}`}
                  disabled={busy}
                  onClick={() => { void onToggleSupervise(); }}
                >
                  {superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}
                </button>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs"
                  disabled={busy || superviseState.auditing}
                  onClick={() => { void onAuditNow(); }}
                >
                  {superviseState.auditing ? t('auditingBtn') : t('auditNowBtn')}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* Unified Cross-Unit Orchestration Event Timeline */}
      <div className="dad-sec-title" style={{ marginTop: 2 }}>{t('orchTimelineTitle')}</div>
      {timelineEvents.length === 0 ? (
        <div className="dad-empty">{t('orchTimelineEmpty')}</div>
      ) : (
        <div className="dad-orch-timeline">
          {timelineEvents.map(ev => (
            <div key={ev.id} className="dad-orch-event">
              <div className="dad-orch-event-main">
                {ev.createdAt && (
                  <span className="dad-subtle dad-code" style={{ flex: 'none', marginTop: 1 }}>
                    {formatShortTime(ev.createdAt)}
                  </span>
                )}
                <span className="dad-pill" data-tone={ev.tone} style={{ flex: 'none' }}>
                  {unitLabelOf(ev.unit)}
                </span>
                <span className="dad-orch-event-text">{ev.text}</span>
              </div>
              {(ev.debateId || ev.isSupervise) && (
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-ghost"
                  style={{ flex: 'none' }}
                  onClick={() => {
                    if (ev.isSupervise) onOpenSupervise();
                    else if (ev.debateId) onOpenDebate(ev.debateId);
                  }}
                >
                  {t('orchJumpBtn')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function DebateWorkbenchPanel({
  scope,
  sessionId: propSessionId,
  betterSidebar,
  t: rawT,
  defaultSubTab = 'orchestrate',
  defaultOrchMode = 'graph',
  defaultCollabView = 'room',
  defaultSetupMode = 'tasks',
}) {
  const sessionId = propSessionId ?? scope?.sessionId ?? '';
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);

  useEffect(ensureStyles, []);

  const [subTab, setSubTab] = useState(defaultSubTab);
  const [collabSubView, setCollabSubView] = useState(defaultCollabView);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);

  // Overview state (pre-seeded with built-in presets for zero-flash rendering)
  const [roles, setRoles] = useState(() => BUILTIN_ROLES.map(r => ({ ...r, builtin: true })));
  const [templates, setTemplates] = useState(() => DEBATE_TEMPLATES);
  const [catalog, setCatalog] = useState({ providers: [], recentRoutes: [], mainRoute: null });
  const [settings, setSettings] = useState({ roleBindings: {}, supervisorDefaults: {} });

  // Group Chat setup & management state (defaults to identity-free Task Split mode)
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupMode, setSetupMode] = useState(defaultSetupMode);
  const [taskRows, setTaskRows] = useState(() => createInitialTaskRows(
    defaultSetupMode === 'bot'
      ? DEFAULT_BOT_TASKS
      : defaultSetupMode === 'patrol'
        ? DEFAULT_PATROL_TASKS
        : ['', ''],
  ));
  const [sharedGoalInput, setSharedGoalInput] = useState('');
  const [setupMaxTurns, setSetupMaxTurns] = useState(6);
  const [patrolIntervalInput, setPatrolIntervalInput] = useState('60');
  const [patrolMaxRunsInput, setPatrolMaxRunsInput] = useState('15');
  const [patrolRunNow, setPatrolRunNow] = useState(true);
  const [botTargetChannel, setBotTargetChannel] = useState('main');
  const [botTargetDebateId, setBotTargetDebateId] = useState('');
  const [botMaxRunsInput, setBotMaxRunsInput] = useState('10');
  const [botRunNow, setBotRunNow] = useState(true);
  const patrolIntervalMin = parsePositiveInt(patrolIntervalInput, 60, 1);
  const patrolMaxRuns = parsePositiveInt(patrolMaxRunsInput, 15, 1);
  const botMaxRuns = parsePositiveInt(botMaxRunsInput, 10, 1);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [templateId, setTemplateId] = useState(DEFAULT_TEMPLATE.id);
  const [selectedRoleIds, setSelectedRoleIds] = useState(DEFAULT_TEMPLATE.participantIds);
  const [showAllRoles, setShowAllRoles] = useState(false);
  const [topicInput, setTopicInput] = useState('');

  // Active Group Chat & WeChat/QQ view controls
  const [activeDebate, setActiveDebate] = useState(null);
  const [recentDebates, setRecentDebates] = useState([]);
  const [streamingMap, setStreamingMap] = useState({});
  const [activityMap, setActivityMap] = useState({});
  const [interjectInput, setInterjectInput] = useState('');
  const [continueSteps, setContinueSteps] = useState(4);
  const [groupDrawerOpen, setGroupDrawerOpen] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [foldedMsgIds, setFoldedMsgIds] = useState({});
  const [confirmDeleteId, setConfirmDeleteId] = useState('');

  // Supervision & Ledger state
  const [superviseState, setSuperviseState] = useState({ active: false, lastVerdict: 'IDLE', auditing: false });
  const [rulesOpen, setRulesOpen] = useState(false);
  const [contractDraft, setContractDraft] = useState({
    objective: '',
    immutablePaths: '',
    allowedPaths: '',
    lockedInvariants: '',
  });
  const [recentAudits, setRecentAudits] = useState([]);
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [activeContractMeta, setActiveContractMeta] = useState(null);
  const [sessionOrch, setSessionOrch] = useState({ main: null, subagents: [], events: [] });

  // Role-Model Binding & Custom Role state
  const [draftBindings, setDraftBindings] = useState({});
  const [draftSupDefaults, setDraftSupDefaults] = useState({
    stepAuditInterval: 4,
    autoSteerOnCritical: true,
    autoInterruptOnCritical: false,
  });
  const [newRoleName, setNewRoleName] = useState('');
  const [newRolePrompt, setNewRolePrompt] = useState('');
  const [newRoleIsSkeptic, setNewRoleIsSkeptic] = useState(false);

  const mountedRef = useRef(true);
  const chatFeedRef = useRef(null);
  const composerInputRef = useRef(null);
  const lastSseAtRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const syncContractForm = useCallback((contract) => {
    if (!contract) return;
    setContractDraft({
      objective: contract.objective || '',
      immutablePaths: (contract.immutablePaths || []).join(', '),
      allowedPaths: (contract.allowedPaths || []).join(', '),
      lockedInvariants: (contract.lockedInvariants || []).join('\n'),
    });
  }, []);

  const loadOverview = useCallback(async (explicitDebateId = '') => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callDebateRpc({
        action: 'overview',
        sessionId,
        ...(explicitDebateId ? { debateId: explicitDebateId } : {}),
      }, betterSidebar);
      if (!mountedRef.current) return;
      if (data.roles) setRoles(data.roles);
      if (data.templates) setTemplates(data.templates);
      if (data.catalog) setCatalog(data.catalog);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
        if (data.settings.supervisorDefaults) {
          setDraftSupDefaults(prev => ({ ...prev, ...data.settings.supervisorDefaults }));
        }
      }
      if (data.activeDebate !== undefined) {
        setActiveDebate(data.activeDebate);
        if (explicitDebateId) {
          setSetupOpen(false);
          setStreamingMap({});
          setActivityMap({});
        }
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (data.sessionOrchestration) setSessionOrch(data.sessionOrchestration);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.activeContract !== undefined) {
        setActiveContractMeta(data.activeContract);
        if (data.activeContract) syncContractForm(data.activeContract);
      }
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
    } catch (err) {
      if (mountedRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  }, [sessionId, betterSidebar, syncContractForm, t]);

  useEffect(() => {
    setBanner(null);
    setStreamingMap({});
    setActivityMap({});
    setConfirmDeleteId('');
    void loadOverview();
  }, [sessionId, loadOverview]);

  // Real-time SSE subscription for concurrent multi-agent streaming, activity & supervisor updates
  useEffect(() => {
    if (!sessionId || typeof EventSource === 'undefined') return undefined;
    const url = `${resolveApiUrl('agents-debate/api/stream', betterSidebar)}?sessionId=${encodeURIComponent(sessionId)}`;
    let es;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      return undefined;
    }

    es.onmessage = (ev) => {
      if (!mountedRef.current || !ev.data) return;
      let payload;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (payload.type?.startsWith('debate/')) {
        lastSseAtRef.current = Date.now();
      }

      if (payload.type === 'debate/activity' && payload.roleId) {
        setActivityMap((prev) => {
          if (!payload.detail) {
            if (!prev[payload.roleId]) return prev;
            const next = { ...prev };
            delete next[payload.roleId];
            return next;
          }
          return { ...prev, [payload.roleId]: payload };
        });
      } else if (payload.type === 'debate/stream' && payload.roleId) {
        setStreamingMap(prev => ({ ...prev, [payload.roleId]: payload }));
      } else if (payload.type === 'debate/message' && payload.message) {
        const msgRole = payload.message.roleId;
        if (msgRole) {
          setStreamingMap((prev) => {
            if (!prev[msgRole]) return prev;
            const next = { ...prev };
            delete next[msgRole];
            return next;
          });
          setActivityMap((prev) => {
            if (!prev[msgRole]) return prev;
            const next = { ...prev };
            delete next[msgRole];
            return next;
          });
        }
        setActiveDebate((prev) => {
          if (!prev || prev.id !== payload.debateId) return prev;
          if (prev.messages?.some(m => m.id === payload.message.id)) return prev;
          return {
            ...prev,
            messages: [...(prev.messages || []), payload.message],
          };
        });
      } else if (payload.type === 'debate/state' && payload.record) {
        setActiveDebate((prev) => {
          if (!prev || prev.id === payload.record.id) return payload.record;
          return prev;
        });
        setRecentDebates((prev) => {
          const prevItem = prev.find(d => d.id === payload.record.id) || null;
          const item = summarizeClientRecord(payload.record, prevItem);
          const filtered = prev.filter(d => d.id !== item.id);
          return [item, ...filtered].slice(0, 15);
        });
        if (['synthesizing', 'completed', 'paused', 'error', 'aborted'].includes(payload.phase)) {
          setStreamingMap({});
          if (payload.phase !== 'synthesizing') {
            setActivityMap({});
          }
        }
      } else if (payload.type === 'debate/deleted') {
        setActiveDebate(payload.activeDebate || null);
        setRecentDebates(prev => prev.filter(d => d.id !== payload.debateId));
        setStreamingMap({});
        setActivityMap({});
      } else if (payload.type === 'orchestration/session' && payload.sessionOrchestration) {
        setSessionOrch(payload.sessionOrchestration);
      } else if (payload.type === 'supervise/state') {
        if (payload.status) setSuperviseState(payload.status);
        if (payload.contract) {
          setActiveContractMeta(payload.contract);
          syncContractForm(payload.contract);
        }
      } else if (payload.type === 'supervise/audit' && payload.audit) {
        if (payload.status) setSuperviseState(payload.status);
        setRecentAudits(prev => [payload.audit, ...prev.filter(a => a.id !== payload.audit.id)].slice(0, 30));
      } else if (payload.type === 'supervise/ledger' && payload.entry) {
        setLedgerEntries(prev => [...prev.filter(e => e.id !== payload.entry.id), payload.entry]);
      }
    };

    return () => {
      try { es.close(); } catch { /* ignore */ }
    };
  }, [sessionId, betterSidebar, syncContractForm]);

  const isDebateRunning = Boolean(
    activeDebate && ['blind_round', 'free_debate', 'synthesizing', 'paused'].includes(activeDebate.phase),
  );

  // Fallback snapshot poll while running if SSE frames are buffered or delayed
  useEffect(() => {
    if (!sessionId || !isDebateRunning || typeof window === 'undefined' || typeof fetch !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(async () => {
      if (Date.now() - lastSseAtRef.current < 2200) return;
      try {
        const snap = await callDebateRpc({
          action: 'debate-snapshot',
          sessionId,
          debateId: activeDebate?.id || '',
        }, betterSidebar);
        if (!mountedRef.current) return;
        if (snap.activeDebate) setActiveDebate(snap.activeDebate);
        if (snap.recentDebates) setRecentDebates(snap.recentDebates);
      } catch {
        // Ignore transient poll error.
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [sessionId, isDebateRunning, activeDebate?.id, betterSidebar]);

  // Countdown clock & auto-fold older patrol rounds (reusing foldedMsgIds)
  const hasActivePatrolTimer = Boolean(
    (activeDebate?.patrol?.enabled && activeDebate?.patrol?.nextRunAt)
    || (subTab === 'orchestrate' && recentDebates.some(d => d.isPatrol && !d.isBot && d.patrolEnabled && d.nextRunAt)),
  );
  useEffect(() => {
    if (!hasActivePatrolTimer || typeof window === 'undefined') {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActivePatrolTimer]);

  const latestPatrolRound = useMemo(() => {
    let maxR = activeDebate?.patrol?.runCount || 0;
    for (const m of activeDebate?.messages || []) {
      if (m.patrolRound > maxR) maxR = m.patrolRound;
    }
    return maxR;
  }, [activeDebate?.patrol?.runCount, activeDebate?.messages]);

  useEffect(() => {
    if (latestPatrolRound <= 1) return;
    setFoldedMsgIds((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const m of activeDebate?.messages || []) {
        if (
          m.roleId !== 'system'
          && m.roleId !== 'user'
          && m.patrolRound
          && m.patrolRound < latestPatrolRound
          && prev[m.id] === undefined
        ) {
          next[m.id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeDebate?.id, latestPatrolRound, activeDebate?.messages]);

  // Smooth auto-scroll when near bottom of chat feed
  const streamingCount = Object.keys(streamingMap).length;
  const messageCount = activeDebate?.messages?.length || 0;
  useEffect(() => {
    const el = chatFeedRef.current;
    if (!el || chatCollapsed) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 140) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messageCount, streamingCount, activeDebate?.synthesis, chatCollapsed]);

  const openWorkspaceFile = useCallback((relPath) => {
    if (!relPath || !scope || typeof betterSidebar?.openFile !== 'function') return;
    const cleanPath = String(relPath).split('#')[0].trim();
    if (!cleanPath || cleanPath === '-') return;
    try {
      betterSidebar.openFile(scope, cleanPath);
    } catch {
      // Optional sidebar file opener failed.
    }
  }, [scope, betterSidebar]);

  const allModelOptions = useMemo(() => {
    const seen = new Set();
    const groups = [];
    for (const p of catalog.providers || []) {
      const items = [];
      for (const m of p.models || []) {
        const key = encodeRouteValue({ provider: p.provider, model: m.id });
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push({ value: key, label: `${p.label || p.provider} / ${m.name || m.id}` });
      }
      if (items.length > 0) {
        groups.push({ label: p.label || p.provider, items });
      }
    }

    const recentItems = [];
    for (const r of catalog.recentRoutes || []) {
      const key = encodeRouteValue(r);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      recentItems.push({ value: key, label: `${r.provider} / ${r.model}` });
    }
    if (recentItems.length > 0) {
      groups.push({ label: t('recentSessionModels'), items: recentItems });
    }
    return groups;
  }, [catalog, t]);

  const participantById = useMemo(() => {
    const map = new Map();
    for (const p of activeDebate?.participants || []) {
      map.set(p.id, p);
    }
    return map;
  }, [activeDebate?.participants]);

  const handleTemplateChange = (nextTplId) => {
    setTemplateId(nextTplId);
    setShowAllRoles(false);
    const tpl = templates.find(item => item.id === nextTplId);
    if (tpl?.participantIds) {
      setSelectedRoleIds(tpl.participantIds);
    }
    if (tpl?.defaultMaxTurns) {
      setSetupMaxTurns(tpl.defaultMaxTurns);
    }
  };

  const toggleParticipantRole = (roleId) => {
    setSelectedRoleIds((prev) => (
      prev.includes(roleId)
        ? (prev.length > 2 ? prev.filter(id => id !== roleId) : prev)
        : [...prev, roleId]
    ));
  };

  const updateTaskRow = (idx, patch) => {
    setTaskRows(prev => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const addTaskRow = () => {
    setTaskRows((prev) => {
      if (prev.length >= 6) return prev;
      return [...prev, { id: `task_${Date.now()}_${prev.length + 1}`, task: '', showModel: false, route: '' }];
    });
  };

  const removeTaskRow = (idx) => {
    setTaskRows(prev => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  };

  const handleSwitchSetupMode = (nextMode) => {
    setSetupMode(nextMode);
    const autoDefaults = new Set([...DEFAULT_PATROL_TASKS, ...DEFAULT_BOT_TASKS]);
    if (nextMode === 'patrol' || nextMode === 'bot') {
      const seed = nextMode === 'bot' ? DEFAULT_BOT_TASKS : DEFAULT_PATROL_TASKS;
      setTaskRows((prev) => {
        const firstCustom = prev.find(r => (r.task.trim() && !autoDefaults.has(r.task.trim())) || r.route);
        return firstCustom ? [firstCustom] : createInitialTaskRows(seed);
      });
    } else if (nextMode === 'tasks') {
      setTaskRows((prev) => {
        const isUnchangedAutoDefault = prev.length === 1 && autoDefaults.has(prev[0].task.trim()) && !prev[0].route;
        if (isUnchangedAutoDefault) return createInitialTaskRows();
        return prev.length < 2
          ? [...prev, { id: `task_${Date.now()}_2`, task: '', showModel: false, route: '' }]
          : prev;
      });
    }
  };

  const isSingleAutoSetup = setupMode === 'patrol' || setupMode === 'bot';
  const visibleTaskRows = isSingleAutoSetup ? taskRows.slice(0, 1) : taskRows;
  const validTaskRows = visibleTaskRows.filter(r => r.task.trim().length > 0);
  const isTaskBasedSetup = setupMode === 'tasks' || isSingleAutoSetup;
  const availableGroupChats = useMemo(
    () => recentDebates.filter(d => !d.isPatrol),
    [recentDebates],
  );
  const canStartSetup = isTaskBasedSetup
    ? validTaskRows.length > 0
    : topicInput.trim().length > 0;

  const handleStartDebate = async () => {
    if (!sessionId || !canStartSetup || busy) return;
    setBusy(true);
    setBanner(null);
    setStreamingMap({});
    setActivityMap({});
    try {
      const patrolBlock = setupMode === 'patrol'
        ? {
          patrol: {
            enabled: true,
            trigger: 'timer',
            intervalMinutes: patrolIntervalMin,
            maxRuns: patrolMaxRuns,
          },
          runImmediately: patrolRunNow,
        }
        : setupMode === 'bot'
          ? {
            patrol: {
              enabled: true,
              trigger: 'turn_end',
              targetChannel: botTargetChannel,
              targetDebateId: botTargetChannel === 'main' ? '' : botTargetDebateId,
              maxRuns: botMaxRuns,
            },
            runImmediately: botRunNow,
          }
          : {};

      const payload = isTaskBasedSetup
        ? {
          action: 'debate-start',
          sessionId,
          mode: 'tasks',
          topic: isSingleAutoSetup ? '' : sharedGoalInput.trim(),
          maxTurns: isSingleAutoSetup ? 1 : setupMaxTurns,
          agentTasks: validTaskRows.map((row, idx) => ({
            name: setupMode === 'bot'
              ? t('botAgentName')
              : setupMode === 'patrol'
                ? t('patrolAgentName')
                : t('agentLabel').replace('{num}', String(idx + 1)),
            avatar: setupMode === 'bot' ? 'Bot' : setupMode === 'patrol' ? '巡' : `A${idx + 1}`,
            task: row.task.trim(),
            route: decodeRouteValue(row.route),
          })),
          ...patrolBlock,
        }
        : {
          action: 'debate-start',
          sessionId,
          mode: 'template',
          topic: topicInput.trim(),
          templateId,
          participantIds: selectedRoleIds,
          maxTurns: setupMaxTurns,
        };

      const data = await callDebateRpc(payload, betterSidebar);
      setActiveDebate(data.activeDebate);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      setSetupOpen(false);
      setGroupDrawerOpen(false);
      setChatCollapsed(false);
      if (isTaskBasedSetup) {
        const resetSeed = setupMode === 'bot'
          ? DEFAULT_BOT_TASKS
          : setupMode === 'patrol'
            ? DEFAULT_PATROL_TASKS
            : ['', ''];
        setTaskRows(createInitialTaskRows(resetSeed));
        setSharedGoalInput('');
      } else {
        setTopicInput('');
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleContinueDebate = async (extra = continueSteps, isPatrolTick = false, targetDebateId = activeDebate?.id) => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-continue',
        sessionId,
        debateId: targetDebateId,
        extraTurns: extra,
        isPatrolTick,
      }, betterSidebar);
      if (data.activeDebate && (!activeDebate || activeDebate.id === data.activeDebate.id)) {
        setActiveDebate(data.activeDebate);
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (activeDebate?.id === targetDebateId) setChatCollapsed(false);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handlePatchPatrol = async (patrolPatch, targetDebateId = activeDebate?.id) => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: targetDebateId,
        op: 'patrol',
        patrol: patrolPatch,
      }, betterSidebar);
      if (data.activeDebate && (!activeDebate || activeDebate.id === data.activeDebate.id)) {
        setActiveDebate(data.activeDebate);
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDebate = async (targetId) => {
    if (!targetId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-delete',
        sessionId,
        debateId: targetId,
      }, betterSidebar);
      setConfirmDeleteId('');
      setActiveDebate(data.activeDebate || null);
      if (data.recentDebates) setRecentDebates(data.recentDebates);
      if (!data.activeDebate) {
        setSetupOpen(false);
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleDebateControl = async (op, targetDebateId = activeDebate?.id) => {
    if (!targetDebateId || busy) return;
    setBusy(true);
    try {
      const data = await callDebateRpc({
        action: 'debate-control',
        sessionId,
        debateId: targetDebateId,
        op,
      }, betterSidebar);
      if (data.activeDebate && (!activeDebate || activeDebate.id === data.activeDebate.id)) {
        setActiveDebate(data.activeDebate);
      }
      if (data.recentDebates) setRecentDebates(data.recentDebates);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const openDebateFromOrch = useCallback((targetId) => {
    if (!targetId) return;
    setSubTab('debate');
    setCollabSubView('room');
    setSetupOpen(false);
    setGroupDrawerOpen(false);
    setChatCollapsed(false);
    void loadOverview(targetId);
  }, [loadOverview]);

  const openQuickSetup = useCallback((mode) => {
    setSetupMode(mode);
    if (mode === 'bot') {
      setTaskRows(createInitialTaskRows(DEFAULT_BOT_TASKS));
    } else if (mode === 'patrol') {
      setTaskRows(createInitialTaskRows(DEFAULT_PATROL_TASKS));
    } else if (mode === 'tasks') {
      setTaskRows(prev => (prev.length >= 2 ? prev : createInitialTaskRows(['', ''])));
    }
    setSetupOpen(true);
    setGroupDrawerOpen(false);
    setCollabSubView('room');
    setSubTab('debate');
  }, []);

  const handleInterject = async () => {
    if (!activeDebate?.id || !interjectInput.trim() || busy) return;
    const text = interjectInput.trim();
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-interject',
        sessionId,
        debateId: activeDebate.id,
        text,
      }, betterSidebar);
      setInterjectInput('');
      setChatCollapsed(false);
      if (data.activeDebate) setActiveDebate(data.activeDebate);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleHandoff = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-handoff',
        sessionId,
        debateId: activeDebate?.id || '',
      }, betterSidebar);
      setBanner({
        error: false,
        text: data.delivered
          ? '已将群聊结论发送至主对话。'
          : '未能投递至主对话（请确认当前会话可用后重试）。',
      });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSupervise = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'supervise-toggle',
        sessionId,
        active: !superviseState.active,
      }, betterSidebar);
      if (data.status) setSuperviseState(data.status);
      if (data.contract) syncContractForm(data.contract);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveContract = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const contractPayload = {
        objective: contractDraft.objective,
        allowedPaths: contractDraft.allowedPaths,
        ...(contractDraft.immutablePaths.trim() ? { immutablePaths: contractDraft.immutablePaths } : {}),
        ...(contractDraft.lockedInvariants.trim() ? { lockedInvariants: contractDraft.lockedInvariants } : {}),
        active: superviseState.active,
      };
      const [contractRes, bindRes] = await Promise.all([
        callDebateRpc({
          action: 'contract-save',
          sessionId,
          contract: contractPayload,
        }, betterSidebar),
        callDebateRpc({
          action: 'bindings-save',
          sessionId,
          supervisorDefaults: draftSupDefaults,
        }, betterSidebar),
      ]);
      if (contractRes.activeContract) {
        setActiveContractMeta(contractRes.activeContract);
        syncContractForm(contractRes.activeContract);
      }
      if (bindRes.settings) setSettings(bindRes.settings);
      setRulesOpen(false);
      setBanner({ error: false, text: t('rulesSavedBanner') });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleAuditNow = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({ action: 'supervise-audit-now', sessionId }, betterSidebar);
      if (data.supervise) setSuperviseState(data.supervise);
      if (data.recentAudits) setRecentAudits(data.recentAudits);
      if (data.ledgerEntries) setLedgerEntries(data.ledgerEntries);
      setBanner({ error: false, text: `已完成实时巡检：${data.audit?.verdict || 'PASS'}` });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleReopenEmpirical = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'debate-reopen-empirical',
        sessionId,
        debateId: activeDebate?.id || '',
        userNote: '',
      }, betterSidebar);
      setActiveDebate(data.activeDebate);
      setSubTab('debate');
      setCollabSubView('room');
      setSetupOpen(false);
      setChatCollapsed(false);
      setBanner({ error: false, text: '已携带最新 Git Diff、巡检记录与运行日志回群继续讨论。' });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBindings = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'bindings-save',
        sessionId,
        roleBindings: draftBindings,
      }, betterSidebar);
      if (data.settings) setSettings(data.settings);
      if (data.roles) setRoles(data.roles);
      setBanner({ error: false, text: '角色模型绑定配置已保存。' });
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleAddCustomRole = async () => {
    if (!newRoleName.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const data = await callDebateRpc({
        action: 'role-add',
        sessionId,
        name: newRoleName.trim(),
        isSkeptic: newRoleIsSkeptic,
        systemPrompt: newRolePrompt.trim(),
      }, betterSidebar);
      setNewRoleName('');
      setNewRolePrompt('');
      setNewRoleIsSkeptic(false);
      if (data.roles) setRoles(data.roles);
      if (data.settings) setSettings(data.settings);
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveCustomRole = async (roleId) => {
    if (busy) return;
    setBusy(true);
    try {
      const data = await callDebateRpc({ action: 'role-remove', sessionId, roleId }, betterSidebar);
      if (data.roles) setRoles(data.roles);
      if (data.settings) {
        setSettings(data.settings);
        setDraftBindings(data.settings.roleBindings || {});
      }
    } catch (err) {
      setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const toggleMsgFold = (msgId) => {
    setFoldedMsgIds(prev => ({ ...prev, [msgId]: !prev[msgId] }));
  };

  const appendMentionToComposer = (roleId) => {
    setInterjectInput((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${roleId} `;
    });
    composerInputRef.current?.focus?.();
  };

  if (!sessionId) {
    return (
      <div className="dad-panel" data-plugin={PLUGIN_ID}>
        <div className="dad-body">
          <div className="dad-empty">{t('noSession')}</div>
        </div>
      </div>
    );
  }

  const activeTemplate = templates.find(item => item.id === templateId) ?? templates[0];
  const activeDomain = activeTemplate?.domain || 'code';
  const debateSelectableRoles = roles.filter(r => !r.isModerator && !r.isSupervisor);
  const primaryRoles = debateSelectableRoles.filter(r => (
    selectedRoleIds.includes(r.id)
    || !r.domain
    || r.domain === 'shared'
    || r.domain === 'custom'
    || r.domain === activeDomain
  ));
  const foldedCount = debateSelectableRoles.length - primaryRoles.length;
  const visibleRoles = showAllRoles ? debateSelectableRoles : primaryRoles;

  const activeVerdict = superviseState.active
    ? (superviseState.lastVerdict === 'IDLE' ? 'PASS' : superviseState.lastVerdict)
    : 'IDLE';

  const isCollabRoom = subTab === 'debate' && collabSubView === 'room';
  const showSetupView = isCollabRoom && (!activeDebate || setupOpen);
  const showChatRoom = isCollabRoom && Boolean(activeDebate) && !setupOpen;
  const isPatrolChat = Boolean(activeDebate?.patrol);
  const isBotChat = activeDebate?.patrol?.trigger === 'turn_end';

  const phaseLabel = activeDebate
    ? isPatrolChat
      ? isDebateRunning
        ? t(isBotChat ? 'phaseBotRunning' : 'phasePatrolRunning')
        : activeDebate.phase === 'aborted'
          ? t('phaseAborted')
          : activeDebate.phase === 'error'
            ? t('phaseError')
            : t(isBotChat ? 'phaseBotIdle' : 'phasePatrolIdle')
      : activeDebate.phase === 'blind_round'
        ? t('phaseBlind')
        : activeDebate.phase === 'free_debate'
          ? t('phaseFree')
          : activeDebate.phase === 'synthesizing'
            ? t('phaseSynth')
            : activeDebate.phase === 'paused'
              ? t('phasePaused')
              : activeDebate.phase === 'completed'
                ? t('phaseCompleted')
                : activeDebate.phase === 'aborted'
                  ? t('phaseAborted')
                  : t('phaseError')
    : '';

  const streamingEntries = Object.values(streamingMap).filter(
    s => !activeDebate || s.debateId === activeDebate.id,
  );
  const activityEntries = Object.values(activityMap).filter(
    a => a.detail && (!activeDebate || a.debateId === activeDebate.id) && !streamingMap[a.roleId],
  );

  const hasActiveOrch = Boolean(
    isDebateRunning
    || superviseState.active
    || sessionOrch.main?.isTurnActive
    || sessionOrch.subagents?.some(s => s.isTurnActive)
    || recentDebates.some(d => d.running || d.patrolEnabled),
  );

  return (
    <div className="dad-panel" data-plugin={PLUGIN_ID}>
      {/* Top Sub-Tab & Collaboration Toolbar */}
      <div className="dad-topbar">
        <div className="dad-tabs" role="tablist">
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'orchestrate')}
            onClick={() => setSubTab('orchestrate')}
          >
            {hasActiveOrch && <span className="dad-dot" data-verdict="PASS" />}
            <span>{t('subTabOrchestrate')}</span>
          </button>
          <button
            type="button"
            className="dad-tab"
            data-active={String(subTab === 'debate')}
            onClick={() => {
              if (subTab === 'debate' && collabSubView !== 'room') {
                setCollabSubView('room');
              } else {
                setSubTab('debate');
              }
            }}
          >
            {(isDebateRunning || superviseState.active) && (
              <span className="dad-dot" data-verdict={isDebateRunning ? 'PASS' : activeVerdict} />
            )}
            <span>{t('subTabDebate')}</span>
          </button>
        </div>

        <div className="dad-top-actions">
          {subTab === 'debate' ? (
            <>
              <button
                type="button"
                className="dad-btn"
                data-active={String(collabSubView === 'supervise')}
                onClick={() => {
                  setGroupDrawerOpen(false);
                  setCollabSubView(v => (v === 'supervise' ? 'room' : 'supervise'));
                }}
              >
                {superviseState.active && <span className="dad-dot" data-verdict={activeVerdict} />}
                <span>{t('subTabSupervise')}</span>
              </button>
              <button
                type="button"
                className="dad-btn"
                data-active={String(collabSubView === 'bindings')}
                onClick={() => {
                  setGroupDrawerOpen(false);
                  setCollabSubView(v => (v === 'bindings' ? 'room' : 'bindings'));
                }}
              >
                {t('subTabBindings')}
              </button>
              <button
                type="button"
                className="dad-btn"
                data-active={String(groupDrawerOpen && collabSubView === 'room')}
                onClick={() => {
                  if (collabSubView !== 'room') {
                    setCollabSubView('room');
                    setGroupDrawerOpen(true);
                  } else {
                    setGroupDrawerOpen(v => !v);
                  }
                }}
              >
                {t('groupManageBtn').replace('{count}', String(recentDebates.length))}
              </button>
              {(activeDebate || collabSubView !== 'room') && (
                <button
                  type="button"
                  className={`dad-btn ${(collabSubView === 'room' && setupOpen) ? '' : 'dad-btn-primary'}`}
                  onClick={() => {
                    setGroupDrawerOpen(false);
                    if (collabSubView !== 'room') {
                      setCollabSubView('room');
                      setSetupOpen(false);
                    } else {
                      setSetupOpen(v => !v);
                    }
                  }}
                >
                  {collabSubView !== 'room'
                    ? t('backToChatBtn')
                    : setupOpen
                      ? t('backToChatBtn')
                      : t('newGroupBtn')}
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="dad-btn"
                disabled={busy}
                onClick={() => { void loadOverview(); }}
              >
                {t('refresh')}
              </button>
              <button
                type="button"
                className="dad-btn dad-btn-primary"
                onClick={() => openQuickSetup('tasks')}
              >
                {t('newGroupBtn')}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Collapsible Group Session Management Drawer (Switch & Delete Sessions) */}
      {isCollabRoom && groupDrawerOpen && (
        <div className="dad-drawer">
          <div className="dad-space-between">
            <span className="dad-label">
              {t('groupDrawerTitle').replace('{count}', String(recentDebates.length))}
            </span>
            <button
              type="button"
              className="dad-btn dad-btn-xs"
              disabled={busy}
              onClick={() => { void loadOverview(); }}
            >
              {t('refresh')}
            </button>
          </div>
          {recentDebates.length === 0 ? (
            <div className="dad-subtle">{t('groupEmpty')}</div>
          ) : (
            recentDebates.map((item) => {
              const isCurrent = activeDebate?.id === item.id;
              const isItemRunning = ['blind_round', 'free_debate', 'synthesizing'].includes(item.phase);
              const askingConfirm = confirmDeleteId === item.id;
              return (
                <div
                  key={item.id}
                  className="dad-group-item"
                  data-current={String(isCurrent)}
                >
                  <button
                    type="button"
                    className="dad-group-select"
                    onClick={() => {
                      setGroupDrawerOpen(false);
                      void loadOverview(item.id);
                    }}
                  >
                    <div className="dad-row" style={{ gap: 5 }}>
                      {(isItemRunning || item.patrolEnabled) && <span className="dad-dot" data-verdict="PASS" />}
                      <span className="dad-group-title">{item.topic}</span>
                      {!item.isPatrol && item.membersCount > 0 && (
                        <span className="dad-subtle">({item.membersCount})</span>
                      )}
                    </div>
                    <div className="dad-subtle">
                      {item.isBot
                        ? t('botProgress')
                          .replace('{current}', String(item.patrolRunCount ?? 0))
                          .replace('{max}', String(item.patrolMaxRuns || 10))
                        : item.isPatrol
                          ? t('patrolProgress')
                            .replace('{current}', String(item.patrolRunCount ?? 0))
                            .replace('{max}', String(item.patrolMaxRuns || 15))
                          : t('stepsProgress')
                            .replace('{current}', String(item.turnCount ?? 0))
                            .replace('{max}', String(item.maxTurns ?? 6))}
                      {typeof item.messageCount === 'number' ? ` · ${item.messageCount} 条消息` : ''}
                      {item.updatedAt ? ` · ${formatShortTime(item.updatedAt)}` : ''}
                    </div>
                  </button>

                  <div className="dad-row" style={{ gap: 4, flex: 'none' }}>
                    {askingConfirm ? (
                      <>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs dad-btn-danger"
                          disabled={busy}
                          onClick={() => { void handleDeleteDebate(item.id); }}
                        >
                          {t('confirmDeleteBtn')}
                        </button>
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          onClick={() => setConfirmDeleteId('')}
                        >
                          {t('cancelBtn')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs dad-btn-ghost"
                        onClick={() => setConfirmDeleteId(item.id)}
                      >
                        {t('deleteGroupBtn')}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {banner && (
        <div className="dad-banner" data-error={String(Boolean(banner.error))} role="status">
          {banner.text}
        </div>
      )}

      {/* ==================== SUB-TAB 1A: WECHAT/QQ LIVE GROUP CHAT ROOM ==================== */}
      {showChatRoom && activeDebate && (
        <div className="dad-chat-shell">
          {/* Compact 2-Row Group Header */}
          <div className="dad-im-header">
            <div className="dad-space-between" style={{ flexWrap: 'nowrap' }}>
              <div className="dad-im-title-wrap">
                <span className="dad-im-title" title={activeDebate.topic}>
                  {activeDebate.topic}
                </span>
                {!isPatrolChat && (
                  <>
                    <span className="dad-subtle">
                      ({(activeDebate.participants?.length || 0) + 1})
                    </span>
                    <span className="dad-pill">
                      {t('stepsProgress')
                        .replace('{current}', String(activeDebate.turnCount ?? 0))
                        .replace('{max}', String(activeDebate.maxTurns ?? 6))}
                    </span>
                  </>
                )}
              </div>

              <div className="dad-row" style={{ gap: 4, flex: 'none' }}>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs"
                  onClick={() => setChatCollapsed(v => !v)}
                >
                  {chatCollapsed ? t('expandChatBtn') : t('collapseChatBtn')}
                </button>
                {betterSidebar?.openFile && (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    onClick={() => openWorkspaceFile(`.agents/debate/debates/${activeDebate.id}.md`)}
                  >
                    {t('openMinutesBtn')}
                  </button>
                )}
                {confirmDeleteId === activeDebate.id ? (
                  <>
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs dad-btn-danger"
                      disabled={busy}
                      onClick={() => { void handleDeleteDebate(activeDebate.id); }}
                    >
                      {t('confirmShortBtn')}
                    </button>
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      onClick={() => setConfirmDeleteId('')}
                    >
                      {t('cancelBtn')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs dad-btn-danger"
                    onClick={() => setConfirmDeleteId(activeDebate.id)}
                  >
                    {t('deleteGroupBtn')}
                  </button>
                )}
              </div>
            </div>

            <div className="dad-space-between">
              <div className="dad-row" style={{ gap: 5 }}>
                {(isDebateRunning || activeDebate.patrol?.enabled) && <span className="dad-dot" data-verdict="PASS" />}
                <span className="dad-meta">
                  {activeDebate.patrol?.enabled && !isDebateRunning
                    ? (isBotChat
                      ? t('botListeningBadge')
                        .replace('{count}', String(activeDebate.patrol.runCount ?? 0))
                        .replace('{max}', String(activeDebate.patrol.maxRuns ?? 10))
                      : t('patrolActiveBadge')
                        .replace('{next}', formatCountdown(activeDebate.patrol.nextRunAt, nowMs))
                        .replace('{count}', String(activeDebate.patrol.runCount ?? 0))
                        .replace('{max}', String(activeDebate.patrol.maxRuns ?? 15)))
                    : phaseLabel}
                </span>
              </div>

              <div className="dad-row" style={{ gap: 5 }}>
                {isPatrolChat ? (
                  <>
                    {isBotChat && (
                      <select
                        className="dad-select"
                        style={{ width: 'auto', padding: '1px 6px', fontSize: 11 }}
                        value={activeDebate.patrol?.targetChannel || 'main'}
                        disabled={busy}
                        onChange={(e) => {
                          void handlePatchPatrol({ targetChannel: e.target.value });
                        }}
                        aria-label={t('botTargetLabel')}
                      >
                        <option value="main">{t('botTargetMain')}</option>
                        <option value="group">{t('botTargetGroup')}</option>
                        <option value="auto">{t('botTargetAuto')}</option>
                      </select>
                    )}
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      disabled={busy || isDebateRunning}
                      onClick={() => { void handleContinueDebate(1, true); }}
                    >
                      {t(isBotChat ? 'botNowBtn' : 'patrolNowBtn')}
                    </button>
                    {activeDebate.patrol.enabled ? (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs"
                        disabled={busy}
                        onClick={() => { void handlePatchPatrol({ enabled: false }); }}
                      >
                        {t(isBotChat ? 'botPauseBtn' : 'patrolPauseBtn')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs dad-btn-primary"
                        disabled={busy}
                        onClick={() => {
                          void handlePatchPatrol({
                            enabled: true,
                            trigger: isBotChat ? 'turn_end' : 'timer',
                            intervalMinutes: activeDebate.patrol?.intervalMinutes || patrolIntervalMin,
                            maxRuns: activeDebate.patrol?.maxRuns || (isBotChat ? botMaxRuns : patrolMaxRuns),
                          });
                        }}
                      >
                        {isBotChat
                          ? t('botEnableBtn')
                          : t('patrolEnableBtn').replace(
                            '{min}',
                            String(activeDebate.patrol?.intervalMinutes || patrolIntervalMin),
                          )}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {isDebateRunning && (
                      <>
                        {activeDebate.phase === 'paused' ? (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs dad-btn-primary"
                            disabled={busy}
                            onClick={() => { void handleDebateControl('resume'); }}
                          >
                            {t('resumeBtn')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs"
                            disabled={busy}
                            onClick={() => { void handleDebateControl('pause'); }}
                          >
                            {t('pauseBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          disabled={busy}
                          onClick={() => { void handleDebateControl('converge'); }}
                        >
                          {t('convergeBtn')}
                        </button>
                      </>
                    )}

                    {/* Anytime Turn-Step Stepper & Continue / Extend Control */}
                    <div className="dad-stepper-group">
                      <button
                        type="button"
                        className="dad-step-op"
                        onClick={() => setContinueSteps(s => Math.max(1, s - 1))}
                        aria-label="decrease steps"
                      >
                        −
                      </button>
                      <span className="dad-step-val">
                        +{continueSteps}{t('stepsUnit')}
                      </span>
                      <button
                        type="button"
                        className="dad-step-op"
                        onClick={() => setContinueSteps(s => Math.min(20, s + 1))}
                        aria-label="increase steps"
                      >
                        +
                      </button>
                    </div>
                    <button
                      type="button"
                      className={`dad-btn dad-btn-xs ${isDebateRunning ? '' : 'dad-btn-primary'}`}
                      disabled={busy}
                      onClick={() => { void handleContinueDebate(continueSteps); }}
                    >
                      {isDebateRunning ? t('extendStepsBtn') : t('continueChatBtn')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* WeChat / QQ Message Bubble Timeline */}
          <div className="dad-chat-feed" ref={chatFeedRef}>
            {chatCollapsed ? (
              <div className="dad-collapsed-box">
                <span>
                  {t('collapsedNotice').replace(
                    '{count}',
                    String((activeDebate.messages || []).filter(m => m.roleId !== 'system').length),
                  )}
                </span>
                <button
                  type="button"
                  className="dad-btn dad-btn-xs dad-btn-primary"
                  onClick={() => setChatCollapsed(false)}
                >
                  {t('expandChatBtn')}
                </button>
              </div>
            ) : (
              <>
                <div className="dad-sys-tip">
                  {isBotChat
                    ? t('sysBotCreated').replace('{goal}', activeDebate.participants?.[0]?.task || activeDebate.topic)
                    : isPatrolChat
                      ? t('sysPatrolCreated').replace('{goal}', activeDebate.participants?.[0]?.task || activeDebate.topic)
                      : t('sysGroupCreated').replace('{count}', String(activeDebate.participants?.length || 0))}
                </div>

                {(activeDebate.messages || []).map((msg) => {
                  if (msg.roleId === 'system') {
                    return (
                      <div key={msg.id} className="dad-sys-tip">
                        <span>{msg.text}</span>
                        {msg.linkedDebateId && (
                          <button
                            type="button"
                            className="dad-pill dad-pill-link"
                            style={{ marginLeft: 6 }}
                            onClick={() => { void loadOverview(msg.linkedDebateId); }}
                          >
                            {t('viewGroupChatBtn')}
                          </button>
                        )}
                      </div>
                    );
                  }

                  if (msg.roleId === 'user') {
                    return (
                      <div key={msg.id} className="dad-msg-row-self">
                        <div className="dad-msg-main-self">
                          <div className="dad-msg-header">
                            {msg.createdAt && (
                              <span className="dad-subtle dad-code">{formatShortTime(msg.createdAt)}</span>
                            )}
                            <strong>{msg.roleName || '我'}</strong>
                          </div>
                          <div className="dad-bubble-self">
                            <div className="dad-msg-text">{msg.text}</div>
                          </div>
                        </div>
                        <span className="dad-avatar dad-avatar-self">{msg.roleAvatar || '我'}</span>
                      </div>
                    );
                  }

                  const participant = participantById.get(msg.roleId);
                  const avatarText = msg.roleAvatar
                    || participant?.avatar
                    || String(msg.roleName || msg.roleId || 'A').slice(0, 2);
                  const roleTag = isPatrolChat
                    ? ''
                    : participant?.task
                      ? participant.task
                      : msg.isBlindOpening
                        ? t('blindBadge')
                        : msg.roleId === 'skeptic'
                          ? t('skepticTag')
                          : '';
                  const isTimerPatrolMsg = (isPatrolChat && !isBotChat) || avatarText === '巡';
                  const isFolded = Boolean(foldedMsgIds[msg.id]);

                  return (
                    <div key={msg.id} className="dad-msg-row">
                      <span className="dad-avatar" title={`@${msg.roleId}`}>
                        {isTimerPatrolMsg ? <AlarmClockMiniIcon size={14} /> : avatarText}
                      </span>
                      <div className="dad-msg-main">
                        <div className="dad-msg-header">
                          <strong>{msg.roleName || msg.roleId}</strong>
                          {roleTag && (
                            <span className="dad-role-tag" title={roleTag}>
                              {roleTag}
                            </span>
                          )}
                          {msg.mentionHop > 0 && (
                            <span className="dad-role-tag">
                              {t('hopBadge')} {msg.mentionHop}/2
                            </span>
                          )}
                          {msg.createdAt && (
                            <span className="dad-subtle dad-code">{formatShortTime(msg.createdAt)}</span>
                          )}
                          <button
                            type="button"
                            className="dad-btn dad-btn-ghost"
                            onClick={() => toggleMsgFold(msg.id)}
                          >
                            {isFolded ? t('unfoldMsgBtn') : t('foldMsgBtn')}
                          </button>
                        </div>

                        <div className="dad-bubble-peer">
                          {msg.moderatorNote && !isFolded && (
                            <div className="dad-subtle">{t('moderatorPrefix')}{msg.moderatorNote}</div>
                          )}

                          {isFolded ? (
                            <div className="dad-msg-folded">{msg.text}</div>
                          ) : (
                            <div className="dad-msg-text">{msg.text}</div>
                          )}

                          {!isFolded && ((msg.verifiedCitations?.length > 0) || (msg.unverifiedClaims?.length > 0)) && (
                            <div className="dad-row" style={{ marginTop: 2 }}>
                              {(msg.verifiedCitations || []).map((vc, i) => (
                                <button
                                  key={`${vc.ref}-${i}`}
                                  type="button"
                                  className="dad-pill dad-pill-link"
                                  onClick={() => openWorkspaceFile(vc.path)}
                                  title={t('verifiedBadge')}
                                >
                                  {vc.ref}
                                </button>
                              ))}
                              {(msg.unverifiedClaims || []).map((uc, i) => (
                                <span key={`${uc.ref}-${i}`} className="dad-pill" data-tone="warn">
                                  {t('unverifiedBadge')}: {uc.ref}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Concurrent Live Streaming Bubbles */}
                {streamingEntries.map((stream) => {
                  const participant = participantById.get(stream.roleId);
                  const avatarText = stream.roleAvatar
                    || participant?.avatar
                    || String(stream.roleName || stream.roleId || 'A').slice(0, 2);
                  const isTimerPatrolStream = (isPatrolChat && !isBotChat) || avatarText === '巡';
                  return (
                    <div key={stream.tempMessageId || stream.roleId} className="dad-msg-row">
                      <span className="dad-avatar">
                        {isTimerPatrolStream ? <AlarmClockMiniIcon size={14} /> : avatarText}
                      </span>
                      <div className="dad-msg-main">
                        <div className="dad-msg-header">
                          <strong>{stream.roleName}</strong>
                          <span className="dad-role-tag">{t('speakingSuffix')}</span>
                        </div>
                        <div className="dad-bubble-peer" data-streaming="true">
                          <div className="dad-msg-text">{stream.text}</div>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Live Read-Only Evidence / Coordinator Activity Pills */}
                {activityEntries.map(act => (
                  <div key={act.roleId} className="dad-sys-tip">
                    {act.roleName} {act.detail}
                  </div>
                ))}
              </>
            )}

            {/* [群小结] Concise Group Summary Card + Direct Send to Main Session */}
            {!isPatrolChat && activeDebate.synthesis && (
              <div className="dad-summary-card">
                <div className="dad-label">{t('consensusTitle')}</div>
                <div className="dad-msg-text">{activeDebate.synthesis.recommendedDirection}</div>

                {(activeDebate.synthesis.preservedDissent?.length > 0) && (
                  <div className="dad-subbox">
                    <div className="dad-label">{t('dissentTitle')}</div>
                    {activeDebate.synthesis.preservedDissent.map((item, idx) => (
                      <div key={idx} className="dad-msg-text">- {item}</div>
                    ))}
                  </div>
                )}

                <div className="dad-row">
                  <button
                    type="button"
                    className="dad-btn dad-btn-primary"
                    disabled={busy}
                    onClick={() => { void handleHandoff(); }}
                  >
                    {t('handoffBtn')}
                  </button>
                  {!isDebateRunning && (
                    <>
                      <button
                        type="button"
                        className="dad-btn"
                        disabled={busy}
                        onClick={() => { void handleContinueDebate(continueSteps); }}
                      >
                        {t('continueMoreBtn').replace('{steps}', String(continueSteps))}
                      </button>
                      <button
                        type="button"
                        className="dad-btn"
                        disabled={busy}
                        onClick={() => { void handleReopenEmpirical(); }}
                      >
                        {t('reopenShortBtn')}
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Pinned @Agent Chat Composer (Live Interjection + Post-Completion Resume) */}
          <div className="dad-chat-composer">
            {(activeDebate.participants?.length > 1) && (
              <div className="dad-mention-bar">
                {activeDebate.participants.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className="dad-pill dad-pill-link"
                    onClick={() => appendMentionToComposer(p.id)}
                    title={p.task || p.description || p.name}
                  >
                    @{p.id} {p.name}
                  </button>
                ))}
              </div>
            )}
            <div className="dad-composer-row">
              <input
                ref={composerInputRef}
                type="text"
                className="dad-input"
                style={{ flex: 1 }}
                placeholder={
                  isBotChat
                    ? t('botInterjectPlaceholder')
                    : isPatrolChat
                      ? t('patrolInterjectPlaceholder')
                      : t('interjectPlaceholder')
                }
                value={interjectInput}
                onChange={e => setInterjectInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleInterject();
                  }
                }}
              />
              <button
                type="button"
                className="dad-btn dad-btn-primary"
                disabled={busy || !interjectInput.trim()}
                onClick={() => { void handleInterject(); }}
              >
                {t('sendInterjectBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== SCROLLABLE BODY (SETUP / SUPERVISE / BINDINGS) ==================== */}
      {!showChatRoom && (
        <div className="dad-body">
          {/* SUB-TAB 1B: NEW GROUP CHAT SETUP (IDENTITY-FREE TASK SPLIT DEFAULT) */}
          {showSetupView && (
            <div className="dad-card">
              <div className="dad-space-between">
                <div className="dad-seg" role="tablist">
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'tasks')}
                    onClick={() => handleSwitchSetupMode('tasks')}
                  >
                    {t('modeTasks')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'template')}
                    onClick={() => handleSwitchSetupMode('template')}
                  >
                    {t('modeTemplate')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'patrol')}
                    onClick={() => handleSwitchSetupMode('patrol')}
                  >
                    {t('modePatrol')}
                  </button>
                  <button
                    type="button"
                    className="dad-seg-btn"
                    data-active={String(setupMode === 'bot')}
                    onClick={() => handleSwitchSetupMode('bot')}
                  >
                    {t('modeBot')}
                  </button>
                </div>

                {activeDebate && (
                  <button
                    type="button"
                    className="dad-btn dad-btn-xs"
                    onClick={() => setSetupOpen(false)}
                  >
                    {t('backToChatBtn')}
                  </button>
                )}
              </div>

              {isTaskBasedSetup ? (
                <>
                  <div className="dad-meta">
                    {setupMode === 'bot'
                      ? t('modeBotHint')
                      : setupMode === 'patrol'
                        ? t('modePatrolHint')
                        : t('modeTasksHint')}
                  </div>

                  {visibleTaskRows.map((row, idx) => (
                    <div key={row.id} className="dad-task-row">
                      <div className="dad-task-main">
                        <span className="dad-avatar">
                          {setupMode === 'bot'
                            ? 'Bot'
                            : setupMode === 'patrol'
                              ? <AlarmClockMiniIcon size={14} />
                              : `A${idx + 1}`}
                        </span>
                        <input
                          type="text"
                          className="dad-input"
                          style={{ flex: 1 }}
                          placeholder={
                            setupMode === 'bot'
                              ? t('botGoalPlaceholder')
                              : setupMode === 'patrol'
                                ? t('patrolGoalPlaceholder')
                                : t('agentTaskPlaceholder').replace('{num}', String(idx + 1))
                          }
                          value={row.task}
                          onChange={e => updateTaskRow(idx, { task: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && canStartSetup && !busy) {
                              e.preventDefault();
                              void handleStartDebate();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          data-active={String(Boolean(row.route || row.showModel))}
                          onClick={() => updateTaskRow(idx, { showModel: !row.showModel })}
                        >
                          {t('agentModelBtn')}
                        </button>
                        {!isSingleAutoSetup && taskRows.length > 1 && (
                          <button
                            type="button"
                            className="dad-btn dad-btn-xs dad-btn-ghost"
                            onClick={() => removeTaskRow(idx)}
                            aria-label="remove agent"
                          >
                            ×
                          </button>
                        )}
                      </div>

                      {row.showModel && (
                        <select
                          className="dad-select"
                          value={row.route}
                          onChange={e => updateTaskRow(idx, { route: e.target.value })}
                        >
                          <option value="">{t('followMainModel')}</option>
                          {allModelOptions.map(group => (
                            <optgroup key={group.label} label={group.label}>
                              {group.items.map(item => (
                                <option key={item.value} value={item.value}>{item.label}</option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      )}
                    </div>
                  ))}

                  {!isSingleAutoSetup && taskRows.length < 6 && (
                    <button
                      type="button"
                      className="dad-btn"
                      onClick={addTaskRow}
                    >
                      {t('addAgentBtn')}
                    </button>
                  )}

                  {!isSingleAutoSetup && (
                    <input
                      type="text"
                      className="dad-input"
                      placeholder={t('sharedGoalPlaceholder')}
                      value={sharedGoalInput}
                      onChange={e => setSharedGoalInput(e.target.value)}
                    />
                  )}

                  {setupMode === 'patrol' && (
                    <div className="dad-subbox">
                      <div className="dad-space-between">
                        <span className="dad-meta">{t('patrolIntervalLabel')}</span>
                        <div className="dad-num-wrap">
                          <input
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            className="dad-input dad-num-input"
                            value={patrolIntervalInput}
                            aria-label={t('patrolIntervalLabel')}
                            onChange={e => setPatrolIntervalInput(e.target.value)}
                            onBlur={() => setPatrolIntervalInput(String(parsePositiveInt(patrolIntervalInput, 60, 1)))}
                          />
                          <span className="dad-meta">{t('minutesUnit')}</span>
                        </div>
                      </div>

                      <div className="dad-space-between">
                        <span className="dad-meta">{t('patrolMaxRunsLabel')}</span>
                        <div className="dad-num-wrap">
                          <input
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            className="dad-input dad-num-input"
                            value={patrolMaxRunsInput}
                            aria-label={t('patrolMaxRunsLabel')}
                            onChange={e => setPatrolMaxRunsInput(e.target.value)}
                            onBlur={() => setPatrolMaxRunsInput(String(parsePositiveInt(patrolMaxRunsInput, 15, 1)))}
                          />
                          <span className="dad-meta">{t('runsUnit')}</span>
                        </div>
                      </div>

                      <label className="dad-row dad-meta">
                        <input
                          type="checkbox"
                          checked={patrolRunNow}
                          onChange={e => setPatrolRunNow(e.target.checked)}
                        />
                        <span>{t('patrolRunNowLabel')}</span>
                      </label>
                    </div>
                  )}

                  {setupMode === 'bot' && (
                    <div className="dad-subbox">
                      <div className="dad-space-between">
                        <span className="dad-meta">{t('botTargetLabel')}</span>
                        <div className="dad-row" style={{ gap: 4 }}>
                          {[
                            { id: 'main', label: t('botTargetMain') },
                            { id: 'group', label: t('botTargetGroup') },
                            { id: 'auto', label: t('botTargetAuto') },
                          ].map(opt => (
                            <button
                              key={opt.id}
                              type="button"
                              className="dad-role-chip"
                              data-selected={String(botTargetChannel === opt.id)}
                              onClick={() => setBotTargetChannel(opt.id)}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {botTargetChannel !== 'main' && (
                        <>
                          <span className="dad-meta">{t('botGroupSelectLabel')}</span>
                          <select
                            className="dad-select"
                            value={botTargetDebateId}
                            onChange={e => setBotTargetDebateId(e.target.value)}
                          >
                            <option value="">{t('botGroupAutoOption')}</option>
                            {availableGroupChats.map(g => (
                              <option key={g.id} value={g.id}>{g.topic}</option>
                            ))}
                          </select>
                        </>
                      )}

                      <div className="dad-space-between">
                        <span className="dad-meta">{t('botMaxRunsLabel')}</span>
                        <div className="dad-num-wrap">
                          <input
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            className="dad-input dad-num-input"
                            value={botMaxRunsInput}
                            aria-label={t('botMaxRunsLabel')}
                            onChange={e => setBotMaxRunsInput(e.target.value)}
                            onBlur={() => setBotMaxRunsInput(String(parsePositiveInt(botMaxRunsInput, 10, 1)))}
                          />
                          <span className="dad-meta">{t('runsUnit')}</span>
                        </div>
                      </div>

                      <label className="dad-row dad-meta">
                        <input
                          type="checkbox"
                          checked={botRunNow}
                          onChange={e => setBotRunNow(e.target.checked)}
                        />
                        <span>{t('botRunNowLabel')}</span>
                      </label>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <span className="dad-label">{t('templateLabel')}</span>
                  <select
                    className="dad-select"
                    value={templateId}
                    onChange={e => handleTemplateChange(e.target.value)}
                  >
                    {templates.map(tpl => (
                      <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                    ))}
                  </select>

                  <div className="dad-row">
                    {visibleRoles.map((r) => {
                      const pinned = settings?.roleBindings?.[r.id];
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className="dad-role-chip"
                          data-selected={String(selectedRoleIds.includes(r.id))}
                          onClick={() => toggleParticipantRole(r.id)}
                          title={`${r.description}${pinned ? ` [${pinned.provider}/${pinned.model}]` : ''}`}
                        >
                          <span>{r.name}</span>
                          {r.isSkeptic && <span className="dad-subtle">({t('skepticTag')})</span>}
                          {pinned && <span className="dad-subtle">· {pinned.model}</span>}
                        </button>
                      );
                    })}
                    {foldedCount > 0 && (
                      <button
                        type="button"
                        className="dad-btn dad-btn-ghost"
                        onClick={() => setShowAllRoles(v => !v)}
                      >
                        {showAllRoles
                          ? t('lessRolesBtn')
                          : t('moreRolesBtn').replace('{count}', String(foldedCount))}
                      </button>
                    )}
                  </div>

                  <textarea
                    rows={3}
                    className="dad-textarea"
                    placeholder={t('topicPlaceholder')}
                    value={topicInput}
                    onChange={e => setTopicInput(e.target.value)}
                  />
                </>
              )}

              {!isSingleAutoSetup && (
                <div className="dad-space-between">
                  <span className="dad-meta">{t('maxTurnsLabel')}</span>
                  <div className="dad-stepper-group">
                    <button
                      type="button"
                      className="dad-step-op"
                      onClick={() => setSetupMaxTurns(n => Math.max(2, n - 1))}
                      aria-label="decrease max turns"
                    >
                      −
                    </button>
                    <span className="dad-step-val">
                      {setupMaxTurns} {t('stepsUnit')}
                    </span>
                    <button
                      type="button"
                      className="dad-step-op"
                      onClick={() => setSetupMaxTurns(n => Math.min(30, n + 1))}
                      aria-label="increase max turns"
                    >
                      +
                    </button>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="dad-btn dad-btn-primary"
                disabled={busy || !canStartSetup}
                onClick={() => { void handleStartDebate(); }}
              >
                {setupMode === 'bot'
                  ? t('startBotBtn').replace('{max}', String(botMaxRuns))
                  : setupMode === 'patrol'
                    ? t('startPatrolBtn').replace('{min}', String(patrolIntervalMin))
                    : (setupMode === 'tasks' ? t('startGroupBtn') : t('startDebateBtn'))
                      .replace('{turns}', String(setupMaxTurns))}
              </button>
            </div>
          )}

          {/* ==================== SUB-TAB: ORCHESTRATION VIEWER PANEL ==================== */}
          {subTab === 'orchestrate' && (
            <OrchestrationView
              t={t}
              nowMs={nowMs}
              busy={busy}
              defaultOrchMode={defaultOrchMode}
              activeDebateId={activeDebate?.id || ''}
              recentDebates={recentDebates}
              sessionOrch={sessionOrch}
              superviseState={superviseState}
              activeVerdict={activeVerdict}
              contractObjective={contractDraft.objective.trim()}
              activeContractMeta={activeContractMeta}
              recentAudits={recentAudits}
              streamingMap={streamingMap}
              activityMap={activityMap}
              onOpenDebate={openDebateFromOrch}
              onOpenQuickSetup={openQuickSetup}
              onOpenSupervise={() => {
                setSubTab('debate');
                setCollabSubView('supervise');
              }}
              onPatchPatrol={handlePatchPatrol}
              onContinueDebate={handleContinueDebate}
              onDebateControl={handleDebateControl}
              onToggleSupervise={handleToggleSupervise}
              onAuditNow={handleAuditNow}
            />
          )}

          {/* ==================== COLLABORATION SUB-VIEW: EXECUTION SUPERVISOR ==================== */}
          {subTab === 'debate' && collabSubView === 'supervise' && (
            <>
              <div className="dad-card">
                <div className="dad-space-between">
                  <div className="dad-row">
                    <button
                      type="button"
                      className={`dad-btn ${superviseState.active ? 'dad-btn-primary' : ''}`}
                      disabled={busy}
                      onClick={() => void handleToggleSupervise()}
                    >
                      <span className="dad-dot" data-verdict={activeVerdict} />
                      <span>{superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}</span>
                    </button>
                    <button
                      type="button"
                      className="dad-btn"
                      disabled={busy || superviseState.auditing}
                      onClick={() => void handleAuditNow()}
                    >
                      {superviseState.auditing ? t('auditingBtn') : t('auditNowBtn')}
                    </button>
                  </div>

                  <div className="dad-row" style={{ gap: 4 }}>
                    {ledgerEntries.length > 0 && betterSidebar?.openFile && (
                      <button
                        type="button"
                        className="dad-btn dad-btn-xs"
                        onClick={() => openWorkspaceFile('.agents/debate/ledger/EXPERIMENTS.md')}
                      >
                        {t('ledgerCountBtn').replace('{count}', String(ledgerEntries.length))}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dad-btn dad-btn-xs"
                      data-active={String(rulesOpen)}
                      onClick={() => setRulesOpen(v => !v)}
                    >
                      {t(rulesOpen ? 'rulesCloseBtn' : 'rulesOpenBtn')}
                    </button>
                  </div>
                </div>

                <div className="dad-meta">
                  {contractDraft.objective.trim() || t('defaultRuleSummary')}
                </div>

                {rulesOpen && (
                  <div className="dad-subbox">
                    <span className="dad-meta">{t('objectiveLabel')}</span>
                    <input
                      type="text"
                      className="dad-input"
                      placeholder={t('objectivePlaceholder')}
                      value={contractDraft.objective}
                      onChange={e => setContractDraft(p => ({ ...p, objective: e.target.value }))}
                    />

                    <span className="dad-meta">{t('immutableLabel')}</span>
                    <input
                      type="text"
                      className="dad-input"
                      placeholder={t('immutablePlaceholder')}
                      value={contractDraft.immutablePaths}
                      onChange={e => setContractDraft(p => ({ ...p, immutablePaths: e.target.value }))}
                    />

                    <span className="dad-meta">{t('allowedLabel')}</span>
                    <input
                      type="text"
                      className="dad-input"
                      placeholder={t('allowedPlaceholder')}
                      value={contractDraft.allowedPaths}
                      onChange={e => setContractDraft(p => ({ ...p, allowedPaths: e.target.value }))}
                    />

                    <span className="dad-meta">{t('invariantsLabel')}</span>
                    <textarea
                      rows={2}
                      className="dad-textarea"
                      value={contractDraft.lockedInvariants}
                      onChange={e => setContractDraft(p => ({ ...p, lockedInvariants: e.target.value }))}
                    />

                    <label className="dad-row dad-meta">
                      <input
                        type="checkbox"
                        checked={Boolean(draftSupDefaults.autoSteerOnCritical)}
                        onChange={e => setDraftSupDefaults(p => ({ ...p, autoSteerOnCritical: e.target.checked }))}
                      />
                      <span>{t('criticalSteerLabel')}</span>
                    </label>
                    <label className="dad-row dad-meta">
                      <input
                        type="checkbox"
                        checked={Boolean(draftSupDefaults.autoInterruptOnCritical)}
                        onChange={e => setDraftSupDefaults(p => ({ ...p, autoInterruptOnCritical: e.target.checked }))}
                      />
                      <span>{t('criticalInterruptLabel')}</span>
                    </label>

                    <div className="dad-space-between" style={{ marginTop: 2 }}>
                      <button
                        type="button"
                        className="dad-btn dad-btn-primary"
                        disabled={busy}
                        onClick={() => void handleSaveContract()}
                      >
                        {t('saveRulesBtn')}
                      </button>
                      {betterSidebar?.openFile && (
                        <button
                          type="button"
                          className="dad-btn dad-btn-xs"
                          onClick={() => openWorkspaceFile('.agents/debate/contracts/active-contract.md')}
                        >
                          {t('openContractBtn')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Live Audit Feed */}
              <div className="dad-sec-title">{t('auditFeedTitle')}</div>
              {recentAudits.length === 0 ? (
                <div className="dad-empty">{t('auditEmpty')}</div>
              ) : (
                recentAudits.map((audit) => {
                  const pillTone = audit.verdict === 'CRITICAL'
                    ? 'critical'
                    : audit.verdict === 'WARN'
                      ? 'warn'
                      : undefined;
                  return (
                    <div key={audit.id} className="dad-card">
                      <div className="dad-space-between">
                        <div className="dad-row">
                          <span className="dad-pill" data-tone={pillTone}>
                            <span className="dad-dot" data-verdict={audit.verdict} />
                            <span>{audit.verdict}</span>
                          </span>
                          <span className="dad-subtle">{formatAuditTrigger(audit.trigger, t)}</span>
                          {audit.intervened && (
                            <span className="dad-pill">
                              {audit.verdict === 'CRITICAL' ? '已自动纠偏' : '已注入提醒'}
                            </span>
                          )}
                        </div>
                        <span className="dad-subtle dad-code">{formatShortTime(audit.timestamp)}</span>
                      </div>

                      {audit.guardrailsTriggered?.length > 0 && (
                        <div className="dad-row">
                          {audit.guardrailsTriggered.map(gid => (
                            <span key={gid} className="dad-pill">
                              {t(GUARDRAIL_LABEL_KEYS[gid] || gid)}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="dad-msg-text">{audit.summary}</div>

                      {audit.evidenceRefs?.length > 0 && (
                        <div className="dad-row">
                          {audit.evidenceRefs.map((ref, idx) => (
                            <button
                              key={`${ref}-${idx}`}
                              type="button"
                              className="dad-pill dad-pill-link"
                              onClick={() => openWorkspaceFile(ref)}
                            >
                              {ref}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}

          {/* ==================== COLLABORATION SUB-VIEW: ROLE PRESETS & BINDINGS ==================== */}
          {subTab === 'debate' && collabSubView === 'bindings' && (
            <>
              <div className="dad-card">
                <div className="dad-meta">
                  {t('bindingsHint')}
                  {catalog.mainRoute && (
                    <div className="dad-subtle" style={{ marginTop: 3 }}>
                      当前主会话模型：<code className="dad-code">{catalog.mainRoute.provider}/{catalog.mainRoute.model}</code>
                    </div>
                  )}
                </div>

                {roles.map((role) => {
                  const curVal = encodeRouteValue(draftBindings[role.id]);
                  return (
                    <div key={role.id} className="dad-subbox">
                      <div className="dad-space-between">
                        <div>
                          <strong>{role.name}</strong> <span className="dad-subtle dad-code">(@{role.id})</span>
                          <div className="dad-meta">{role.description}</div>
                        </div>
                        {!role.builtin && (
                          <button
                            type="button"
                            className="dad-btn dad-btn-danger"
                            onClick={() => void handleRemoveCustomRole(role.id)}
                          >
                            {t('deleteBtn')}
                          </button>
                        )}
                      </div>

                      <select
                        className="dad-select"
                        value={curVal}
                        onChange={(e) => {
                          const decoded = decodeRouteValue(e.target.value);
                          setDraftBindings(prev => ({ ...prev, [role.id]: decoded }));
                        }}
                      >
                        <option value="">{t('followMainModel')}</option>
                        {curVal && !allModelOptions.some(g => g.items.some(i => i.value === curVal)) && (
                          <option value={curVal}>{curVal.replace(':::', ' / ')} (已固定)</option>
                        )}
                        {allModelOptions.map(group => (
                          <optgroup key={group.label} label={group.label}>
                            {group.items.map(item => (
                              <option key={item.value} value={item.value}>{item.label}</option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </div>
                  );
                })}

                <button
                  type="button"
                  className="dad-btn dad-btn-primary"
                  disabled={busy}
                  onClick={() => void handleSaveBindings()}
                >
                  {t('saveBindingsBtn')}
                </button>
              </div>

              <div className="dad-card">
                <div className="dad-label">{t('addCustomRoleTitle')}</div>
                <input
                  type="text"
                  className="dad-input"
                  placeholder={t('roleNamePlaceholder')}
                  value={newRoleName}
                  onChange={e => setNewRoleName(e.target.value)}
                />
                <textarea
                  rows={3}
                  className="dad-textarea"
                  placeholder={t('rolePromptPlaceholder')}
                  value={newRolePrompt}
                  onChange={e => setNewRolePrompt(e.target.value)}
                />
                <label className="dad-row dad-meta">
                  <input
                    type="checkbox"
                    checked={newRoleIsSkeptic}
                    onChange={e => setNewRoleIsSkeptic(e.target.checked)}
                  />
                  <span>{t('roleSkepticLabel')}</span>
                </label>
                <button
                  type="button"
                  className="dad-btn"
                  disabled={busy || !newRoleName.trim()}
                  onClick={() => void handleAddCustomRole()}
                >
                  {t('addRoleBtn')}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function buildRemoteCommandExecutor(ctx, sessionId) {
  try {
    const remoteCommands = ctx.get?.('remote.commands', false);
    if (typeof remoteCommands?.execute === 'function') {
      return async (commandLine) => {
        const result = await remoteCommands.execute(sessionId, commandLine, []);
        if (!result?.ok) {
          return `${result?.error?.message ?? 'Command failed'}`;
        }
        return null;
      };
    }
  } catch {
    // Optional remote service absent.
  }
  return undefined;
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agents-debate: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  const sidebarRef = { current: null };
  const resolveSidebar = () => {
    if (sidebarRef.current) return sidebarRef.current;
    try {
      const sb = ctx.get?.('betterSidebar', false);
      if (sb) sidebarRef.current = sb;
    } catch {
      // Optional sidebar service absent.
    }
    return sidebarRef.current;
  };

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:supervise-capsule`,
    order: 958,
    locale: LOCALE_NS,
    inject: (sessionId) => {
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      const openWorkbench = (sid) => {
        const sb = resolveSidebar();
        const targetSid = sid ?? sessionId;
        if (typeof sb?.openTab === 'function' && targetSid) {
          sb.openTab({ type: WORKBENCH_TAB_ID }, { sessionId: targetSid });
        }
      };
      return {
        sessionId,
        t,
        openWorkbench,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, SuperviseCapsuleControl));

  const registerWorkbenchTab = (betterSidebar) => {
    if (!betterSidebar || typeof betterSidebar.registerTab !== 'function') return undefined;
    sidebarRef.current = betterSidebar;
    return betterSidebar.registerTab({
      id: WORKBENCH_TAB_ID,
      kind: WORKBENCH_TAB_ID,
      title: () => t('tabTitle'),
      description: () => t('tabDesc'),
      single: true,
      order: 62,
      icon: size => <AlarmClockIcon size={size} />,
      component: (tabProps) => (
        <DebateWorkbenchPanel
          scope={tabProps?.scope}
          sessionId={tabProps?.scope?.sessionId}
          betterSidebar={betterSidebar}
          t={t}
        />
      ),
    });
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['betterSidebar'], (sbScope) => {
      try {
        sidebarRef.current = sbScope.betterSidebar;
        sbScope.effect(() => registerWorkbenchTab(sbScope.betterSidebar), 'dsh-agents-debate: workbench tab');
      } catch {
        // Optional sidebar surface unavailable.
      }
    });
  } else {
    try {
      const sb = ctx.get?.('betterSidebar', false);
      if (sb) ctx.effect(() => registerWorkbenchTab(sb), 'dsh-agents-debate: workbench tab');
    } catch {
      // Optional sidebar surface unavailable.
    }
  }
}
