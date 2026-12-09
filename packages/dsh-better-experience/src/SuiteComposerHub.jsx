import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  AUTOMATION_ORBIT_MINI_SPEC,
  effectiveProjectionActive,
  ensureStyles,
  isDocumentVisible,
  postHostJson as postJson,
  resolveComposerSessionId,
  shallowEqual,
  subscribeDocumentVisibility,
  togglePlanGrillModes,
} from '@local/dsh-better-shared/client';
import { getSuiteSnapshot, refreshSuiteStatus, subscribeSuiteStore } from './suite-status-store.js';
import { COMBINED_CSS, PLUGIN_ID, createTranslator } from './suite-ui.js';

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

function BetterAutomationMiniIcon() {
  const { core, satA, satB, orbitPath } = AUTOMATION_ORBIT_MINI_SPEC;
  return (
    <svg className="dbe-hub-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx={core.cx} cy={core.cy} r={core.r} />
      <circle cx={satA.cx} cy={satA.cy} r={satA.r} />
      <circle cx={satB.cx} cy={satB.cy} r={satB.r} />
      <path d={orbitPath} />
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

export function SuiteComposerHub(props) {
  const {
    ctx = null,
    sessionId: injectedSessionId,
    useProjection,
    executeCommand,
    openDebateWorkbench,
    t: rawT,
    locked = false,
    defaultMenuOpen = false,
    showComposerHub: showHubOverride,
    initialSuperviseState,
    initialDebateState,
  } = props;
  const sessionId = resolveComposerSessionId(ctx, injectedSessionId ?? props.session?.id);
  const t = createTranslator(rawT);

  const suiteState = useSyncExternalStore(subscribeSuiteStore, getSuiteSnapshot, getSuiteSnapshot);
  const showHub = typeof showHubOverride === 'boolean'
    ? showHubOverride
    : suiteState.config.showComposerHub;

  useEffect(() => {
    if (!showHub) return;
    ensureStyles(PLUGIN_ID, COMBINED_CSS);
  }, [showHub]);

  const projectedPlan = typeof useProjection === 'function' ? useProjection('plan') : undefined;
  const projectedGrill = typeof useProjection === 'function' ? useProjection('grill') : undefined;
  const projectedBoost = typeof useProjection === 'function' ? useProjection('boost') : undefined;
  const projectedDebate = typeof useProjection === 'function' ? useProjection('agentsDebate') : undefined;

  const hasPlanGrillProjections = projectedPlan !== undefined && projectedGrill !== undefined;
  const hasBoostProjection = projectedBoost !== undefined;

  const storeModules = suiteState.modules;
  const grillModEnabled = Array.isArray(storeModules)
    ? storeModules.some(m => m.packageName === '@local/dsh-better-plan' && m.state !== 'disabled')
    : true;
  const toolkitModEnabled = Array.isArray(storeModules)
    ? storeModules.some(m => m.packageName === '@local/dsh-better-toolkit' && m.state !== 'disabled')
    : true;
  const automationModEnabled = Array.isArray(storeModules)
    ? storeModules.some(m => (m.packageName === '@local/dsh-better-automation' || m.packageName === '@local/dsh-better-debate') && m.state !== 'disabled')
    : true;

  const [grillConfigEnabled, setGrillConfigEnabled] = useState(true);
  const [boostConfigEnabled, setBoostConfigEnabled] = useState(true);
  const [superviseConfigEnabled, setSuperviseConfigEnabled] = useState(true);
  const [debateConfigEnabled, setDebateConfigEnabled] = useState(true);
  const [autoExitWithPlan, setAutoExitWithPlan] = useState(true);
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

  // Auto-clear floating error toast after 4,000ms so composer layout stays clean.
  useEffect(() => {
    if (!error || typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      return undefined;
    }
    const timer = window.setTimeout(() => setError(''), 4000);
    return () => window.clearTimeout(timer);
  }, [error]);

  // Defer suite status fetch until the user opens the P&G popup menu (avoids 12-module disk scan at boot).
  useEffect(() => {
    if (!menuOpen) return;
    if (!suiteState.loaded && !suiteState.loading && typeof fetch === 'function') {
      void refreshSuiteStatus(ctx);
    }
  }, [ctx, menuOpen, suiteState.loaded, suiteState.loading]);

  // One-shot check of agent-toolkit enableBoost only when the P&G popup opens.
  useEffect(() => {
    if (!menuOpen || !sessionId || !showHub || !toolkitModEnabled || !hasBoostProjection || typeof fetch !== 'function') {
      return undefined;
    }
    let cancelled = false;
    postJson(ctx, 'agent-toolkit/api/rpc', { action: 'boost-state', sessionId })
      .then((d) => {
        if (cancelled || !mountedRef.current) return;
        if (typeof d.config?.enableBoost === 'boolean') {
          setBoostConfigEnabled(d.config.enableBoost);
        }
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [ctx, menuOpen, sessionId, showHub, toolkitModEnabled, hasBoostProjection]);

  // One-shot check of grill autoExitWithPlan only when the P&G popup opens.
  useEffect(() => {
    if (!menuOpen || !sessionId || !showHub || !grillModEnabled || !hasPlanGrillProjections || typeof fetch !== 'function') {
      return undefined;
    }
    let cancelled = false;
    postJson(ctx, 'grill-me/api/state', { sessionId })
      .then((d) => {
        if (cancelled || !mountedRef.current) return;
        if (typeof d.config?.enableGrill === 'boolean') {
          setGrillConfigEnabled(d.config.enableGrill);
        }
        if (typeof d.config?.autoExitWithPlan === 'boolean') {
          setAutoExitWithPlan(d.config.autoExitWithPlan);
        }
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [ctx, menuOpen, sessionId, showHub, grillModEnabled, hasPlanGrillProjections]);

  const needsGrillPoll = grillModEnabled && !hasPlanGrillProjections;
  const needsBoostPoll = toolkitModEnabled && boostConfigEnabled && !hasBoostProjection;
  const needsSupervisePoll = automationModEnabled
    && (superviseConfigEnabled || (debateConfigEnabled && typeof openDebateWorkbench === 'function'));
  const needsAnyPoll = needsGrillPoll || needsBoostPoll || needsSupervisePoll;

  const isAutomationActive = Boolean(
    superviseLive?.active
    || projectedDebate?.active
    || debateLive?.running
    || debateLive?.patrolActive,
  );
  const pollIntervalMs = (needsGrillPoll || needsBoostPoll || isAutomationActive) ? 4000 : 15_000;

  const refreshLiveRpc = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;

    const tasks = [];
    if (needsGrillPoll) {
      tasks.push(
        postJson(ctx, 'grill-me/api/state', { sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            if (typeof d.config?.enableGrill === 'boolean') {
              setGrillConfigEnabled(d.config.enableGrill);
            }
            if (typeof d.config?.autoExitWithPlan === 'boolean') {
              setAutoExitWithPlan(d.config.autoExitWithPlan);
            }
            setFallbackModes((prev) => {
              const nextPlan = d.plan ?? prev.plan;
              const nextGrill = d.grill ?? prev.grill;
              if (shallowEqual(prev.plan, nextPlan) && shallowEqual(prev.grill, nextGrill)) {
                return prev;
              }
              return { ...prev, plan: nextPlan, grill: nextGrill };
            });
          })
          .catch(() => {}),
      );
    }
    if (needsBoostPoll) {
      tasks.push(
        postJson(ctx, 'agent-toolkit/api/rpc', { action: 'boost-state', sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            if (typeof d.config?.enableBoost === 'boolean') {
              setBoostConfigEnabled(d.config.enableBoost);
            }
            if (d.boost) {
              setFallbackModes(prev => (shallowEqual(prev.boost, d.boost) ? prev : { ...prev, boost: d.boost }));
            }
          })
          .catch(() => {}),
      );
    }
    if (needsSupervisePoll) {
      tasks.push(
        postJson(ctx, 'agents-debate/api/rpc', { action: 'capsule-state', sessionId })
          .then((d) => {
            if (!mountedRef.current) return;
            if (typeof d.config?.enableSupervisor === 'boolean') {
              setSuperviseConfigEnabled(d.config.enableSupervisor);
            }
            if (typeof d.config?.enableDebate === 'boolean') {
              setDebateConfigEnabled(d.config.enableDebate);
            }
            if (d.supervise) {
              setSuperviseLive(prev => (shallowEqual(prev, d.supervise) ? prev : d.supervise));
            }
            if (d.debate) {
              setDebateLive(prev => (shallowEqual(prev, d.debate) ? prev : d.debate));
            }
          })
          .catch(() => {}),
      );
    }
    await Promise.all(tasks);
  }, [ctx, sessionId, needsGrillPoll, needsBoostPoll, needsSupervisePoll]);

  const initialPollSessionRef = useRef('');

  // Only poll when the popup menu is open or an automation run is actively running;
  // eliminates permanent idle 15s/4s polling timers and eager startup RPCs at rest.
  const shouldPollLive = Boolean(sessionId && showHub && needsAnyPoll && (menuOpen || isAutomationActive));

  useEffect(() => {
    if (!shouldPollLive || typeof fetch !== 'function') {
      return undefined;
    }
    if (isDocumentVisible()) {
      void refreshLiveRpc();
    }
    const unsubVis = subscribeDocumentVisibility(() => {
      if (isDocumentVisible()) void refreshLiveRpc();
    });
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return unsubVis;
    }
    const timer = window.setInterval(() => {
      if (isDocumentVisible()) {
        void refreshLiveRpc();
      }
    }, pollIntervalMs);
    return () => {
      window.clearInterval(timer);
      unsubVis();
    };
  }, [shouldPollLive, pollIntervalMs, refreshLiveRpc]);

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

  const canGrill = grillModEnabled && grillConfigEnabled;
  const canBoost = toolkitModEnabled && boostConfigEnabled;
  const canSupervise = automationModEnabled && superviseConfigEnabled;
  const canDebate = automationModEnabled && debateConfigEnabled;

  const planView = projectedPlan ?? fallbackModes.plan;
  const grillView = projectedGrill ?? fallbackModes.grill;
  const boostView = projectedBoost ?? fallbackModes.boost;

  const planOn = effectiveProjectionActive(planView);
  const grillOn = effectiveProjectionActive(grillView);
  const bothOn = planOn && grillOn;
  const singlePlanOnly = planOn && !grillOn;
  const singleGrillOnly = grillOn && !planOn;
  const comboPending = Boolean(planView?.pending || grillView?.pending);
  const boostOn = canBoost && effectiveProjectionActive(boostView);
  const superviseOn = canSupervise && Boolean(superviseLive.active || projectedDebate?.active);
  const debateRunning = canDebate && Boolean(debateLive?.running || debateLive?.patrolActive);
  const superviseVerdict = superviseOn
    ? (superviseLive.lastVerdict && superviseLive.lastVerdict !== 'IDLE' ? superviseLive.lastVerdict : 'PASS')
    : 'IDLE';

  const keepFocus = (ev) => {
    if (ev.button === 0) ev.preventDefault();
  };

  const togglePlanGrill = async (target) => {
    if (busy || locked) return;
    setBusy(true);
    setError('');
    try {
      const out = await togglePlanGrillModes({
        ctx,
        sessionId,
        target,
        planView,
        grillView,
        autoExitWithPlan,
        executeCommand,
      });
      if (out.usedRpc) {
        if (!hasPlanGrillProjections) await refreshLiveRpc();
      } else if (mountedRef.current && (out.plan || out.grill)) {
        setFallbackModes(prev => ({
          ...prev,
          plan: out.plan ?? prev.plan,
          grill: out.grill ?? prev.grill,
        }));
      }
      if (out.planUnsupported && mountedRef.current) {
        setError(t('hubPlanUnsupportedFallback'));
      }
    } catch (err) {
      if (mountedRef.current) {
        const msg = err?.code === 'plan-unsupported'
          ? t('hubPlanUnsupported')
          : (err instanceof Error ? err.message : String(err));
        setError(msg);
      }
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
        if (!hasBoostProjection) await refreshLiveRpc();
      } else if (typeof fetch === 'function') {
        const d = await postJson(ctx, 'agent-toolkit/api/rpc', { action: 'boost-toggle', sessionId, active: desired });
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
      if (typeof executeCommand === 'function') {
        const err = await executeCommand(desired ? '/supervise on' : '/supervise off');
        if (err) throw new Error(err);
        if (mountedRef.current) {
          setSuperviseLive(prev => ({
            ...prev,
            active: desired,
            lastVerdict: desired ? (prev.lastVerdict && prev.lastVerdict !== 'IDLE' ? prev.lastVerdict : 'PASS') : 'IDLE',
          }));
        }
      } else if (typeof fetch === 'function') {
        const d = await postJson(ctx, 'agents-debate/api/rpc', {
          action: 'supervise-toggle',
          sessionId,
          active: desired,
        });
        if (mountedRef.current && d.status) {
          setSuperviseLive(d.status);
        }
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
  const superviseNeedsAttention = superviseVerdict === 'WARN' || superviseVerdict === 'CRITICAL';

  return (
    <span ref={wrapRef} className="dbe-hub-wrap" data-plugin={PLUGIN_ID} data-menu-open={String(menuOpen)}>
      <div className="dbe-hub-bar" role="group" aria-label={t('hubMenuHeading')} data-both-active={String(bothOn)}>
        {canGrill && (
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
            {bothOn && (
              <span
                className="dsh-sdot"
                data-tone="active"
                data-pending={comboPending ? 'true' : undefined}
                aria-hidden="true"
              />
            )}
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
            <span
              className="dsh-sdot"
              data-tone="active"
              data-pending={planView?.pending ? 'true' : undefined}
              aria-hidden="true"
            />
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
            <span
              className="dsh-sdot"
              data-tone="active"
              data-pending={grillView?.pending ? 'true' : undefined}
              aria-hidden="true"
            />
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
            <span
              className="dsh-sdot"
              data-tone="active"
              data-pending={boostView?.pending ? 'true' : undefined}
              aria-hidden="true"
            />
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
            aria-pressed={superviseNeedsAttention ? undefined : true}
            aria-haspopup={superviseNeedsAttention ? 'menu' : undefined}
            aria-expanded={superviseNeedsAttention ? menuOpen : undefined}
            title={`${t('hubSuperviseDesc')} (${superviseVerdict})`}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => {
              if (superviseNeedsAttention) {
                setMenuOpen(v => !v);
              } else {
                void toggleSupervise();
              }
            }}
          >
            <span
              className="dsh-sdot"
              data-verdict={superviseVerdict}
              data-pending={projectedDebate?.pending ? 'true' : undefined}
              aria-hidden="true"
            />
            <ShieldMiniIcon />
            <span>{superviseInlineLabel}</span>
          </button>
        )}

        {canDebate && typeof openDebateWorkbench === 'function' && (
          <button
            type="button"
            className="dbe-hub-btn dbe-hub-debate"
            data-active={String(debateRunning)}
            aria-label={t('hubDebateQuickTitle')}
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
            {debateRunning && <span className="dsh-sdot" data-tone="active" aria-hidden="true" />}
            <BetterAutomationMiniIcon />
          </button>
        )}

        <button
          type="button"
          className="dbe-hub-btn dbe-hub-more"
          data-open={String(menuOpen)}
          aria-haspopup="menu"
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
        <div className="dbe-hub-popover" role="menu" aria-label={t('hubMenuHeading')}>
          <div className="dbe-hub-popover-title">{t('hubMenuHeading')}</div>

          {canGrill && (
            <>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={bothOn}
                className="dbe-hub-item"
                data-active={String(bothOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('both'); }}
              >
                <span className="dbe-hub-item-main">
                  <span
                    className="dsh-sdot"
                    data-tone={bothOn ? 'active' : undefined}
                    data-pending={comboPending ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  <BoltIcon />
                  <span>{t('hubComboLabel')}</span>
                </span>
                <span className="dbe-hub-item-meta">/plan + /grill-me</span>
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={planOn}
                className="dbe-hub-item"
                data-active={String(planOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('plan'); }}
              >
                <span className="dbe-hub-item-main">
                  <span
                    className="dsh-sdot"
                    data-tone={planOn ? 'active' : undefined}
                    data-pending={planView?.pending ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  <span>{t('hubPlanLabel')} · {t('hubPlanDesc')}</span>
                </span>
                <span className="dbe-hub-item-meta">/plan</span>
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={grillOn}
                className="dbe-hub-item"
                data-active={String(grillOn)}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => { void togglePlanGrill('grill'); }}
              >
                <span className="dbe-hub-item-main">
                  <span
                    className="dsh-sdot"
                    data-tone={grillOn ? 'active' : undefined}
                    data-pending={grillView?.pending ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  <span>{t('hubGrillLabel')} · {t('hubGrillDesc')}</span>
                </span>
                <span className="dbe-hub-item-meta">/grill-me</span>
              </button>
            </>
          )}

          {canBoost && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={boostOn}
              className="dbe-hub-item"
              data-active={String(boostOn)}
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={() => { void toggleBoost(); }}
            >
              <span className="dbe-hub-item-main">
                <span
                  className="dsh-sdot"
                  data-tone={boostOn ? 'active' : undefined}
                  data-pending={boostView?.pending ? 'true' : undefined}
                  aria-hidden="true"
                />
                <RocketMiniIcon />
                <span>{t('hubBoostLabel')} · {t('hubBoostDesc')}</span>
              </span>
              <span className="dbe-hub-item-meta">/boost</span>
            </button>
          )}

          {canSupervise && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={superviseOn}
              className="dbe-hub-item"
              data-active={String(superviseOn)}
              data-verdict={superviseVerdict}
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={() => { void toggleSupervise(); }}
            >
              <span className="dbe-hub-item-main">
                <span
                  className="dsh-sdot"
                  data-verdict={superviseOn ? superviseVerdict : undefined}
                  data-pending={projectedDebate?.pending ? 'true' : undefined}
                  aria-hidden="true"
                />
                <ShieldMiniIcon />
                <span>{t('hubSuperviseLabel')} · {t('hubSuperviseDesc')}</span>
              </span>
              <span className="dbe-hub-item-meta">{superviseOn ? superviseVerdict : '/supervise'}</span>
            </button>
          )}

          {(canSupervise || canDebate) && typeof openDebateWorkbench === 'function' && (
            <div className="dbe-hub-actions">
              {canSupervise && (
                <button
                  type="button"
                  role="menuitem"
                  className="dbe-hub-audit-link"
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setMenuOpen(false);
                    const openErr = openDebateWorkbench({ subTab: 'supervise' });
                    if (typeof openErr === 'string' && openErr) {
                      setError(openErr);
                    }
                  }}
                >
                  {t('hubViewAuditBtn')}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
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
            </div>
          )}
        </div>
      )}

      {error && (
        <span className="dbe-hub-error" role="status" title={error}>
          {(error === t('hubPlanUnsupported') || error === t('hubPlanUnsupportedFallback')) ? error : t('hubToggleError')}
        </span>
      )}
    </span>
  );
}
