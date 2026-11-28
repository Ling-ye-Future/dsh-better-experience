import { useCallback, useEffect, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { SUITE_MODULES } from './catalog.js';
import css from './suite.css';

const PLUGIN_ID = '@local/dsh-better-experience';
const LOCALE_NS = 'betterExperience';
const SLOT_INPUT_RIGHT = 'conversation.input.right';
const DEBATE_WORKBENCH_TAB_ID = 'agents-debate:workbench';
export const COMPOSER_HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
export const COMPOSER_HUB_EVENT = 'dsh-experience-composer-hub';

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

function resolveApiUrl(subPath) {
  const clean = subPath.replace(/^\/+/, '');
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(clean, window.location.href).href;
    } catch {
      // Fallback below.
    }
  }
  return `/${clean}`;
}

function setComposerHubSignal(active) {
  if (typeof window === 'undefined') return;
  const next = Boolean(active);
  if (Boolean(window[COMPOSER_HUB_FLAG]) === next) return;
  window[COMPOSER_HUB_FLAG] = next;
  if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(COMPOSER_HUB_EVENT, { detail: { active: next } }));
  }
}

export function effectiveProjectionActive(projection) {
  if (!projection || typeof projection !== 'object') return false;
  return Boolean(projection.pending ? !projection.active : projection.active);
}

function BoltIcon() {
  return (
    <svg className="dbe-hub-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8.9 1.8 3.6 8.6h4l-.5 5.6 5.3-6.8h-4l.5-5.6Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RocketMiniIcon() {
  return (
    <svg className="dbe-hub-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M9.5 2.2c2.1-.3 3.9.1 4.3.5.4.4.8 2.2.5 4.3-.4 2.3-2 4.3-4.1 5.4l-1.5-1.5-2.6-2.6-1.5-1.5c1.1-2.1 3.1-3.7 5.4-4.1ZM4.6 9.8l1.6 1.6-2.8 1.2 1.2-2.8Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ShieldMiniIcon() {
  return (
    <svg className="dbe-hub-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 1.8 13 3.8v3.6c0 3.1-2.1 5.3-5 6.4-2.9-1.1-5-3.3-5-6.4V3.8L8 1.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="m6 8.1 1.4 1.4 2.7-2.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChatMiniIcon() {
  return (
    <svg className="dbe-hub-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.6 3.4h7.8c.7 0 1.3.6 1.3 1.3v4.2c0 .7-.6 1.3-1.3 1.3H6.1l-2.5 1.9v-1.9H2.6c-.7 0-1.3-.6-1.3-1.3V4.7c0-.7.6-1.3 1.3-1.3Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M11.8 6h1.6c.7 0 1.3.6 1.3 1.3v3.6c0 .7-.6 1.3-1.3 1.3h-.7v1.5l-1.9-1.5H9.1"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon({ open }) {
  return (
    <svg className="dbe-hub-chevron" data-open={String(Boolean(open))} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M3 4.5 6 7.5l3-3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

async function postJson(subPath, payload) {
  const res = await fetch(resolveApiUrl(subPath), {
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

export function SuiteComposerHub(props) {
  const {
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    openDebateWorkbench,
    t: rawT,
    locked = false,
    defaultMenuOpen = false,
    initialSuperviseState,
    initialDebateState,
  } = props;
  const sessionId = injectedSessionId ?? props.session?.id;
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);

  useEffect(ensureStyles, []);

  const projectedPlan = typeof useProjection === 'function' ? useProjection('plan') : undefined;
  const projectedGrill = typeof useProjection === 'function' ? useProjection('grill') : undefined;
  const projectedBoost = typeof useProjection === 'function' ? useProjection('boost') : undefined;
  const projectedDebate = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;
  const hasCoreProjections = projectedPlan !== undefined && projectedGrill !== undefined && projectedBoost !== undefined;

  const [showHub, setShowHub] = useState(true);
  const [capFlags, setCapFlags] = useState({
    grill: true,
    boost: true,
    supervise: true,
  });
  const [fallbackModes, setFallbackModes] = useState({
    plan: { active: false, pending: false },
    grill: { active: false, pending: false },
    boost: { active: false, pending: false },
  });
  const [superviseLive, setSuperviseLive] = useState(
    () => initialSuperviseState ?? { active: false, lastVerdict: 'IDLE' },
  );
  const [debateLive, setDebateLive] = useState(
    () => initialDebateState ?? { running: false, phase: null },
  );
  const [menuOpen, setMenuOpen] = useState(Boolean(defaultMenuOpen));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const wrapRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Probe suite module status & showComposerHub setting once on mount
  useEffect(() => {
    if (typeof fetch !== 'function') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(resolveApiUrl('better-experience/api/status'), { credentials: 'same-origin' });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled || !data?.ok) return;
        const hubEnabled = data.config?.showComposerHub !== false;
        setShowHub(hubEnabled);
        setComposerHubSignal(hubEnabled);
        if (Array.isArray(data.modules)) {
          const isModActive = pkg => data.modules.some(m => m.packageName === pkg && m.state !== 'disabled');
          setCapFlags(prev => ({
            ...prev,
            grill: isModActive('@local/dsh-better-grill'),
            boost: isModActive('@local/dsh-better-toolkit'),
            supervise: isModActive('@local/dsh-better-debate'),
          }));
        }
      } catch {
        // Keep defaults on transient fetch failure.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const refreshLiveRpc = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;

    const tasks = [];
    if (!hasCoreProjections && capFlags.grill) {
      tasks.push(
        postJson('grill-me/api/state', { sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            setFallbackModes(prev => ({
              ...prev,
              plan: d.plan ?? prev.plan,
              grill: d.grill ?? prev.grill,
            }));
          })
          .catch(() => {}),
      );
    }
    if (!hasCoreProjections && capFlags.boost) {
      tasks.push(
        postJson('agent-toolkit/api/rpc', { action: 'boost-state', sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            if (typeof d.config?.enableBoost === 'boolean' && !d.config.enableBoost) {
              setCapFlags(prev => ({ ...prev, boost: false }));
            }
            if (d.boost) setFallbackModes(prev => ({ ...prev, boost: d.boost }));
          })
          .catch(() => {}),
      );
    }
    if (capFlags.supervise) {
      tasks.push(
        postJson('agents-debate/api/rpc', { action: 'capsule-state', sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            if (typeof d.config?.enableSupervisor === 'boolean' && !d.config.enableSupervisor) {
              setCapFlags(prev => ({ ...prev, supervise: false }));
            }
            if (d.supervise) setSuperviseLive(d.supervise);
            if (d.debate) setDebateLive(d.debate);
          })
          .catch(() => {}),
      );
    }
    await Promise.all(tasks);
  }, [sessionId, hasCoreProjections, capFlags.grill, capFlags.boost, capFlags.supervise]);

  useEffect(() => {
    if (!sessionId || !showHub) return undefined;
    void refreshLiveRpc();
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined;
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshLiveRpc();
      }
    }, 4000);
    return () => window.clearInterval(timer);
  }, [sessionId, showHub, refreshLiveRpc]);

  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return undefined;
    const onPointerDown = (ev) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  if (!sessionId || !showHub) return null;

  const planView = projectedPlan ?? fallbackModes.plan;
  const grillView = projectedGrill ?? fallbackModes.grill;
  const boostView = projectedBoost ?? fallbackModes.boost;

  const planOn = effectiveProjectionActive(planView);
  const grillOn = effectiveProjectionActive(grillView);
  const bothOn = planOn && grillOn;
  const singlePlanOnly = planOn && !grillOn;
  const singleGrillOnly = grillOn && !planOn;
  const boostOn = capFlags.boost && effectiveProjectionActive(boostView);
  const superviseOn = capFlags.supervise && Boolean(superviseLive.active || projectedDebate?.active);
  const debateRunning = capFlags.supervise && Boolean(debateLive?.running || debateLive?.patrolActive);
  const superviseVerdict = superviseOn
    ? (superviseLive.lastVerdict && superviseLive.lastVerdict !== 'IDLE' ? superviseLive.lastVerdict : 'PASS')
    : 'IDLE';

  const keepFocus = (ev) => {
    if (ev.button === 0) ev.preventDefault();
  };

  const togglePlanGrill = async (target) => {
    if (busy || locked) return;
    const desired = target === 'both' ? !bothOn : target === 'plan' ? !planOn : !grillOn;
    setBusy(true);
    setError('');
    try {
      if (typeof executeCommand === 'function') {
        if ((target === 'both' || target === 'plan') && planOn !== desired) {
          const err = await executeCommand(desired ? '/plan' : '/plan off');
          if (err) throw new Error(err);
        }
        const grillAfterPlan = (target === 'both' && !desired && planOn) ? false : grillOn;
        if ((target === 'both' || target === 'grill') && grillAfterPlan !== desired) {
          const err = await executeCommand(desired ? '/grill-me' : '/grill-me off');
          if (err) throw new Error(err);
        }
        if (!hasCoreProjections) await refreshLiveRpc();
      } else if (typeof fetch === 'function') {
        const d = await postJson('grill-me/api/toggle', { sessionId, target, active: desired });
        if (mountedRef.current) {
          setFallbackModes(prev => ({
            ...prev,
            plan: d.plan ?? prev.plan,
            grill: d.grill ?? prev.grill,
          }));
        }
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleBoost = async () => {
    if (busy || locked) return;
    const desired = !boostOn;
    setBusy(true);
    setError('');
    try {
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(desired ? '/boost' : '/boost off');
        if (err) throw new Error(err);
        if (!hasCoreProjections) await refreshLiveRpc();
      } else if (typeof fetch === 'function') {
        const d = await postJson('agent-toolkit/api/rpc', { action: 'boost-toggle', sessionId, active: desired });
        if (mountedRef.current && d.boost) {
          setFallbackModes(prev => ({ ...prev, boost: d.boost }));
        }
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleSupervise = async () => {
    if (busy || locked) return;
    const desired = !superviseOn;
    setBusy(true);
    setError('');
    try {
      if (typeof fetch === 'function') {
        const d = await postJson('agents-debate/api/rpc', {
          action: 'supervise-toggle',
          sessionId,
          active: desired,
        });
        if (mountedRef.current && d.status) {
          setSuperviseLive(d.status);
        }
      }
      if (typeof executeCommand === 'function') {
        await executeCommand(desired ? '/supervise on' : '/supervise off').catch(() => {});
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const superviseInlineLabel = superviseVerdict === 'CRITICAL'
    ? t('hubSuperviseCritical')
    : superviseVerdict === 'WARN'
      ? t('hubSuperviseWarn')
      : t('hubSuperviseLabel');

  const disabled = busy || Boolean(locked);

  return (
    <span ref={wrapRef} className="dbe-hub-wrap" data-plugin={PLUGIN_ID}>
      <div className="dbe-hub-bar" role="group" aria-label="Session modes" data-both-active={String(bothOn)}>
        {capFlags.grill && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-combo"
            data-active={String(bothOn)}
            aria-pressed={bothOn}
            title={bothOn ? t('hubComboOn') : t('hubComboOff')}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void togglePlanGrill('both'); }}
          >
            <BoltIcon />
            <span>{t('hubComboLabel')}</span>
          </button>
        )}

        {singlePlanOnly && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-plan"
            data-active="true"
            aria-pressed="true"
            title={`${t('hubPlanLabel')}${planView?.pending ? t('hubPendingSuffix') : ''}`}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void togglePlanGrill('plan'); }}
          >
            <span className="dbe-hub-dot" aria-hidden="true" />
            <span>{t('hubPlanLabel')}</span>
          </button>
        )}

        {singleGrillOnly && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-grill"
            data-active="true"
            aria-pressed="true"
            title={`${t('hubGrillLabel')}${grillView?.pending ? t('hubPendingSuffix') : ''}`}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void togglePlanGrill('grill'); }}
          >
            <span className="dbe-hub-dot" aria-hidden="true" />
            <span>{t('hubGrillLabel')}</span>
          </button>
        )}

        {boostOn && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-boost"
            data-active="true"
            aria-pressed="true"
            title={`${t('hubBoostLabel')} — ${t('hubBoostDesc')}`}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void toggleBoost(); }}
          >
            <RocketMiniIcon />
            <span>{t('hubBoostLabel')}</span>
          </button>
        )}

        {superviseOn && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-supervise"
            data-active="true"
            data-verdict={superviseVerdict}
            aria-pressed="true"
            title={`${t('hubSuperviseDesc')} (${superviseVerdict})`}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => {
              if (superviseVerdict === 'WARN' || superviseVerdict === 'CRITICAL') {
                setMenuOpen(true);
              } else {
                void toggleSupervise();
              }
            }}
          >
            <ShieldMiniIcon />
            <span>{superviseInlineLabel}</span>
          </button>
        )}

        {capFlags.supervise && typeof openDebateWorkbench === 'function' && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-debate"
            data-active={String(debateRunning)}
            title={debateRunning ? t('hubDebateRunningTitle') : t('hubDebateQuickTitle')}
            disabled={Boolean(locked)}
            onMouseDown={keepFocus}
            onClick={() => {
              const openErr = openDebateWorkbench();
              if (typeof openErr === 'string' && openErr) {
                setError(openErr);
              }
            }}
          >
            {debateRunning ? <span className="dbe-hub-dot" aria-hidden="true" /> : <ChatMiniIcon />}
            <span>{t('hubDebateLabel')}</span>
          </button>
        )}

        <button
          type="button"
          className="dbe-hub-btn dbe-hub-more"
          data-open={String(menuOpen)}
          aria-expanded={menuOpen}
          title={t('hubMoreTitle')}
          disabled={Boolean(locked)}
          onMouseDown={keepFocus}
          onClick={() => setMenuOpen(v => !v)}
        >
          <ChevronIcon open={menuOpen} />
        </button>
      </div>

      {menuOpen && (
        <div className="dbe-hub-popover" role="menu">
          <div className="dbe-hub-popover-title">{t('hubMenuHeading')}</div>

          {capFlags.grill && (
            <>
              <button
                type="button"
                className="dbe-hub-item"
                data-active={String(bothOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('both'); }}
              >
                <span className="dbe-hub-item-main">
                  <BoltIcon />
                  <span>{t('hubComboLabel')}</span>
                </span>
                <span className="dbe-hub-item-meta">/plan + /grill-me</span>
              </button>

              <button
                type="button"
                className="dbe-hub-item"
                data-active={String(planOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('plan'); }}
              >
                <span className="dbe-hub-item-main">
                  <span className="dbe-hub-dot" aria-hidden="true" />
                  <span>{t('hubPlanLabel')} · {t('hubPlanDesc')}</span>
                </span>
                <span className="dbe-hub-item-meta">/plan</span>
              </button>

              <button
                type="button"
                className="dbe-hub-item"
                data-active={String(grillOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('grill'); }}
              >
                <span className="dbe-hub-item-main">
                  <span className="dbe-hub-dot" aria-hidden="true" />
                  <span>{t('hubGrillLabel')} · {t('hubGrillDesc')}</span>
                </span>
                <span className="dbe-hub-item-meta">/grill-me</span>
              </button>
            </>
          )}

          {capFlags.boost && (
            <button
              type="button"
              className="dbe-hub-item"
              data-active={String(boostOn)}
              data-tone="boost"
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={() => { void toggleBoost(); }}
            >
              <span className="dbe-hub-item-main">
                <RocketMiniIcon />
                <span>{t('hubBoostLabel')} · {t('hubBoostDesc')}</span>
              </span>
              <span className="dbe-hub-item-meta">/boost</span>
            </button>
          )}

          {capFlags.supervise && (
            <>
              <button
                type="button"
                className="dbe-hub-item"
                data-active={String(superviseOn)}
                data-verdict={superviseVerdict}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void toggleSupervise(); }}
              >
                <span className="dbe-hub-item-main">
                  <ShieldMiniIcon />
                  <span>{t('hubSuperviseLabel')} · {t('hubSuperviseDesc')}</span>
                </span>
                <span className="dbe-hub-item-meta">{superviseOn ? superviseVerdict : '/supervise'}</span>
              </button>

              {typeof openDebateWorkbench === 'function' && (
                <button
                  type="button"
                  className="dbe-hub-workbench-link"
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setMenuOpen(false);
                    const openErr = openDebateWorkbench();
                    if (typeof openErr === 'string' && openErr) {
                      setError(openErr);
                    }
                  }}
                >
                  {t('hubOpenDebateBtn')}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {error && (
        <span className="dbe-hub-error" role="status" title={error}>
          {t('hubToggleError')}
        </span>
      )}
    </span>
  );
}

export function SuiteSettingsSection({ t: rawT, initialModules }) {
  const t = typeof rawT === 'function' ? rawT : (k => zh.ui[k] ?? en.ui[k] ?? k);
  const [modules, setModules] = useState(
    () => initialModules ?? SUITE_MODULES.map(m => ({ ...m, state: 'bundled' })),
  );
  const [loading, setLoading] = useState(false);

  useEffect(ensureStyles, []);

  const refresh = useCallback(async () => {
    if (typeof fetch !== 'function') return;
    setLoading(true);
    try {
      const res = await fetch(resolveApiUrl('better-experience/api/status'), { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.ok && Array.isArray(data.modules)) {
        setModules(data.modules);
      }
    } catch {
      // Keep static fallback list if endpoint is unreachable.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialModules) void refresh();
  }, [initialModules, refresh]);

  const isZh = t('refresh') === zh.ui.refresh;
  const activeCount = modules.filter(m => m.state !== 'disabled').length;

  return (
    <div className="dbe-panel" data-plugin={PLUGIN_ID}>
      <div className="dbe-header">
        <div className="dbe-heading">
          <h3 className="dbe-title">{t('title')}</h3>
          <span className="dbe-count">{activeCount}/{modules.length} {t('activeSummary')}</span>
        </div>
        <button type="button" className="dbe-refresh" disabled={loading} onClick={() => { void refresh(); }}>
          {loading ? t('loading') : t('refresh')}
        </button>
      </div>
      <div className="dbe-list">
        {modules.map((mod) => {
          const stateLabel = mod.state === 'standalone'
            ? t('stateStandalone')
            : mod.state === 'disabled'
              ? t('stateDisabled')
              : t('stateBundled');
          const stateHint = mod.state === 'standalone'
            ? t('hintStandalone')
            : mod.state === 'disabled'
              ? t('hintDisabled')
              : t('hintBundled');
          return (
            <div key={mod.entryId} className="dbe-row" title={isZh ? mod.descZh : mod.descEn}>
              <span className="dbe-row-name">
                <span>{isZh ? mod.titleZh : mod.titleEn}</span>
                <span className="dbe-pkg">{mod.packageName}@{mod.version}</span>
              </span>
              <span className="dbe-status" data-state={mod.state} title={stateHint}>
                <span className="dbe-dot" aria-hidden="true" />
                <span>{stateLabel}</span>
              </span>
            </div>
          );
        })}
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
    // Optional service absent.
  }
  return undefined;
}

function readServiceSafe(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    // Uninjected Cordis property access throws; fall back to reflective ctx.get.
  }
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name, false);
  } catch {
    // Optional service absent.
  }
  return undefined;
}

export function buildWorkbenchOpener(ctx, sessionId, sidebarRef) {
  if (!sessionId) return undefined;
  return () => {
    try {
      const sb = sidebarRef?.current ?? readServiceSafe(ctx, 'betterSidebar');
      if (sb) {
        if (sb.isTabEnabled?.(DEBATE_WORKBENCH_TAB_ID) === false) {
          return '侧边栏“群聊与督导”标签页已在设置中停用';
        }
        if (typeof sb.openTab === 'function') {
          sb.openTab({ type: DEBATE_WORKBENCH_TAB_ID }, { sessionId });
          return null;
        }
        const fallbackFn = sb.activateTab ?? sb.selectTab;
        if (typeof fallbackFn === 'function') {
          fallbackFn.call(sb, DEBATE_WORKBENCH_TAB_ID, { sessionId });
          return null;
        }
      }
      const right = readServiceSafe(ctx, 'sidebarRight');
      if (right && typeof right.openTab === 'function') {
        right.openTab(DEBATE_WORKBENCH_TAB_ID);
        return null;
      }
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '未检测到可用的侧边栏服务 (dsh-better-sidebar)';
  };
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-better-experience: dictionaries');
  ctx.effect(() => {
    setComposerHubSignal(true);
    return () => setComposerHubSignal(false);
  }, 'dsh-better-experience: composer hub signal');

  const sidebarRef = { current: readServiceSafe(ctx, 'betterSidebar') };
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['betterSidebar'], (sbScope) => {
        const resolved = readServiceSafe(sbScope, 'betterSidebar');
        if (resolved) sidebarRef.current = resolved;
        if (typeof sbScope?.effect === 'function') {
          sbScope.effect(() => () => {
            if (sidebarRef.current === resolved) sidebarRef.current = null;
          }, 'dsh-better-experience: track betterSidebar');
        }
      });
    } catch {
      // Optional sidebar injection unavailable.
    }
  }

  const t = ctx.locale.bind(LOCALE_NS);

  ctx.slots.inject(SLOT_INPUT_RIGHT, () => ctx.slots.register({
    name: SLOT_INPUT_RIGHT,
    id: `${PLUGIN_ID}:composer-hub`,
    order: 950,
    locale: LOCALE_NS,
    inject: (sessionId) => {
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      const openDebateWorkbench = buildWorkbenchOpener(ctx, sessionId, sidebarRef);
      return {
        sessionId,
        t,
        ...(executeCommand ? { executeCommand } : {}),
        ...(openDebateWorkbench ? { openDebateWorkbench } : {}),
      };
    },
  }, SuiteComposerHub));

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'better-experience',
    order: 28,
    label: () => t('navLabel'),
  }, () => <SuiteSettingsSection t={t} />));
}
