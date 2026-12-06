import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  buildRemoteCommandExecutor,
  effectiveProjectionActive as effectiveActive,
  ensureStyles,
  getComposerHubActive,
  postHostJson,
  resolveComposerSessionId,
  subscribeComposerHubActive,
  togglePlanGrillModes,
} from '@local/dsh-better-shared/client';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import css from './grill-me.css';

export const GRILL_CAPSULE_SLOT = 'conversation.input.right';
export const GRILL_CAPSULE_ID = '@local/dsh-better-plan:grill-capsule';
const GRILL_STYLE_ID = 'dsh-better-plan-grill-capsule';
const COMBINED_CSS = `${minimalistCss}\n${css}`;
const DEFAULT_MODE = Object.freeze({ active: false, pending: false });

function BoltIcon() {
  return (
    <svg className="dgm-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8.9 1.8 3.6 8.6h4l-.5 5.6 5.3-6.8h-4l.5-5.6Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon({ open }) {
  return (
    <svg className="dgm-chevron" data-open={String(Boolean(open))} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M3 4.5 6 7.5l3-3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function keepFocus(event) {
  if (event.button === 0) event.preventDefault();
}

function useTransientError() {
  const [error, setError] = useState('');
  useEffect(() => {
    if (!error || typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      return undefined;
    }
    const timer = window.setTimeout(() => setError(''), 4000);
    return () => window.clearTimeout(timer);
  }, [error]);
  return [error, setError];
}

function usePopoverDismiss(menuOpen, wrapRef, setMenuOpen) {
  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return undefined;
    const onPointerDown = (ev) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target)) setMenuOpen(false);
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
  }, [menuOpen, wrapRef, setMenuOpen]);
}

function applyStatePayload(payload, setters) {
  if (typeof payload?.config?.enableGrill === 'boolean') {
    setters.setGrillEnabled(payload.config.enableGrill);
  }
  if (typeof payload?.config?.showComposerCapsule === 'boolean') {
    setters.setShowCapsule(payload.config.showComposerCapsule);
  }
  if (typeof payload?.config?.autoExitWithPlan === 'boolean') {
    setters.setAutoExitWithPlan(payload.config.autoExitWithPlan);
  }
  setters.setFallbackState({
    plan: payload.plan ?? DEFAULT_MODE,
    grill: payload.grill ?? DEFAULT_MODE,
  });
}

function isTabVisible() {
  return typeof document === 'undefined' || (!document.hidden && document.visibilityState !== 'hidden');
}

function shouldApplyFallbackPayload(mountedRef, reqSeqRef, activeSessionRef, reqSeq, reqSessionId, payload) {
  return Boolean(
    mountedRef.current
    && reqSeqRef.current === reqSeq
    && activeSessionRef.current === reqSessionId
    && payload?.ok,
  );
}

function useGrillFallbackState(ctx, sessionId, hubActive, hasLiveProjections) {
  const [fallbackState, setFallbackState] = useState({ plan: DEFAULT_MODE, grill: DEFAULT_MODE });
  const [grillEnabled, setGrillEnabled] = useState(true);
  const [showCapsule, setShowCapsule] = useState(true);
  const [autoExitWithPlan, setAutoExitWithPlan] = useState(true);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    setFallbackState({ plan: DEFAULT_MODE, grill: DEFAULT_MODE });
  }, [sessionId]);

  const refreshFallback = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    const reqSeq = reqSeqRef.current + 1;
    reqSeqRef.current = reqSeq;
    try {
      const payload = await postHostJson(ctx, 'grill-me/api/state', { sessionId });
      if (shouldApplyFallbackPayload(mountedRef, reqSeqRef, activeSessionRef, reqSeq, sessionId, payload)) {
        applyStatePayload(payload, { setGrillEnabled, setShowCapsule, setAutoExitWithPlan, setFallbackState });
      }
    } catch {
      // Ignore transient network errors on background poll.
    }
  }, [ctx, sessionId]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    let cancelled = false;
    const poll = () => { if (!cancelled) void refreshFallback(); };
    poll();
    if (hasLiveProjections || typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return () => {
        cancelled = true;
        reqSeqRef.current += 1;
      };
    }
    const timer = window.setInterval(() => {
      if (isTabVisible()) poll();
    }, 3000);
    return () => {
      cancelled = true;
      reqSeqRef.current += 1;
      window.clearInterval(timer);
    };
  }, [sessionId, hubActive, hasLiveProjections, refreshFallback]);

  return {
    fallbackState,
    setFallbackState,
    grillEnabled,
    showCapsule,
    autoExitWithPlan,
    mountedRef,
    refreshFallback,
  };
}

function SingleModeButton({ kind, view, title, label, disabled, onToggle }) {
  return (
    <button
      type="button"
      className={`dgm-btn dgm-btn-${kind}`}
      data-active="true"
      data-pending={String(Boolean(view?.pending))}
      aria-pressed="true"
      title={title}
      disabled={disabled}
      onMouseDown={keepFocus}
      onClick={() => onToggle(kind)}
    >
      <span className="dsh-sdot" data-tone="active" data-pending={view?.pending ? 'true' : undefined} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

function GrillPopoverMenu({ planOn, grillOn, planView, grillView, disabled, onToggle, t }) {
  return (
    <div className="dgm-popover" role="menu" aria-label={t('grillMenuHeading')}>
      <div className="dgm-popover-title">{t('grillMenuHeading')}</div>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={planOn}
        className="dgm-menu-item"
        data-active={String(planOn)}
        disabled={disabled}
        onMouseDown={keepFocus}
        onClick={() => onToggle('plan')}
      >
        <span className="dgm-menu-label">
          <span
            className="dsh-sdot"
            data-tone={planOn ? 'active' : undefined}
            data-pending={planView?.pending ? 'true' : undefined}
            aria-hidden="true"
          />
          <span>{t('grillPlanLabel')}</span>
        </span>
        <span className="dgm-menu-cmd">/plan</span>
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={grillOn}
        className="dgm-menu-item"
        data-active={String(grillOn)}
        disabled={disabled}
        onMouseDown={keepFocus}
        onClick={() => onToggle('grill')}
      >
        <span className="dgm-menu-label">
          <span
            className="dsh-sdot"
            data-tone={grillOn ? 'active' : undefined}
            data-pending={grillView?.pending ? 'true' : undefined}
            aria-hidden="true"
          />
          <span>{t('grillLabel')}</span>
        </span>
        <span className="dgm-menu-cmd">/grill-me</span>
      </button>
    </div>
  );
}

function formatToggleError(err, t) {
  if (err?.code === 'plan-unsupported') return t('grillPlanUnsupported');
  return err instanceof Error ? err.message : String(err);
}

function formatErrorBanner(error, t) {
  if (error === t('grillPlanUnsupported') || error === t('grillPlanUnsupportedFallback')) {
    return error;
  }
  return t('grillToggleFailed');
}

function formatModeTitle(active, pending, onKey, offKey, t) {
  return `${active ? t(onKey) : t(offKey)}${pending ? t('grillPendingSuffix') : ''}`;
}

async function runModeToggle(target, deps) {
  const { ctx, sessionId, planView, grillView, autoExitWithPlan, executeCommand, hasLiveProjections, mountedRef, refreshFallback, setFallbackState, setError, t } = deps;
  const out = await togglePlanGrillModes({
    ctx, sessionId, target, planView, grillView, autoExitWithPlan, executeCommand,
  });
  if (out.usedRpc) {
    if (!hasLiveProjections) await refreshFallback();
  } else if (mountedRef.current && (out.plan || out.grill)) {
    setFallbackState({ plan: out.plan ?? DEFAULT_MODE, grill: out.grill ?? DEFAULT_MODE });
  }
  if (out.planUnsupported && mountedRef.current) {
    setError(t('grillPlanUnsupportedFallback'));
  }
}

function GrillCapsuleGroup({ planView, grillView, planOn, grillOn, bothOn, menuOpen, disabled, locked, onToggle, onToggleMenu, t }) {
  const comboPending = Boolean(planView?.pending || grillView?.pending);
  return (
    <div className="dgm-capsule" role="group" aria-label={t('grillMenuHeading')} data-both-active={String(bothOn)}>
      <button
        type="button"
        className="dgm-btn dgm-btn-combo"
        data-active={String(bothOn)}
        aria-pressed={bothOn}
        title={bothOn ? t('grillComboTitleOn') : t('grillComboTitleOff')}
        disabled={disabled}
        onMouseDown={keepFocus}
        onClick={() => onToggle('both')}
      >
        {bothOn && (
          <span className="dsh-sdot" data-tone="active" data-pending={comboPending ? 'true' : undefined} aria-hidden="true" />
        )}
        <BoltIcon />
        <span>{t('grillComboLabel')}</span>
      </button>

      {planOn && !grillOn && (
        <SingleModeButton
          kind="plan"
          view={planView}
          title={formatModeTitle(planOn, planView?.pending, 'grillPlanTitleOn', 'grillPlanTitleOff', t)}
          label={t('grillPlanLabel')}
          disabled={disabled}
          onToggle={onToggle}
        />
      )}

      {grillOn && !planOn && (
        <SingleModeButton
          kind="grill"
          view={grillView}
          title={formatModeTitle(grillOn, grillView?.pending, 'grillTitleOn', 'grillTitleOff', t)}
          label={t('grillLabel')}
          disabled={disabled}
          onToggle={onToggle}
        />
      )}

      <button
        type="button"
        className="dgm-btn dgm-btn-more"
        data-open={String(menuOpen)}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={t('grillMoreTitle')}
        disabled={Boolean(locked)}
        onMouseDown={keepFocus}
        onClick={onToggleMenu}
      >
        <ChevronIcon open={menuOpen} />
      </button>
    </div>
  );
}

function resolveTranslator(rawT) {
  return typeof rawT === 'function' ? rawT : (k => en.ui[k] ?? k);
}

function readProjected(useProjection, key) {
  return typeof useProjection === 'function' ? useProjection(key) : undefined;
}

function isCapsuleHidden(hubActive, sessionId, state) {
  return hubActive || !sessionId || !state.grillEnabled || !state.showCapsule;
}

export function GrillCapsuleControl(props) {
  const { ctx = null, sessionId: injectedSessionId, useProjection, executeCommand, t: rawT, locked = false } = props;
  const sessionId = resolveComposerSessionId(ctx, injectedSessionId ?? props.session?.id);
  const t = resolveTranslator(rawT);
  const hubActive = useSyncExternalStore(subscribeComposerHubActive, getComposerHubActive, getComposerHubActive);

  useEffect(() => {
    if (!hubActive) ensureStyles(GRILL_STYLE_ID, COMBINED_CSS);
  }, [hubActive]);

  const projectedPlan = readProjected(useProjection, 'plan');
  const projectedGrill = readProjected(useProjection, 'grill');
  const hasLiveProjections = projectedPlan !== undefined && projectedGrill !== undefined;
  const state = useGrillFallbackState(ctx, sessionId, hubActive, hasLiveProjections);

  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useTransientError();
  const wrapRef = useRef(null);
  usePopoverDismiss(menuOpen, wrapRef, setMenuOpen);

  if (isCapsuleHidden(hubActive, sessionId, state)) return null;

  const planView = projectedPlan ?? state.fallbackState.plan;
  const grillView = projectedGrill ?? state.fallbackState.grill;
  const planOn = effectiveActive(planView);
  const grillOn = effectiveActive(grillView);
  const bothOn = planOn && grillOn;
  const disabled = busy || Boolean(locked);

  function onToggle(target) {
    if (disabled) return;
    setBusy(true);
    setError('');
    void runModeToggle(target, {
      ctx, sessionId, planView, grillView, autoExitWithPlan: state.autoExitWithPlan,
      executeCommand, hasLiveProjections, mountedRef: state.mountedRef,
      refreshFallback: state.refreshFallback, setFallbackState: state.setFallbackState, setError, t,
    }).catch((err) => {
      if (state.mountedRef.current) setError(formatToggleError(err, t));
    }).finally(() => {
      if (state.mountedRef.current) setBusy(false);
    });
  }

  return (
    <span ref={wrapRef} className="dgm-capsule-wrap" data-plugin={GRILL_CAPSULE_ID} data-menu-open={String(menuOpen)}>
      <GrillCapsuleGroup
        planView={planView}
        grillView={grillView}
        planOn={planOn}
        grillOn={grillOn}
        bothOn={bothOn}
        menuOpen={menuOpen}
        disabled={disabled}
        locked={locked}
        onToggle={onToggle}
        onToggleMenu={() => setMenuOpen(v => !v)}
        t={t}
      />
      {menuOpen && (
        <GrillPopoverMenu
          planOn={planOn}
          grillOn={grillOn}
          planView={planView}
          grillView={grillView}
          disabled={disabled}
          onToggle={onToggle}
          t={t}
        />
      )}
      {error && (
        <span className="dgm-error" role="status" title={error}>
          {formatErrorBanner(error, t)}
        </span>
      )}
    </span>
  );
}

export function registerGrillCapsule(scope, localeNs) {
  const slots = scope?.slots;
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') {
    return () => { /* Slot service unavailable. */ };
  }
  const t = scope.locale?.bind?.(localeNs);
  const dispose = slots.inject(GRILL_CAPSULE_SLOT, () => slots.register({
    name: GRILL_CAPSULE_SLOT,
    id: GRILL_CAPSULE_ID,
    order: 950,
    locale: localeNs,
    inject: (rawSessionId) => {
      const sessionId = resolveComposerSessionId(scope, rawSessionId);
      const executeCommand = buildRemoteCommandExecutor(scope, sessionId);
      return {
        ctx: scope,
        sessionId,
        ...(t ? { t } : {}),
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, GrillCapsuleControl));
  return () => {
    if (typeof dispose === 'function') dispose();
  };
}
