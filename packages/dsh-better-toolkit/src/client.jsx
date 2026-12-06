import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
  subscribeDocumentVisibility,
} from '@local/dsh-better-shared/client';
import { copyTextFallback, insertTextIntoComposer } from '@local/dsh-better-shared/composer-bridge';
import {
  buildModelOptionGroups,
  decodeRouteValue,
  encodeRouteValue,
  ModelRouteSelect,
} from '@local/dsh-better-shared/model-select';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import css from './toolkit.css';

const PLUGIN_ID = '@local/dsh-better-toolkit';
const LOCALE_NS = 'agentToolkit';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
const RPC_ROUTE = 'agent-toolkit/api/rpc';
const STREAM_ROUTE = 'agent-toolkit/api/stream';
export const TOOLKIT_TAB_ID = 'agent-toolkit:panel';

export const inject = ['slots', 'locale'];

const COMBINED_CSS = `${minimalistCss}\n${css}`;

function injectStyles() {
  ensureStyles(PLUGIN_ID, COMBINED_CSS);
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

function sameJsonValue(a, b) {
  if (Object.is(a, b)) return true;
  if (shallowEqual(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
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

  useEffect(injectStyles, []);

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

function formatShortTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

const FILE_LINK_TOKEN_RE = /\[([^\]]+)\]\(([^)\s]+)\)|`([a-zA-Z0-9._/\-\\]+\.[a-zA-Z0-9]{1,10}(?:#L\d+(?:-L?\d+)?)?)`/g;

function parseFileAnchor(rawHref) {
  const cleaned = String(rawHref ?? '').trim().replace(/^file:\/\/\/?/i, '');
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return null;
  const hashIdx = cleaned.indexOf('#');
  const relPath = (hashIdx >= 0 ? cleaned.slice(0, hashIdx) : cleaned).replace(/^\.\//, '');
  if (!relPath || relPath.startsWith('..') || !/[./\\]/.test(relPath)) return null;
  let line;
  if (hashIdx >= 0) {
    const m = /^L?(\d+)/i.exec(cleaned.slice(hashIdx + 1));
    if (m) line = Number(m[1]);
  }
  return { relPath, line };
}

function renderReportWithFileLinks(text, onOpenFile) {
  const lines = String(text ?? '').split(/\r?\n/);
  return lines.map((lineText, lineIdx) => {
    const nodes = [];
    let last = 0;
    FILE_LINK_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = FILE_LINK_TOKEN_RE.exec(lineText)) !== null) {
      if (m.index > last) nodes.push(lineText.slice(last, m.index));
      const label = m[1] || m[3];
      const target = m[2] || m[3];
      const parsed = parseFileAnchor(target);
      if (parsed && typeof onOpenFile === 'function') {
        nodes.push(
          <button
            key={`l-${lineIdx}-${m.index}`}
            type="button"
            className="dat-link-btn dat-inline-link"
            onClick={() => onOpenFile(parsed.relPath, parsed.line)}
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(m[0]);
      }
      last = m.index + m[0].length;
    }
    if (last < lineText.length) nodes.push(lineText.slice(last));
    return (
      <div key={`row-${lineIdx}`} className="dat-report-line">
        {nodes.length > 0 ? nodes : '\u00a0'}
      </div>
    );
  });
}

export function ToolkitSidebarPanel({
  scope,
  sessionId: propSessionId,
  betterSidebar,
  executeCommand,
  rpcUrl,
  streamUrl,
  contexts = [],
  visible = true,
  t: rawT,
}) {
  const sessionId = propSessionId ?? scope?.sessionId;
  const t = typeof rawT === 'function' ? rawT : fallbackTranslate;

  useEffect(injectStyles, []);

  const [section, setSection] = useState('checkpoints');
  const [config, setConfig] = useState({
    enableCheckpoints: true,
    enableReview: true,
    enableMemory: true,
  });
  const [ckptState, setCkptState] = useState({ available: true, checkpoints: [] });
  const [memoryState, setMemoryState] = useState({ agentsExists: false, preferences: [], rules: [] });
  const [modelSettings, setModelSettings] = useState({ reviewModel: null, memoryModel: null });
  const [catalog, setCatalog] = useState({
    llmAvailable: true,
    providers: [],
    providersLoaded: false,
    recentRoutes: [],
    mainRoute: null,
  });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [reviewRun, setReviewRun] = useState(null);
  const [memoryRun, setMemoryRun] = useState(null);
  const [memoryDraftText, setMemoryDraftText] = useState('');
  const [memoryDraftFile, setMemoryDraftFile] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [expandedDiff, setExpandedDiff] = useState(null);
  const [confirmingId, setConfirmingId] = useState('');
  const [confirmingRule, setConfirmingRule] = useState('');
  const [reviewScope, setReviewScope] = useState('uncommitted');
  const [reviewTarget, setReviewTarget] = useState('');
  const [reviewFocus, setReviewFocus] = useState('');
  const [memInput, setMemInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);
  const mountedRef = useRef(true);
  const panelRef = useRef(null);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const overviewSeqRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const diffReqSeqRef = useRef(0);
  const catalogFetchRef = useRef({ sessionId: '', loaded: false, inFlight: false });
  const overviewInFlightRef = useRef(null);
  const sseConnectedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    if (overviewInFlightRef.current?.sessionId === sessionId) {
      return overviewInFlightRef.current.promise;
    }
    const reqSeq = ++overviewSeqRef.current;
    const reqSessionId = sessionId;
    const promise = (async () => {
      try {
        const data = await callToolkitRpc({ action: 'overview', sessionId: reqSessionId }, rpcUrl);
        if (!mountedRef.current || overviewSeqRef.current !== reqSeq || activeSessionRef.current !== reqSessionId) return;
        if (data.config) {
          setConfig((prev) => {
            const next = { ...prev, ...data.config };
            return shallowEqual(prev, next) ? prev : next;
          });
        }
        if (data.checkpoints) {
          setCkptState(prev => (sameJsonValue(prev, data.checkpoints) ? prev : data.checkpoints));
        }
        if (data.memory) {
          setMemoryState(prev => (sameJsonValue(prev, data.memory) ? prev : data.memory));
        }
        if (data.modelSettings) {
          setModelSettings(prev => (sameJsonValue(prev, data.modelSettings) ? prev : data.modelSettings));
        }
        if (data.catalog) {
          setCatalog((prev) => {
            const next = {
              ...prev,
              ...data.catalog,
              providers: data.catalog.providersLoaded
                ? (data.catalog.providers || [])
                : (data.catalog.providers?.length ? data.catalog.providers : prev.providers),
            };
            return sameJsonValue(prev, next) ? prev : next;
          });
          if (data.catalog.providersLoaded) {
            catalogFetchRef.current = { sessionId: reqSessionId, loaded: true, inFlight: false };
          }
        }
      } catch (err) {
        if (mountedRef.current && overviewSeqRef.current === reqSeq && activeSessionRef.current === reqSessionId) {
          setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
        }
      } finally {
        if (overviewInFlightRef.current?.promise === promise) {
          overviewInFlightRef.current = null;
        }
      }
    })();
    overviewInFlightRef.current = { sessionId: reqSessionId, promise };
    return promise;
  }, [sessionId, rpcUrl, t]);

  const ensureCatalogLoaded = useCallback(async (forceRefresh = false) => {
    if (!sessionId || typeof fetch !== 'function') return;
    const st = catalogFetchRef.current;
    if (!forceRefresh && st.sessionId === sessionId && (st.loaded || st.inFlight)) return;
    const reqSeq = ++catalogSeqRef.current;
    const reqSessionId = sessionId;
    catalogFetchRef.current = { sessionId: reqSessionId, loaded: false, inFlight: true };
    setCatalogLoading(true);
    try {
      const data = await callToolkitRpc({
        action: 'catalog-list',
        sessionId: reqSessionId,
        ...(forceRefresh ? { forceRefresh: true } : {}),
      }, rpcUrl);
      if (!mountedRef.current || catalogSeqRef.current !== reqSeq || activeSessionRef.current !== reqSessionId) return;
      if (data.catalog) {
        setCatalog(data.catalog);
        catalogFetchRef.current = { sessionId: reqSessionId, loaded: true, inFlight: false };
      } else {
        catalogFetchRef.current = { sessionId: reqSessionId, loaded: false, inFlight: false };
      }
    } catch {
      if (catalogSeqRef.current === reqSeq && activeSessionRef.current === reqSessionId) {
        catalogFetchRef.current = { sessionId: reqSessionId, loaded: false, inFlight: false };
      }
    } finally {
      if (mountedRef.current && catalogSeqRef.current === reqSeq && activeSessionRef.current === reqSessionId) {
        setCatalogLoading(false);
      }
    }
  }, [sessionId, rpcUrl]);

  useEffect(() => {
    overviewSeqRef.current += 1;
    catalogSeqRef.current += 1;
    diffReqSeqRef.current += 1;
    overviewInFlightRef.current = null;
    setCatalogLoading(false);
    setExpandedDiff(null);
    setConfirmingId('');
    setConfirmingRule('');
    setBanner(null);
    setReviewRun(null);
    setMemoryRun(null);
    setMemoryDraftText('');
    setMemoryDraftFile('');
    catalogFetchRef.current = { sessionId: sessionId || '', loaded: false, inFlight: false };
    void loadOverview();
  }, [sessionId, loadOverview]);

  useEffect(() => {
    if (section === 'review' || section === 'memory') {
      void ensureCatalogLoaded();
    }
  }, [section, ensureCatalogLoaded]);

  // Real-time SSE stream for custom-model review / memory runs (supports incremental delta chunks)
  const applyRunUpdate = useCallback((run, delta) => {
    if (!run || !mountedRef.current) return;
    if (run.kind === 'review') {
      setReviewRun(prev => mergeRunEvent(prev, run, delta));
    } else if (run.kind === 'memory') {
      setMemoryRun(prev => mergeRunEvent(prev, run, delta));
      if (run.status === 'done') {
        if (typeof run.text === 'string') {
          setMemoryDraftText(run.text);
        }
        if (run.mode === 'learn' && run.suggestedMeta?.fileName) {
          setMemoryDraftFile(run.suggestedMeta.fileName);
        }
      }
    }
  }, []);

  const activeReviewRunId = reviewRun?.status === 'running' ? reviewRun.id : '';
  const activeMemoryRunId = memoryRun?.status === 'running' ? memoryRun.id : '';
  const hasActiveRun = Boolean(activeReviewRunId || activeMemoryRunId);

  // Open SSE lazily only while a review/memory run is active, and close it once idle.
  useEffect(() => {
    sseConnectedRef.current = false;
    if (!sessionId || !hasActiveRun || typeof EventSource === 'undefined') return undefined;
    const base = streamUrl || resolveHostApiUrl({ betterSidebar }, STREAM_ROUTE);
    const url = `${base}${base.includes('?') ? '&' : '?'}sessionId=${encodeURIComponent(sessionId)}`;
    let es;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      return undefined;
    }
    const onOpen = () => {
      sseConnectedRef.current = true;
    };
    const onError = () => {
      sseConnectedRef.current = false;
    };
    const onMessage = (ev) => {
      sseConnectedRef.current = true;
      try {
        const parsed = JSON.parse(ev.data);
        if (parsed?.type === 'toolkit/run' && parsed.run) {
          applyRunUpdate(parsed.run, parsed.delta);
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    };
    es.addEventListener('open', onOpen);
    es.addEventListener('connected', onOpen);
    es.addEventListener('error', onError);
    es.addEventListener('message', onMessage);
    return () => {
      sseConnectedRef.current = false;
      es.removeEventListener('open', onOpen);
      es.removeEventListener('connected', onOpen);
      es.removeEventListener('error', onError);
      es.removeEventListener('message', onMessage);
      es.close();
    };
  }, [sessionId, hasActiveRun, streamUrl, betterSidebar, applyRunUpdate]);

  // Fallback poll while direct LLM runs are active ONLY when SSE is not connected.
  useEffect(() => {
    const activeIds = [activeReviewRunId, activeMemoryRunId].filter(Boolean);
    if (!sessionId || activeIds.length === 0 || typeof window === 'undefined') return undefined;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      if (cancelled || sseConnectedRef.current) return;
      await Promise.all(activeIds.map(async (runId) => {
        try {
          const res = await callToolkitRpc({ action: 'run-status', sessionId, runId }, rpcUrl);
          if (!cancelled && mountedRef.current && activeSessionRef.current === sessionId && res.run) {
            applyRunUpdate(res.run);
          }
        } catch {
          // Keep waiting for SSE or next tick.
        }
      }));
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [sessionId, activeReviewRunId, activeMemoryRunId, rpcUrl, applyRunUpdate]);

  const allModelOptions = useMemo(
    () => buildModelOptionGroups(catalog, t('recentSessionModels')),
    [catalog, t],
  );

  const followMainLabel = useMemo(() => {
    if (catalog?.mainRoute?.provider && catalog?.mainRoute?.model) {
      return `${t('followMainModel')} (${catalog.mainRoute.provider}/${catalog.mainRoute.model})`;
    }
    return t('followMainModel');
  }, [catalog?.mainRoute, t]);

  const handleSaveModelSetting = async (field, encodedVal) => {
    const nextRoute = decodeRouteValue(encodedVal);
    const prevSettings = modelSettings;
    setModelSettings(prev => ({ ...prev, [field]: nextRoute }));
    try {
      const res = await callToolkitRpc({
        action: 'model-settings-save',
        sessionId,
        [field]: nextRoute,
      }, rpcUrl);
      if (mountedRef.current && res.modelSettings) {
        setModelSettings(res.modelSettings);
      }
    } catch (err) {
      if (mountedRef.current) {
        setModelSettings(prevSettings);
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  };

  const handleCancelRun = async (runId) => {
    if (!sessionId || !runId) return;
    try {
      const res = await callToolkitRpc({ action: 'run-cancel', sessionId, runId }, rpcUrl);
      if (res.run) applyRunUpdate(res.run);
    } catch {
      // Ignore cancel errors.
    }
  };

  useEffect(() => {
    if (!sessionId) return undefined;
    let debounceTimer = null;
    const isPanelVisible = () => {
      if (visible === false || !isDocumentVisible()) return false;
      const el = panelRef.current;
      if (!el) return true;
      if (el.hidden || el.closest?.('[hidden]')) return false;
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
      return true;
    };
    const scheduleOverview = () => {
      if (!isPanelVisible()) return;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (mountedRef.current && isPanelVisible()) {
          void loadOverview();
        }
      }, 350);
    };
    const onFocus = () => {
      if (isPanelVisible()) {
        scheduleOverview();
      }
    };
    const onVisibility = () => {
      if (isPanelVisible()) {
        scheduleOverview();
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus);
    }
    const unsubVis = subscribeDocumentVisibility(onVisibility);
    return () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus);
      }
      unsubVis();
    };
  }, [sessionId, visible, loadOverview]);

  const dispatchSlash = async (commandLine, successText) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(commandLine);
        if (err) throw new Error(err);
      } else {
        await callToolkitRpc({ action: 'run-command', sessionId, commandLine }, rpcUrl);
      }
      if (mountedRef.current) setBanner({ error: false, text: successText });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      await callToolkitRpc({ action: 'checkpoint-create', sessionId, label: noteInput.trim() }, rpcUrl);
      setNoteInput('');
      await loadOverview();
      if (mountedRef.current) setBanner({ error: false, text: t('ckptCreatedMsg') });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleToggleDiff = async (id) => {
    if (expandedDiff?.id === id) {
      diffReqSeqRef.current += 1;
      setExpandedDiff(null);
      return;
    }
    const reqId = ++diffReqSeqRef.current;
    try {
      const data = await callToolkitRpc({ action: 'checkpoint-diff', sessionId, target: id }, rpcUrl);
      if (mountedRef.current && diffReqSeqRef.current === reqId) {
        setExpandedDiff({ id, ...data });
      }
    } catch (err) {
      if (mountedRef.current && diffReqSeqRef.current === reqId) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  };

  const handleRestore = async (id) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      await callToolkitRpc({ action: 'checkpoint-restore', sessionId, target: id }, rpcUrl);
      setConfirmingId('');
      diffReqSeqRef.current += 1;
      setExpandedDiff(null);
      await loadOverview();
      if (mountedRef.current) setBanner({ error: false, text: t('ckptRestoredMsg') });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleStartReview = async () => {
    if (modelSettings.reviewModel) {
      if (!sessionId || busy || reviewRun?.status === 'running') return;
      setBusy(true);
      setBanner(null);
      try {
        const res = await callToolkitRpc({
          action: 'review-run',
          sessionId,
          scope: reviewScope,
          target: reviewScope !== 'uncommitted' ? reviewTarget.trim() : '',
          focus: reviewFocus.trim(),
          route: modelSettings.reviewModel,
        }, rpcUrl);
        if (!mountedRef.current) return;
        if (res.empty) {
          setBanner({ error: false, text: t('reviewEmptyChanges') });
        } else if (res.run) {
          setReviewRun(res.run);
        }
      } catch (err) {
        if (mountedRef.current) {
          setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }

    const parts = ['/review', reviewScope];
    if (reviewScope !== 'uncommitted' && reviewTarget.trim()) parts.push(reviewTarget.trim());
    if (reviewFocus.trim()) parts.push(reviewFocus.trim());
    void dispatchSlash(parts.join(' '), t('reviewStartedMsg'));
  };

  const handleRunMemoryAction = async (mode) => {
    if (modelSettings.memoryModel) {
      if (!sessionId || busy || memoryRun?.status === 'running') return;
      setBusy(true);
      setBanner(null);
      setMemoryDraftText('');
      setMemoryDraftFile('');
      try {
        const res = await callToolkitRpc({
          action: 'memory-run',
          sessionId,
          mode,
          topic: mode === 'learn' ? memInput.trim() : '',
          hint: mode === 'init' ? memInput.trim() : '',
          route: modelSettings.memoryModel,
        }, rpcUrl);
        if (!mountedRef.current) return;
        if (res.run) {
          setMemoryRun(res.run);
        }
      } catch (err) {
        if (mountedRef.current) {
          setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }

    void dispatchSlash(mode === 'init' ? '/init' : '/learn', t('memTriggeredMsg'));
  };

  const handleApplyMemoryDraft = async () => {
    if (!sessionId || !memoryRun || !memoryDraftText.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await callToolkitRpc({
        action: 'memory-apply',
        sessionId,
        mode: memoryRun.mode || 'init',
        fileName: memoryDraftFile.trim() || memoryRun.suggestedMeta?.fileName || '',
        content: memoryDraftText,
        title: memoryRun.suggestedMeta?.title || '',
        summary: memoryRun.suggestedMeta?.summary || '',
      }, rpcUrl);
      if (!mountedRef.current) return;
      setMemoryState(res);
      setMemoryRun(null);
      setMemoryDraftText('');
      setMemoryDraftFile('');
      setBanner({
        error: false,
        text: t('memDraftAppliedMsg').replace('{path}', res.relPath || 'AGENTS.md'),
      });
    } catch (err) {
      if (mountedRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSendReviewToChat = async () => {
    if (!reviewRun?.text) return;
    const payload = `以下是针对 **${reviewRun.title || '当前改动'}** 的代码审查结论（模型：\`${reviewRun.route?.provider}/${reviewRun.route?.model}\`）：\n\n${reviewRun.text}`;
    const inserted = insertTextIntoComposer(contexts, sessionId, payload);
    if (inserted) {
      setBanner({ error: false, text: t('sentToChatMsg') });
      return;
    }
    const copied = await copyTextFallback(payload);
    setBanner({ error: !copied, text: copied ? t('copiedFallbackMsg') : t('actionFailed') });
  };

  const handleCopyReview = async () => {
    if (!reviewRun?.text) return;
    const copied = await copyTextFallback(reviewRun.text);
    setBanner({ error: !copied, text: copied ? t('copiedFallbackMsg') : t('actionFailed') });
  };

  const handleAddMemory = async () => {
    if (!sessionId || !memInput.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await callToolkitRpc({ action: 'memory-add', sessionId, text: memInput.trim() }, rpcUrl);
      setMemInput('');
      setMemoryState(res);
      if (mountedRef.current) setBanner({ error: false, text: t('memSavedMsg') });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRemoveMemory = async (pref) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await callToolkitRpc(
        { action: 'memory-remove', sessionId, text: pref.text, index: pref.index },
        rpcUrl,
      );
      setConfirmingRule('');
      if (mountedRef.current) setMemoryState(res);
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const openWorkspaceFile = useCallback((relPath, line) => {
    if (scope && typeof betterSidebar?.openFile === 'function') {
      try {
        if (typeof line === 'number' && line >= 1) {
          betterSidebar.openFile(scope, relPath, { line });
        } else {
          betterSidebar.openFile(scope, relPath);
        }
      } catch {}
    }
  }, [scope, betterSidebar]);

  const renderedReviewReport = useMemo(
    () => (reviewRun?.text ? renderReportWithFileLinks(reviewRun.text, openWorkspaceFile) : null),
    [reviewRun?.text, openWorkspaceFile],
  );

  if (!sessionId) {
    return <div ref={panelRef} className="dat-panel" data-plugin={PLUGIN_ID}><div className="dat-body"><div className="dat-empty">{t('noSession')}</div></div></div>;
  }

  return (
    <div ref={panelRef} className="dat-panel" data-plugin={PLUGIN_ID}>
      <div className="dsh-topbar">
        <div className="dsh-tabs" role="tablist">
          {config.enableCheckpoints && (
            <button
              type="button"
              role="tab"
              aria-selected={section === 'checkpoints'}
              className="dsh-tab"
              data-active={String(section === 'checkpoints')}
              onClick={() => setSection('checkpoints')}
            >
              {t('secCheckpoints')}
            </button>
          )}
          {config.enableReview && (
            <button
              type="button"
              role="tab"
              aria-selected={section === 'review'}
              className="dsh-tab"
              data-active={String(section === 'review')}
              onClick={() => setSection('review')}
            >
              {t('secReview')}
            </button>
          )}
          {config.enableMemory && (
            <button
              type="button"
              role="tab"
              aria-selected={section === 'memory'}
              className="dsh-tab"
              data-active={String(section === 'memory')}
              onClick={() => setSection('memory')}
            >
              {t('secMemory')}
            </button>
          )}
        </div>
        <button type="button" className="dat-btn" disabled={busy} onClick={() => { void loadOverview(); }}>{t('refresh')}</button>
      </div>

      <div className="dat-body">
        {banner && (
          <div className="dat-status" data-error={String(Boolean(banner.error))} role="status">
            <span className="dsh-sdot" data-tone={banner.error ? 'critical' : 'active'} aria-hidden="true" />
            <span>{banner.text}</span>
          </div>
        )}

        {section === 'checkpoints' && (
          ckptState.available === false ? (
            <div className="dat-empty">{t('notGitRepo')}</div>
          ) : (
            <>
              <div className="dat-row">
                <input
                  type="text"
                  className="dat-input"
                  placeholder={t('ckptNotePlaceholder')}
                  value={noteInput}
                  onChange={e => setNoteInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void handleCreateCheckpoint(); }}
                />
                <button type="button" className="dat-btn dat-btn-primary" disabled={busy} onClick={() => { void handleCreateCheckpoint(); }}>
                  {t('ckptCreate')}
                </button>
              </div>
              {ckptState.checkpoints.length === 0 ? (
                <div className="dat-empty">{t('ckptEmpty')}</div>
              ) : (
                <ul className="dat-list">
                  {ckptState.checkpoints.map((item) => {
                    const kindLabel = item.kind === 'safety'
                      ? t('ckptKindSafety')
                      : item.kind === 'auto'
                        ? t('ckptKindAuto')
                        : t('ckptKindManual');
                    const dotTone = item.kind === 'safety'
                      ? 'warn'
                      : item.kind === 'manual'
                        ? 'active'
                        : undefined;
                    const diffShown = expandedDiff?.id === item.id;
                    const confirming = confirmingId === item.id;
                    return (
                      <li key={item.refName} className="dat-card">
                        <div className="dat-card-head">
                          <div className="dat-row">
                            <span className="dat-pill" data-kind={item.kind}>
                              <span className="dsh-sdot" data-tone={dotTone} aria-hidden="true" />
                              <span>{kindLabel}</span>
                            </span>
                            <strong>{item.label || item.id}</strong>
                          </div>
                          <span className="dat-meta">
                            {formatShortTime(item.createdAt)} · {t('ckptFiles').replace('{count}', String(item.fileCount))}
                          </span>
                        </div>
                        <div className="dat-row">
                          <button type="button" className="dat-btn" onClick={() => { void handleToggleDiff(item.id); }}>
                            {diffShown ? t('ckptHideDiff') : t('ckptDiff')}
                          </button>
                          {confirming ? (
                            <>
                              <button type="button" className="dat-btn dat-btn-danger" disabled={busy} onClick={() => { void handleRestore(item.id); }}>
                                {t('ckptConfirmRestore')}
                              </button>
                              <button type="button" className="dat-btn" onClick={() => setConfirmingId('')}>{t('ckptCancel')}</button>
                            </>
                          ) : (
                            <button type="button" className="dat-btn" disabled={busy} onClick={() => setConfirmingId(item.id)}>
                              {t('ckptRestore')}
                            </button>
                          )}
                        </div>
                        {diffShown && (
                          expandedDiff.workingTreeMatches ? (
                            <div className="dat-meta">{t('ckptNoDiff')}</div>
                          ) : (
                            <>
                              {expandedDiff.truncated && (
                                <div className="dat-trunc-note">
                                  <span className="dsh-sdot" data-tone="warn" aria-hidden="true" />
                                  <span>{t('ckptDiffTruncated')}</span>
                                </div>
                              )}
                              <pre className="dat-diff">{expandedDiff.diff || expandedDiff.files?.map(f => `${f.status}\t${f.path}`).join('\n')}</pre>
                            </>
                          )
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )
        )}

        {section === 'review' && (
          <>
            <div className="dat-model-row">
              <label className="dat-model-label" htmlFor="dat-review-model-select">{t('reviewModelLabel')}</label>
              <ModelRouteSelect
                id="dat-review-model-select"
                value={encodeRouteValue(modelSettings.reviewModel)}
                onChange={val => { void handleSaveModelSetting('reviewModel', val); }}
                onFocus={() => { void ensureCatalogLoaded(); }}
                allModelOptions={allModelOptions}
                followLabel={catalogLoading ? t('loadingModels') : followMainLabel}
                className="dat-select"
                ariaLabel={t('reviewModelLabel')}
                disabled={busy || reviewRun?.status === 'running'}
              />
            </div>
            <div className="dsh-seg" role="radiogroup">
              {['uncommitted', 'branch', 'commit'].map((sc) => {
                const checked = reviewScope === sc;
                return (
                  <button
                    key={sc}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    data-active={String(checked)}
                    onClick={() => setReviewScope(sc)}
                  >
                    {sc === 'uncommitted' ? t('reviewScopeUncommitted') : sc === 'branch' ? t('reviewScopeBranch') : t('reviewScopeCommit')}
                  </button>
                );
              })}
            </div>
            {reviewScope !== 'uncommitted' && (
              <input
                type="text"
                className="dat-input"
                placeholder={reviewScope === 'branch' ? t('reviewTargetBranchPlaceholder') : t('reviewTargetCommitPlaceholder')}
                value={reviewTarget}
                onChange={e => setReviewTarget(e.target.value)}
              />
            )}
            <textarea
              rows={3}
              className="dat-textarea"
              placeholder={t('reviewFocusPlaceholder')}
              value={reviewFocus}
              onChange={e => setReviewFocus(e.target.value)}
            />
            <div className="dat-row">
              <button
                type="button"
                className="dat-btn dat-btn-primary"
                style={{ flex: '1 1 auto' }}
                disabled={busy || reviewRun?.status === 'running'}
                onClick={() => { void handleStartReview(); }}
              >
                {reviewRun?.status === 'running'
                  ? t('reviewRunningBtn')
                  : (modelSettings.reviewModel ? t('reviewStartDirectBtn') : t('reviewStartBtn'))}
              </button>
              {reviewRun?.status === 'running' && (
                <button
                  type="button"
                  className="dat-btn dat-btn-danger"
                  onClick={() => { void handleCancelRun(reviewRun.id); }}
                >
                  {t('stopRunBtn')}
                </button>
              )}
            </div>
            <div className="dat-hint">
              {modelSettings.reviewModel ? t('reviewDirectHint') : t('reviewHint')}
            </div>

            {reviewRun && (
              <div className="dat-card dat-stream-panel">
                <div className="dat-card-head">
                  <span className="dat-pill">
                    <span
                      className="dsh-sdot"
                      data-tone={reviewRun.status === 'error' ? 'critical' : reviewRun.status === 'running' ? 'active' : 'pass'}
                      data-pending={reviewRun.status === 'running' ? 'true' : undefined}
                      aria-hidden="true"
                    />
                    <span>{reviewRun.route ? `${reviewRun.route.provider}/${reviewRun.route.model}` : ''}</span>
                  </span>
                  <div className="dat-row">
                    {reviewRun.text && (
                      <>
                        <button type="button" className="dat-btn" onClick={() => { void handleCopyReview(); }}>
                          {t('copyBtn')}
                        </button>
                        <button type="button" className="dat-btn" onClick={() => { void handleSendReviewToChat(); }}>
                          {t('sendToChatBtn')}
                        </button>
                      </>
                    )}
                    {reviewRun.status !== 'running' && (
                      <button type="button" className="dat-btn" onClick={() => setReviewRun(null)}>
                        {t('dismissBtn')}
                      </button>
                    )}
                  </div>
                </div>
                {reviewRun.error ? (
                  <div className="dat-status" data-error="true">{reviewRun.error}</div>
                ) : (
                  <div className="dat-stream-body">
                    {renderedReviewReport || <span className="dat-meta">{t('streamingWaiting')}</span>}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {section === 'memory' && (
          <>
            <div className="dat-model-row">
              <label className="dat-model-label" htmlFor="dat-memory-model-select">{t('memoryModelLabel')}</label>
              <ModelRouteSelect
                id="dat-memory-model-select"
                value={encodeRouteValue(modelSettings.memoryModel)}
                onChange={val => { void handleSaveModelSetting('memoryModel', val); }}
                onFocus={() => { void ensureCatalogLoaded(); }}
                allModelOptions={allModelOptions}
                followLabel={catalogLoading ? t('loadingModels') : followMainLabel}
                className="dat-select"
                ariaLabel={t('memoryModelLabel')}
                disabled={busy || memoryRun?.status === 'running'}
              />
            </div>

            <div className="dat-row">
              <input
                type="text"
                className="dat-input"
                placeholder={t('memInputPlaceholder')}
                value={memInput}
                onChange={e => setMemInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void handleAddMemory(); }}
              />
              <button type="button" className="dat-btn dat-btn-primary" disabled={busy || !memInput.trim()} onClick={() => { void handleAddMemory(); }}>
                {t('memAddBtn')}
              </button>
            </div>

            <div className="dat-row" style={{ flexWrap: 'wrap' }}>
              {memoryState.agentsExists && scope && betterSidebar?.openFile && (
                <button type="button" className="dat-btn" onClick={() => openWorkspaceFile('AGENTS.md')}>
                  {t('memOpenAgents')}
                </button>
              )}
              <button
                type="button"
                className="dat-btn"
                disabled={busy || memoryRun?.status === 'running'}
                onClick={() => { void handleRunMemoryAction('init'); }}
              >
                {t('memInitBtn')}
              </button>
              <button
                type="button"
                className="dat-btn"
                disabled={busy || memoryRun?.status === 'running'}
                onClick={() => { void handleRunMemoryAction('learn'); }}
              >
                {t('memLearnBtn')}
              </button>
              {memoryRun?.status === 'running' && (
                <button
                  type="button"
                  className="dat-btn dat-btn-danger"
                  onClick={() => { void handleCancelRun(memoryRun.id); }}
                >
                  {t('stopRunBtn')}
                </button>
              )}
            </div>

            {modelSettings.memoryModel && (
              <div className="dat-hint">{t('memoryDirectHint')}</div>
            )}

            {memoryRun && (
              <div className="dat-card dat-stream-panel">
                <div className="dat-card-head">
                  <span className="dat-pill">
                    <span
                      className="dsh-sdot"
                      data-tone={memoryRun.status === 'error' ? 'critical' : memoryRun.status === 'running' ? 'active' : 'pass'}
                      data-pending={memoryRun.status === 'running' ? 'true' : undefined}
                      aria-hidden="true"
                    />
                    <span>
                      {memoryRun.mode === 'learn' ? t('memDraftLearnTitle') : t('memDraftInitTitle')}
                      {memoryRun.route ? ` · ${memoryRun.route.provider}/${memoryRun.route.model}` : ''}
                    </span>
                  </span>
                  {memoryRun.status !== 'running' && (
                    <button
                      type="button"
                      className="dat-btn"
                      onClick={() => {
                        setMemoryRun(null);
                        setMemoryDraftText('');
                        setMemoryDraftFile('');
                      }}
                    >
                      {t('memDiscardDraftBtn')}
                    </button>
                  )}
                </div>

                {memoryRun.error ? (
                  <div className="dat-status" data-error="true">{memoryRun.error}</div>
                ) : memoryRun.status === 'running' ? (
                  <div className="dat-stream-body">
                    {memoryRun.text || <span className="dat-meta">{t('streamingWaiting')}</span>}
                  </div>
                ) : (
                  <>
                    {memoryRun.mode === 'learn' && (
                      <div className="dat-row">
                        <span className="dat-meta" style={{ flexShrink: 0 }}>.agents/rules/</span>
                        <input
                          type="text"
                          className="dat-input"
                          value={memoryDraftFile}
                          placeholder="topic-rule.md"
                          onChange={e => setMemoryDraftFile(e.target.value)}
                        />
                      </div>
                    )}
                    <textarea
                      rows={8}
                      className="dat-textarea dat-stream-draft"
                      value={memoryDraftText}
                      onChange={e => setMemoryDraftText(e.target.value)}
                    />
                    <div className="dat-row">
                      <button
                        type="button"
                        className="dat-btn dat-btn-primary"
                        disabled={busy || !memoryDraftText.trim()}
                        onClick={() => { void handleApplyMemoryDraft(); }}
                      >
                        {t('memApplyDraftBtn')}
                      </button>
                      <button
                        type="button"
                        className="dat-btn"
                        disabled={busy}
                        onClick={() => {
                          setMemoryRun(null);
                          setMemoryDraftText('');
                          setMemoryDraftFile('');
                        }}
                      >
                        {t('memDiscardDraftBtn')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="dat-sec-title">{t('memPrefsTitle')}</div>
            {(!memoryState.preferences || memoryState.preferences.length === 0) ? (
              <div className="dat-empty">{t('memPrefsEmpty')}</div>
            ) : (
              <ul className="dat-list">
                {memoryState.preferences.map((pref) => {
                  const confirming = confirmingRule === pref.text;
                  return (
                    <li key={pref.text} className="dat-card">
                      <div className="dat-card-head">
                        <span>{pref.text}</span>
                        <div className="dat-row">
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="dat-btn dat-btn-danger"
                                disabled={busy}
                                onClick={() => { void handleRemoveMemory(pref); }}
                              >
                                {t('memConfirmRemove')}
                              </button>
                              <button type="button" className="dat-btn" onClick={() => setConfirmingRule('')}>
                                {t('ckptCancel')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="dat-btn dat-btn-danger"
                              disabled={busy}
                              onClick={() => setConfirmingRule(pref.text)}
                            >
                              {t('memRemove')}
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="dat-sec-title">{t('memRulesTitle')}</div>
            {(!memoryState.rules || memoryState.rules.length === 0) ? (
              <div className="dat-empty">{t('memRulesEmpty')}</div>
            ) : (
              <ul className="dat-list">
                {memoryState.rules.map(rule => (
                  <li key={rule.relPath} className="dat-card">
                    <div className="dat-card-head">
                      <button type="button" className="dat-link-btn" onClick={() => openWorkspaceFile(rule.relPath)}>
                        {rule.name}
                      </button>
                      <span className="dat-meta">{rule.fileName}</span>
                    </div>
                    {rule.description && <div className="dat-meta">{rule.description}</div>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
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
