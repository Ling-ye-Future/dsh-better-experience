import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createChunkLoader } from '@local/dsh-better-shared/chunk-loader';
import {
  buildRemoteCommandExecutor,
  effectiveProjectionActive as effectiveActive,
  ensureStyles,
  getComposerHubActive,
  isDocumentVisible,
  resolveComposerSessionId,
  resolveHostApiUrl,
  shallowEqual,
  subscribeComposerHubActive,
} from '@local/dsh-better-shared/client';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import capsuleCss from './toolkit-capsule.css';

const PLUGIN_ID = '@local/dsh-better-toolkit';
const LOCALE_NS = 'agentToolkit';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
const RPC_ROUTE = 'agent-toolkit/api/rpc';
const STREAM_ROUTE = 'agent-toolkit/api/stream';
export const TOOLKIT_TAB_ID = 'agent-toolkit:panel';

export const inject = ['slots', 'locale'];

function injectCapsuleStyles() {
  ensureStyles(PLUGIN_ID, capsuleCss);
}

function isChineseEnvironment() {
  const docLang = typeof document !== 'undefined' ? String(document.documentElement?.lang || '') : '';
  if (docLang) return /^zh\b/i.test(docLang);
  const navLang = typeof navigator !== 'undefined' ? String(navigator.language || '') : '';
  return /^zh\b/i.test(navLang);
}

function fallbackTranslate(key) {
  if (isChineseEnvironment()) {
    return zh.ui[key] ?? en.ui[key] ?? key;
  }
  return en.ui[key] ?? zh.ui[key] ?? key;
}

async function callToolkitRpc(payload, rpcUrl) {
  const endpoint = rpcUrl || resolveHostApiUrl(undefined, RPC_ROUTE);
  const res = await fetch(endpoint, {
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

export { effectiveActive };

export function mergeRunEvent(prev, incomingRun, delta) {
  if (!incomingRun) return prev;
  if (typeof incomingRun.text === 'string') {
    return incomingRun;
  }
  const chunk = typeof delta === 'string' ? delta : '';
  if (prev && prev.id === incomingRun.id) {
    return {
      ...prev,
      ...incomingRun,
      text: `${prev.text || ''}${chunk}`,
    };
  }
  return {
    ...incomingRun,
    text: chunk,
  };
}

function RocketIcon() {
  return (
    <svg className="dat-boost-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M9.5 2.2c2.1-.3 3.9.1 4.3.5.4.4.8 2.2.5 4.3-.4 2.3-2 4.3-4.1 5.4l-1.5-1.5-2.6-2.6-1.5-1.5c1.1-2.1 3.1-3.7 5.4-4.1ZM4.6 9.8l1.6 1.6-2.8 1.2 1.2-2.8Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ToolkitTabIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function useComposerHubActive() {
  return useSyncExternalStore(subscribeComposerHubActive, getComposerHubActive, getComposerHubActive);
}

const loadPanelChunk = createChunkLoader(
  './client.panel.js',
  chunk => typeof chunk?.ToolkitSidebarPanel === 'function',
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

export function ToolkitSidebarPanel(props) {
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
  const panel = cached ?? mod;
  if (!panel) {
    return (
      <div className="dat-panel" data-plugin={PLUGIN_ID} style={{ padding: 14, opacity: 0.7 }}>
        {props.t?.('loading') ?? 'Loading...'}
      </div>
    );
  }
  const Comp = panel.ToolkitSidebarPanel;
  return <Comp {...props} />;
}

export function BoostCapsuleControl(props) {
  const {
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    rpcUrl,
    t: rawT,
    locked = false,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : fallbackTranslate;
  const hubActive = useComposerHubActive();

  useEffect(() => {
    if (!hubActive) injectCapsuleStyles();
  }, [hubActive]);

  const projectedBoost = typeof useProjection === 'function' ? useProjection('boost') : undefined;
  const hasLiveProjection = projectedBoost !== undefined;

  const [fallbackBoost, setFallbackBoost] = useState({ active: false, pending: false });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    refreshSeqRef.current += 1;
    setFallbackBoost({ active: false, pending: false });
  }, [sessionId]);

  const refreshState = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    const reqSeq = ++refreshSeqRef.current;
    const reqSessionId = sessionId;
    try {
      const data = await callToolkitRpc({ action: 'boost-state', sessionId: reqSessionId }, rpcUrl);
      if (!mountedRef.current || refreshSeqRef.current !== reqSeq || activeSessionRef.current !== reqSessionId) return;
      if (data.config) {
        if (typeof data.config.enableBoost === 'boolean') {
          setEnabledInConfig(data.config.enableBoost);
        }
        if (typeof data.config.showBoostCapsule === 'boolean') {
          setShowCapsuleInConfig(data.config.showBoostCapsule);
        }
      }
      if (data.boost) {
        setFallbackBoost(prev => (shallowEqual(prev, data.boost) ? prev : data.boost));
      }
    } catch {
      // Ignore transient poll errors.
    }
  }, [sessionId, rpcUrl]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    let cancelled = false;
    const poll = () => { if (!cancelled) void refreshState(); };
    poll();
    if (hasLiveProjection || typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return () => {
        cancelled = true;
        refreshSeqRef.current += 1;
      };
    }
    const timer = window.setInterval(() => {
      if (isDocumentVisible()) {
        poll();
      }
    }, 3500);
    return () => {
      cancelled = true;
      refreshSeqRef.current += 1;
      window.clearInterval(timer);
    };
  }, [sessionId, hubActive, hasLiveProjection, refreshState]);

  if (hubActive || !sessionId || !enabledInConfig || !showCapsuleInConfig) return null;

  const boostView = projectedBoost ?? fallbackBoost;
  const boostOn = effectiveActive(boostView);

  const onToggle = async () => {
    if (busy || locked) return;
    const desired = !boostOn;
    setBusy(true);
    try {
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(desired ? '/boost' : '/boost off');
        if (err) throw new Error(err);
        if (!hasLiveProjection && mountedRef.current) await refreshState();
      } else if (typeof fetch === 'function') {
        const data = await callToolkitRpc({ action: 'boost-toggle', sessionId, active: desired }, rpcUrl);
        if (mountedRef.current && data.boost) {
          setFallbackBoost(prev => (shallowEqual(prev, data.boost) ? prev : data.boost));
        }
      }
    } catch {
      // Keep current state on error.
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const title = `${boostOn ? t('boostTitleOn') : t('boostTitleOff')}${boostView?.pending ? t('pendingSuffix') : ''}`;

  return (
    <span className="dat-capsule-wrap" data-plugin={PLUGIN_ID}>
      <button
        type="button"
        className="dat-boost-btn"
        data-active={String(boostOn)}
        aria-pressed={boostOn}
        title={title}
        disabled={busy || Boolean(locked)}
        onMouseDown={(e) => { if (e.button === 0) e.preventDefault(); }}
        onClick={() => { void onToggle(); }}
      >
        <span
          className="dsh-sdot"
          data-tone={boostOn ? 'warn' : undefined}
          data-pending={boostView?.pending ? 'true' : undefined}
          aria-hidden="true"
        />
        <RocketIcon />
        <span>{t('boostLabel')}</span>
      </button>
    </span>
  );
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agent-toolkit: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);
  const rpcUrl = resolveHostApiUrl(ctx, RPC_ROUTE);

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:boost`,
    order: 955,
    locale: LOCALE_NS,
    inject: (rawSessionId) => {
      const sessionId = resolveComposerSessionId(ctx, rawSessionId);
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      return {
        sessionId,
        rpcUrl,
        t,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, BoostCapsuleControl));

  const registerSidebarTab = (betterSidebar) => {
    if (!betterSidebar || typeof betterSidebar.registerTab !== 'function') return undefined;
    const sidebarRpcUrl = resolveHostApiUrl({ betterSidebar }, RPC_ROUTE);
    const sidebarStreamUrl = resolveHostApiUrl({ betterSidebar }, STREAM_ROUTE);
    return betterSidebar.registerTab({
      id: TOOLKIT_TAB_ID,
      kind: TOOLKIT_TAB_ID,
      title: () => t('tabTitle'),
      description: () => t('tabDesc'),
      single: true,
      order: 65,
      icon: size => <ToolkitTabIcon size={size} />,
      component: (tabProps) => {
        const sid = tabProps?.scope?.sessionId;
        const executeCommand = sid ? buildRemoteCommandExecutor(ctx, sid) : undefined;
        return (
          <ToolkitSidebarPanel
            scope={tabProps?.scope}
            sessionId={sid}
            betterSidebar={betterSidebar}
            executeCommand={executeCommand}
            rpcUrl={sidebarRpcUrl}
            streamUrl={sidebarStreamUrl}
            contexts={[tabProps?.ctx, ctx]}
            visible={tabProps?.visible !== false}
            t={t}
          />
        );
      },
    });
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['betterSidebar'], (sbScope) => {
      try {
        sbScope.effect(() => registerSidebarTab(sbScope.betterSidebar), 'dsh-agent-toolkit: better-sidebar tab');
      } catch {
        // Optional surface unavailable.
      }
    });
  } else {
    try {
      const sb = ctx.get?.('betterSidebar', false);
      if (sb) ctx.effect(() => registerSidebarTab(sb), 'dsh-agent-toolkit: better-sidebar tab');
    } catch {
      // Optional surface unavailable.
    }
  }
}
