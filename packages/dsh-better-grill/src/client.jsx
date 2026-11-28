import { useCallback, useEffect, useRef, useState } from 'react';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import css from './grill-me.css';

const PLUGIN_ID = '@local/dsh-better-grill';
const LOCALE_NS = 'grillMe';
const SLOT_NAME = 'conversation.input.right';
const COMPOSER_HUB_FLAG = '__DSH_EXPERIENCE_COMPOSER_HUB__';
const COMPOSER_HUB_EVENT = 'dsh-experience-composer-hub';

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

function resolveApiUrl(routePath) {
  const clean = routePath.replace(/^\/+/, '');
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(clean, window.location.href).href;
    } catch {
      // Fall back to relative path.
    }
  }
  return `/${clean}`;
}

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

export function effectiveActive(projection) {
  if (!projection || typeof projection !== 'object') return false;
  return Boolean(projection.pending ? !projection.active : projection.active);
}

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

export function GrillCapsuleControl(props) {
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

  const projectedPlan = typeof useProjection === 'function' ? useProjection('plan') : undefined;
  const projectedGrill = typeof useProjection === 'function' ? useProjection('grill') : undefined;
  const hasLiveProjections = projectedPlan !== undefined && projectedGrill !== undefined;

  const [fallbackState, setFallbackState] = useState({
    plan: { active: false, pending: false },
    grill: { active: false, pending: false },
  });
  const [showCapsuleInConfig, setShowCapsuleInConfig] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  const wrapRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refreshFallback = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const response = await fetch(resolveApiUrl('grill-me/api/state'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      if (!response.ok) return;
      const payload = await response.json();
      if (mountedRef.current && payload?.ok) {
        if (typeof payload.config?.showComposerCapsule === 'boolean') {
          setShowCapsuleInConfig(payload.config.showComposerCapsule);
        }
        setFallbackState({
          plan: payload.plan ?? { active: false, pending: false },
          grill: payload.grill ?? { active: false, pending: false },
        });
      }
    } catch {
      // Ignore transient network errors on background poll.
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || hubActive) return undefined;
    void refreshFallback();
    if (hasLiveProjections || typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshFallback();
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [sessionId, hubActive, hasLiveProjections, refreshFallback]);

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

  if (hubActive || !sessionId || !showCapsuleInConfig) return null;

  const planView = projectedPlan ?? fallbackState.plan;
  const grillView = projectedGrill ?? fallbackState.grill;
  const planOn = effectiveActive(planView);
  const grillOn = effectiveActive(grillView);
  const bothOn = planOn && grillOn;
  const singlePlanOnly = planOn && !grillOn;
  const singleGrillOnly = grillOn && !planOn;

  const toggleMode = async (target) => {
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
        if (!hasLiveProjections) await refreshFallback();
      } else if (typeof fetch === 'function') {
        const res = await fetch(resolveApiUrl('grill-me/api/toggle'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, target, active: desired }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if (mountedRef.current) {
          setFallbackState({
            plan: data.plan ?? { active: false, pending: false },
            grill: data.grill ?? { active: false, pending: false },
          });
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const keepFocus = (event) => {
    if (event.button === 0) event.preventDefault();
  };

  const disabled = busy || Boolean(locked);
  const comboTitle = `${bothOn ? t('comboTitleOn') : t('comboTitleOff')}`;
  const planTitle = `${planOn ? t('planTitleOn') : t('planTitleOff')}${planView?.pending ? t('pendingSuffix') : ''}`;
  const grillTitle = `${grillOn ? t('grillTitleOn') : t('grillTitleOff')}${grillView?.pending ? t('pendingSuffix') : ''}`;

  return (
    <span ref={wrapRef} className="dgm-capsule-wrap" data-plugin={PLUGIN_ID}>
      <div className="dgm-capsule" role="group" aria-label="Plan and Grill-Me collaboration modes" data-both-active={String(bothOn)}>
        <button
          type="button"
          className="dgm-btn dgm-btn-combo"
          data-active={String(bothOn)}
          aria-pressed={bothOn}
          title={comboTitle}
          disabled={disabled}
          onMouseDown={keepFocus}
          onClick={() => { void toggleMode('both'); }}
        >
          <BoltIcon />
          <span>{t('comboLabel')}</span>
        </button>

        {singlePlanOnly && (
          <button
            type="button"
            className="dgm-btn dgm-btn-plan"
            data-active="true"
            data-pending={String(Boolean(planView?.pending))}
            aria-pressed="true"
            title={planTitle}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void toggleMode('plan'); }}
          >
            <span className="dgm-dot" aria-hidden="true" />
            <span>{t('planLabel')}</span>
          </button>
        )}

        {singleGrillOnly && (
          <button
            type="button"
            className="dgm-btn dgm-btn-grill"
            data-active="true"
            data-pending={String(Boolean(grillView?.pending))}
            aria-pressed="true"
            title={grillTitle}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void toggleMode('grill'); }}
          >
            <span className="dgm-dot" aria-hidden="true" />
            <span>{t('grillLabel')}</span>
          </button>
        )}

        <button
          type="button"
          className="dgm-btn dgm-btn-more"
          data-open={String(menuOpen)}
          aria-expanded={menuOpen}
          title={t('moreTitle')}
          disabled={Boolean(locked)}
          onMouseDown={keepFocus}
          onClick={() => setMenuOpen(v => !v)}
        >
          <ChevronIcon open={menuOpen} />
        </button>
      </div>

      {menuOpen && (
        <div className="dgm-popover" role="menu">
          <div className="dgm-popover-title">{t('menuHeading')}</div>
          <button
            type="button"
            className="dgm-menu-item"
            data-active={String(planOn)}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void toggleMode('plan'); }}
          >
            <span className="dgm-menu-label">
              <span className="dgm-dot" aria-hidden="true" />
              <span>{t('planLabel')}</span>
            </span>
            <span className="dgm-menu-cmd">/plan</span>
          </button>
          <button
            type="button"
            className="dgm-menu-item"
            data-active={String(grillOn)}
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => { void toggleMode('grill'); }}
          >
            <span className="dgm-menu-label">
              <span className="dgm-dot" aria-hidden="true" />
              <span>{t('grillLabel')}</span>
            </span>
            <span className="dgm-menu-cmd">/grill-me</span>
          </button>
        </div>
      )}

      {error && (
        <span className="dgm-error" role="status" title={error}>
          {t('toggleFailed')}
        </span>
      )}
    </span>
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
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-grill-me: dictionaries');
  const t = ctx.locale.bind(LOCALE_NS);

  ctx.slots.inject(SLOT_NAME, () => ctx.slots.register({
    name: SLOT_NAME,
    id: PLUGIN_ID,
    order: 950,
    locale: LOCALE_NS,
    inject: (sessionId) => {
      const executeCommand = buildRemoteCommandExecutor(ctx, sessionId);
      return {
        sessionId,
        t,
        ...(executeCommand ? { executeCommand } : {}),
      };
    },
  }, GrillCapsuleControl));
}
