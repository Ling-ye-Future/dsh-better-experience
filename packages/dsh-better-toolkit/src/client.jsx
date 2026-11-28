import { useCallback, useEffect, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import css from './toolkit.css';

const PLUGIN_ID = '@local/dsh-better-toolkit';
const LOCALE_NS = 'agentToolkit';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
export const TOOLKIT_TAB_ID = 'agent-toolkit:panel';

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

function resolveRpcUrl() {
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL('agent-toolkit/api/rpc', window.location.href).href;
    } catch {
      // Fallback below
    }
  }
  return '/agent-toolkit/api/rpc';
}

async function callToolkitRpc(payload) {
  const res = await fetch(resolveRpcUrl(), {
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

export function effectiveActive(projection) {
  if (!projection || typeof projection !== 'object') return false;
  return Boolean(projection.pending ? !projection.active : projection.active);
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

export function BoostCapsuleControl(props) {
  const {
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    t: rawT,
    locked = false,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : (k => en.ui[k] ?? k);
  const hubActive = useComposerHubActive();

  useEffect(ensureStyles, []);

  const projectedBoost = typeof useProjection === 'function' ? useProjection('boost') : undefined;
  const hasLiveProjection = projectedBoost !== undefined;

  const [fallbackBoost, setFallbackBoost] = useState({ active: false, pending: false });
  const [enabledInConfig, setEnabledInConfig] = useState(true);
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [busy, setBusy] = useState(false);

  const refreshState = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callToolkitRpc({ action: 'boost-state', sessionId });
      if (data.config) {
        if (typeof data.config.enableBoost === 'boolean') {
          setEnabledInConfig(data.config.enableBoost);
        }
        if (typeof data.config.showBoostCapsule === 'boolean') {
          setShowCapsuleInConfig(data.config.showBoostCapsule);
        }
      }
      if (data.boost) setFallbackBoost(data.boost);
    } catch {
      // Ignore transient poll errors.
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    void refreshState();
    if (hasLiveProjection || typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshState();
      }
    }, 3500);
    return () => window.clearInterval(timer);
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
        if (!hasLiveProjection) await refreshState();
      } else if (typeof fetch === 'function') {
        const data = await callToolkitRpc({ action: 'boost-toggle', sessionId, active: desired });
        if (data.boost) setFallbackBoost(data.boost);
      }
    } catch {
      // Keep current state on error.
    } finally {
      setBusy(false);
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

export function ToolkitSidebarPanel({ scope, sessionId: propSessionId, betterSidebar, executeCommand, t: rawT }) {
  const sessionId = propSessionId ?? scope?.sessionId;
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);

  useEffect(ensureStyles, []);

  const [section, setSection] = useState('checkpoints');
  const [config, setConfig] = useState({
    enableCheckpoints: true,
    enableReview: true,
    enableMemory: true,
  });
  const [ckptState, setCkptState] = useState({ available: true, checkpoints: [] });
  const [memoryState, setMemoryState] = useState({ agentsExists: false, preferences: [], rules: [] });
  const [noteInput, setNoteInput] = useState('');
  const [expandedDiff, setExpandedDiff] = useState(null);
  const [confirmingId, setConfirmingId] = useState('');
  const [reviewScope, setReviewScope] = useState('uncommitted');
  const [reviewTarget, setReviewTarget] = useState('');
  const [reviewFocus, setReviewFocus] = useState('');
  const [memInput, setMemInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadOverview = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const data = await callToolkitRpc({ action: 'overview', sessionId });
      if (!mountedRef.current) return;
      if (data.config) setConfig(prev => ({ ...prev, ...data.config }));
      if (data.checkpoints) setCkptState(data.checkpoints);
      if (data.memory) setMemoryState(data.memory);
    } catch (err) {
      if (mountedRef.current) {
        setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
      }
    }
  }, [sessionId, t]);

  useEffect(() => {
    setExpandedDiff(null);
    setConfirmingId('');
    setBanner(null);
    void loadOverview();
  }, [sessionId, loadOverview]);

  const dispatchSlash = async (commandLine, successText) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(commandLine);
        if (err) throw new Error(err);
      } else {
        await callToolkitRpc({ action: 'run-command', sessionId, commandLine });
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
      await callToolkitRpc({ action: 'checkpoint-create', sessionId, label: noteInput.trim() });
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
      setExpandedDiff(null);
      return;
    }
    try {
      const data = await callToolkitRpc({ action: 'checkpoint-diff', sessionId, target: id });
      if (mountedRef.current) setExpandedDiff({ id, ...data });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    }
  };

  const handleRestore = async (id) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      await callToolkitRpc({ action: 'checkpoint-restore', sessionId, target: id });
      setConfirmingId('');
      setExpandedDiff(null);
      await loadOverview();
      if (mountedRef.current) setBanner({ error: false, text: t('ckptRestoredMsg') });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleStartReview = () => {
    const parts = ['/review', reviewScope];
    if (reviewScope !== 'uncommitted' && reviewTarget.trim()) parts.push(reviewTarget.trim());
    if (reviewFocus.trim()) parts.push(reviewFocus.trim());
    void dispatchSlash(parts.join(' '), t('reviewStartedMsg'));
  };

  const handleAddMemory = async () => {
    if (!sessionId || !memInput.trim() || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await callToolkitRpc({ action: 'memory-add', sessionId, text: memInput.trim() });
      setMemInput('');
      setMemoryState(res);
      if (mountedRef.current) setBanner({ error: false, text: t('memSavedMsg') });
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRemoveMemory = async (idx) => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      const res = await callToolkitRpc({ action: 'memory-remove', sessionId, index: idx });
      if (mountedRef.current) setMemoryState(res);
    } catch (err) {
      if (mountedRef.current) setBanner({ error: true, text: err instanceof Error ? err.message : t('actionFailed') });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const openWorkspaceFile = (relPath) => {
    if (scope && typeof betterSidebar?.openFile === 'function') {
      try { betterSidebar.openFile(scope, relPath); } catch {}
    }
  };

  if (!sessionId) {
    return <div className="dat-panel" data-plugin={PLUGIN_ID}><div className="dat-body"><div className="dat-empty">{t('noSession')}</div></div></div>;
  }

  return (
    <div className="dat-panel" data-plugin={PLUGIN_ID}>
      <div className="dat-topbar">
        <div className="dat-tabs" role="tablist">
          {config.enableCheckpoints && (
            <button type="button" className="dat-tab" data-active={String(section === 'checkpoints')} onClick={() => setSection('checkpoints')}>
              {t('secCheckpoints')}
            </button>
          )}
          {config.enableReview && (
            <button type="button" className="dat-tab" data-active={String(section === 'review')} onClick={() => setSection('review')}>
              {t('secReview')}
            </button>
          )}
          {config.enableMemory && (
            <button type="button" className="dat-tab" data-active={String(section === 'memory')} onClick={() => setSection('memory')}>
              {t('secMemory')}
            </button>
          )}
        </div>
        <button type="button" className="dat-btn" disabled={busy} onClick={() => { void loadOverview(); }}>{t('refresh')}</button>
      </div>

      <div className="dat-body">
        {banner && (
          <div className="dat-status" data-error={String(Boolean(banner.error))} role="status">
            {banner.text}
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
                    const diffShown = expandedDiff?.id === item.id;
                    const confirming = confirmingId === item.id;
                    return (
                      <li key={item.refName} className="dat-card">
                        <div className="dat-card-head">
                          <div className="dat-row">
                            <span className="dat-pill" data-kind={item.kind}>{kindLabel}</span>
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
                          expandedDiff.workingTreeMatches
                            ? <div className="dat-meta">{t('ckptNoDiff')}</div>
                            : <pre className="dat-diff">{expandedDiff.diff || expandedDiff.files?.map(f => `${f.status}\t${f.path}`).join('\n')}</pre>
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
            <div className="dat-tabs" role="radiogroup">
              {['uncommitted', 'branch', 'commit'].map((sc) => (
                <button
                  key={sc}
                  type="button"
                  className="dat-tab"
                  data-active={String(reviewScope === sc)}
                  onClick={() => setReviewScope(sc)}
                >
                  {sc === 'uncommitted' ? t('reviewScopeUncommitted') : sc === 'branch' ? t('reviewScopeBranch') : t('reviewScopeCommit')}
                </button>
              ))}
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
            <button type="button" className="dat-btn dat-btn-primary" disabled={busy} onClick={handleStartReview}>
              {t('reviewStartBtn')}
            </button>
            <div className="dat-hint">{t('reviewHint')}</div>
          </>
        )}

        {section === 'memory' && (
          <>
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
              <button type="button" className="dat-btn" disabled={busy} onClick={() => { void dispatchSlash('/init', t('memTriggeredMsg')); }}>
                {t('memInitBtn')}
              </button>
              <button type="button" className="dat-btn" disabled={busy} onClick={() => { void dispatchSlash('/learn', t('memTriggeredMsg')); }}>
                {t('memLearnBtn')}
              </button>
            </div>

            <div className="dat-sec-title">{t('memPrefsTitle')}</div>
            {(!memoryState.preferences || memoryState.preferences.length === 0) ? (
              <div className="dat-empty">{t('memPrefsEmpty')}</div>
            ) : (
              <ul className="dat-list">
                {memoryState.preferences.map(pref => (
                  <li key={pref.index} className="dat-card">
                    <div className="dat-card-head">
                      <span>{pref.text}</span>
                      <button type="button" className="dat-btn dat-btn-danger" disabled={busy} onClick={() => { void handleRemoveMemory(pref.index); }}>
                        {t('memRemove')}
                      </button>
                    </div>
                  </li>
                ))}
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

function buildRemoteCommandExecutor(ctx, sessionId) {
  try {
    const remoteCommands = ctx.get?.('remote.commands', false);
    if (typeof remoteCommands?.execute === 'function') {
      return async (commandLine) => {
        const result = await remoteCommands.execute(sessionId, commandLine, []);
        if (!result?.ok) {
          return `${result?.error?.message ?? 'Command failed'}${result?.error?.code ? ` (${result.error.code})` : ''}`;
        }
        if (result.value === undefined) return `Unknown command: ${commandLine}`;
        return null;
      };
    }
  } catch {
    // Optional service not mounted.
  }
  return undefined;
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-agent-toolkit: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:boost`,
    order: 955,
    locale: LOCALE_NS,
    inject: (sessionId) => {
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      return {
        sessionId,
        t,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, BoostCapsuleControl));

  const registerSidebarTab = (betterSidebar) => {
    if (!betterSidebar || typeof betterSidebar.registerTab !== 'function') return undefined;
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
