import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createChunkLoader } from '@local/dsh-better-shared/chunk-loader';
import {
  buildRemoteCommandExecutor,
  ensureStyles,
  getComposerHubActive,
  isDocumentVisible,
  resolveComposerSessionId,
  resolveHostApiUrl,
  shallowEqual,
  subscribeComposerHubActive,
  subscribeDocumentVisibility,
} from '@local/dsh-better-shared/client';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { CHECKPOINT_KIND, checkpointDefinition } from './checkpoint.js';
import shellCss from './styles-shell.css';
import { BetterAutomationIcon, BetterAutomationMiniIcon } from './ui/icons.jsx';
export { clearLocatedCheckpointFlash, locateConversationCheckpoint } from './checkpoint-navigation.js';

const PLUGIN_ID = '@local/dsh-better-automation';
const LOCALE_NS = 'agentsDebate';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
export const WORKBENCH_TAB_ID = 'agents-debate:workbench';
const VALID_SUB_TABS = new Set(['orchestrate', 'debate', 'automation', 'supervise', 'bindings']);

export const inject = ['slots', 'locale'];

function injectShellStyles() {
  ensureStyles(PLUGIN_ID, shellCss);
}

const loadPanelChunk = createChunkLoader(
  './client.panel.js',
  chunk => typeof chunk?.DebateWorkbenchPanel === 'function',
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

function useAutomationPanelChunk() {
  const cached = loadPanelChunk.getCached();
  const [mod, setMod] = useState(cached);
  useEffect(() => {
    if (cached) return undefined;
    let cancelled = false;
    loadPanelChunk().then(
      loaded => { if (!cancelled) setMod(loaded); },
      () => { /* fallback handled by loading shell */ },
    );
    return () => { cancelled = true; };
  }, [cached]);
  return cached ?? mod;
}

export function DebateWorkbenchPanel(props) {
  const panel = useAutomationPanelChunk();
  if (!panel) {
    return (
      <div className="dad-panel" style={{ padding: 14, opacity: 0.7 }}>
        {props.t?.('loading') ?? 'Loading...'}
      </div>
    );
  }
  const Comp = panel.DebateWorkbenchPanel;
  return <Comp {...props} />;
}

export function CollaborationView(props) {
  const panel = useAutomationPanelChunk();
  if (!panel?.CollaborationView) return null;
  const Comp = panel.CollaborationView;
  return <Comp {...props} />;
}

export function LinkedSessionChips(props) {
  const panel = useAutomationPanelChunk();
  if (!panel?.LinkedSessionChips) return null;
  const Comp = panel.LinkedSessionChips;
  return <Comp {...props} />;
}

export function buildOrchestrationModel(...args) {
  const panel = loadPanelChunk.getCached();
  if (typeof panel?.buildOrchestrationModel === 'function') {
    return panel.buildOrchestrationModel(...args);
  }
  return { nodes: [], edges: [] };
}

export function computeFitViewport(...args) {
  const panel = loadPanelChunk.getCached();
  if (typeof panel?.computeFitViewport === 'function') {
    return panel.computeFitViewport(...args);
  }
  return { x: 0, y: 0, scale: 1 };
}

export function buildSubagentChatResource(...args) {
  const panel = loadPanelChunk.getCached();
  if (typeof panel?.buildSubagentChatResource === 'function') {
    return panel.buildSubagentChatResource(...args);
  }
  return null;
}

export function openSubagentInSidebar(...args) {
  const panel = loadPanelChunk.getCached();
  if (typeof panel?.openSubagentInSidebar === 'function') {
    return panel.openSubagentInSidebar(...args);
  }
  return false;
}

function resolveApiUrl(subPath, betterSidebar) {
  try {
    return resolveHostApiUrl(betterSidebar ? { betterSidebar } : undefined, subPath);
  } catch {
    return resolveHostApiUrl(undefined, subPath);
  }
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

function useComposerHubActive() {
  return useSyncExternalStore(subscribeComposerHubActive, getComposerHubActive, getComposerHubActive);
}

function checkpointName(t, { isBot, round }) {
  const mode = t(isBot ? 'modeBot' : 'modePatrol');
  return round > 0 ? `${mode} · ${t(isBot ? 'checkpointBotRound' : 'checkpointPatrolRound').replace('{round}', String(round))}` : mode;
}

export function CheckpointRow({ node, checkpointSessionId, t }) {
  useEffect(injectShellStyles, []);
  const { id, kind, round, mode, excerpt, time, queued } = node.data;
  const status = queued ? 'checkpointQueued' : mode === 'inject' ? 'checkpointSilent' : 'checkpointDelivered';
  const date = new Date(time);
  const validTime = time != null && Number.isFinite(date.getTime());
  const name = checkpointName(t, { isBot: kind === 'bot', round });
  return (
    <div
      tabIndex={-1}
      role="group"
      aria-label={name}
      className="dad-main-checkpoint"
      data-dad-checkpoint-id={id}
      data-dad-checkpoint-session={checkpointSessionId}
      data-mode={mode}
    >
      <div className="dad-main-checkpoint-head">
        <span className="dad-main-checkpoint-dot" aria-hidden="true" />
        <strong>{name}</strong>
        <span className="dad-main-checkpoint-badge">{t(status)}</span>
        {validTime && <time dateTime={date.toISOString()}>{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
      </div>
      {excerpt && <div className="dad-main-checkpoint-text">{excerpt}</div>}
    </div>
  );
}

function normalizeCapsuleSupervise(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    active: Boolean(raw.active),
    lastVerdict: raw.lastVerdict || 'IDLE',
    auditing: Boolean(raw.auditing),
    pendingWarningsCount: Number(raw.pendingWarningsCount) || 0,
  };
}

function normalizeCapsuleDebate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    running: Boolean(raw.running),
    paused: Boolean(raw.paused),
    patrolActive: Boolean(raw.patrolActive),
    debateId: raw.debateId ?? null,
    phase: raw.phase ?? null,
  };
}

const CAPSULE_ACTIVE_POLL_MS = 4000;
const CAPSULE_IDLE_POLL_MS = 15_000;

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

  useEffect(() => {
    if (!hubActive) injectShellStyles();
  }, [hubActive]);

  const projected = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const [liveState, setLiveState] = useState({ active: false, lastVerdict: 'IDLE', auditing: false, pendingWarningsCount: 0 });
  const [debateLive, setDebateLive] = useState({ running: false, paused: false, patrolActive: false, debateId: null, phase: null });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [debateEnabledInConfig, setDebateEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);

  const mountedRef = useRef(true);
  const pollSeqRef = useRef(0);
  const rescheduleRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const isCapsuleActive = Boolean(
    liveState.active
    || projected?.active
    || liveState.auditing
    || debateLive?.running
    || debateLive?.paused
    || debateLive?.patrolActive,
  );
  const pollIntervalRef = useRef(isCapsuleActive ? CAPSULE_ACTIVE_POLL_MS : CAPSULE_IDLE_POLL_MS);
  const prevCapsuleActiveRef = useRef(isCapsuleActive);
  pollIntervalRef.current = isCapsuleActive ? CAPSULE_ACTIVE_POLL_MS : CAPSULE_IDLE_POLL_MS;

  useEffect(() => {
    if (!prevCapsuleActiveRef.current && isCapsuleActive) {
      rescheduleRef.current?.();
    }
    prevCapsuleActiveRef.current = isCapsuleActive;
  }, [isCapsuleActive]);

  const refreshCapsule = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function' || !isDocumentVisible()) return;
    const reqSeq = ++pollSeqRef.current;
    try {
      const data = await callDebateRpc({ action: 'capsule-state', sessionId });
      if (!mountedRef.current || reqSeq !== pollSeqRef.current) return;
      if (data.config) {
        if (typeof data.config.enableSupervisor === 'boolean') {
          setEnabledInConfig(prev => (prev === data.config.enableSupervisor ? prev : data.config.enableSupervisor));
        }
        if (typeof data.config.enableDebate === 'boolean') {
          setDebateEnabledInConfig(prev => (prev === data.config.enableDebate ? prev : data.config.enableDebate));
        }
        if (typeof data.config.showSuperviseCapsule === 'boolean') {
          setShowCapsuleInConfig(prev => (prev === data.config.showSuperviseCapsule ? prev : data.config.showSuperviseCapsule));
        }
      }
      const nextSup = normalizeCapsuleSupervise(data.supervise);
      if (nextSup) {
        setLiveState(prev => (shallowEqual(prev, nextSup) ? prev : nextSup));
      }
      const nextDebate = normalizeCapsuleDebate(data.debate);
      if (nextDebate) {
        setDebateLive(prev => (shallowEqual(prev, nextDebate) ? prev : nextDebate));
      }
    } catch {
      // Ignore transient poll error.
    }
  }, [sessionId]);

  useEffect(() => {
    pollSeqRef.current += 1;
    if (!sessionId || hubActive) return undefined;
    let disposed = false;
    let timer = null;

    const clearTimer = () => {
      if (timer !== null && typeof window !== 'undefined') {
        window.clearTimeout(timer);
      }
      timer = null;
    };

    const scheduleNext = () => {
      clearTimer();
      if (disposed || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
      if (!isDocumentVisible()) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (disposed || !isDocumentVisible()) return;
        void refreshCapsule().finally(scheduleNext);
      }, pollIntervalRef.current);
    };

    rescheduleRef.current = scheduleNext;

    if (isDocumentVisible()) {
      void refreshCapsule().finally(scheduleNext);
    }

    const unsubVis = subscribeDocumentVisibility(() => {
      if (disposed) return;
      if (isDocumentVisible()) {
        clearTimer();
        void refreshCapsule().finally(scheduleNext);
      } else {
        clearTimer();
      }
    });

    return () => {
      disposed = true;
      if (rescheduleRef.current === scheduleNext) {
        rescheduleRef.current = null;
      }
      clearTimer();
      unsubVis();
    };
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
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(desired ? '/supervise on' : '/supervise off').catch(e => String(e));
        if (!err) {
          setLiveState(prev => ({ ...prev, active: desired }));
          void refreshCapsule();
          return;
        }
      }
      const data = await callDebateRpc({ action: 'supervise-toggle', sessionId, active: desired });
      const nextSup = normalizeCapsuleSupervise(data.status);
      if (nextSup) setLiveState(prev => (shallowEqual(prev, nextSup) ? prev : nextSup));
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
          <BetterAutomationMiniIcon size={13} />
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

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agents-debate: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.inject?.(['uiConversation'], scope => {
    scope.effect(() => scope.uiConversation.events.register(checkpointDefinition), 'dsh-better-automation: checkpoint events');
    const slot = 'conversation.chat.node';
    scope.slots.inject(slot, () => scope.slots.register({
      name: slot, key: CHECKPOINT_KIND, locale: LOCALE_NS,
      inject: checkpointSessionId => ({ checkpointSessionId, t }),
    }, CheckpointRow));
  });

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
    inject: (rawSessionId) => {
      const sessionId = resolveComposerSessionId(ctx, rawSessionId);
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
      icon: size => <BetterAutomationIcon size={size} />,
      component: (tabProps) => {
        const rawSubTab = tabProps?.tab?.subTab ?? tabProps?.subTab;
        const initialSubTab = typeof rawSubTab === 'string' && VALID_SUB_TABS.has(rawSubTab.trim())
          ? rawSubTab.trim()
          : undefined;
        return (
          <DebateWorkbenchPanel
            scope={tabProps?.scope}
            rootCtx={tabProps?.ctx ?? ctx}
            sessionId={tabProps?.scope?.sessionId}
            betterSidebar={betterSidebar}
            onSubagentJump={tabProps?.onSubagentJump}
            {...(initialSubTab ? { defaultSubTab: initialSubTab } : {})}
            t={t}
          />
        );
      },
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
