import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { postHostJson } from '@local/dsh-better-shared/client';

const EMPTY_SUB = () => () => { /* No sessionStatus subscription available. */ };

function findCycleForCallId(planCycles, callId) {
  if (!Array.isArray(planCycles) || planCycles.length === 0) return null;
  if (callId) {
    const matched = planCycles.find(
      c => Array.isArray(c?.revisions) && c.revisions.some(r => r.callId === callId),
    );
    if (matched) return matched;
  }
  return planCycles.at(-1) ?? null;
}

function resolveSelectedRevision(revisions, selectedRev) {
  if (!Array.isArray(revisions) || revisions.length === 0) return null;
  if (typeof selectedRev === 'number') {
    const picked = revisions.find(r => r.rev === selectedRev);
    if (picked) return picked;
  }
  return revisions.at(-1) ?? null;
}

function usePendingReviewKey(sessionStatus, sessionId) {
  const readKey = useCallback(() => {
    if (!sessionId || typeof sessionStatus?.getSnapshot !== 'function') return '';
    const pending = sessionStatus.getSnapshot()?.get(sessionId)?.pendingInteraction;
    return pending?.kind === 'plan-review' ? String(pending.key ?? '') : '';
  }, [sessionStatus, sessionId]);
  const subscribe = useCallback(
    listener => (sessionId && typeof sessionStatus?.subscribe === 'function' ? sessionStatus.subscribe(listener) : EMPTY_SUB()),
    [sessionStatus, sessionId],
  );
  return useSyncExternalStore(subscribe, readKey, readKey);
}

function usePlanCyclesState(ctx, sessionId, triggerKey, visible) {
  const [cycles, setCycles] = useState([]);
  const [reuseEnabled, setReuseEnabled] = useState(true);

  const refresh = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const payload = await postHostJson(ctx, 'better-plan/api/state', { sessionId });
      if (!payload?.ok) return;
      if (typeof payload.config?.reusePlanView === 'boolean') setReuseEnabled(payload.config.reusePlanView);
      if (Array.isArray(payload.planCycles)) setCycles(payload.planCycles);
    } catch {
      // Fall back silently to native plan document when host route is absent.
    }
  }, [ctx, sessionId]);

  useEffect(() => {
    if (visible && sessionId) void refresh();
  }, [visible, sessionId, triggerKey, refresh]);

  return { cycles, reuseEnabled };
}

function resolveEffectiveTarget(hasMultiple, activeCallId, target) {
  if (!hasMultiple || !activeCallId || !target) return target;
  return activeCallId === target.callId ? target : { ...target, callId: activeCallId };
}

export function usePlanRevisions({ ctx, sessionId, target, document, sessionStatus, visible }) {
  const [selectedRev, setSelectedRev] = useState(null);
  const pendingKey = usePendingReviewKey(sessionStatus, sessionId);
  const triggerKey = `${pendingKey}:${target?.callId ?? ''}`;
  const { cycles, reuseEnabled } = usePlanCyclesState(ctx, sessionId, triggerKey, visible);

  const cycle = useMemo(() => findCycleForCallId(cycles, target?.callId), [cycles, target?.callId]);
  const revisions = useMemo(() => (Array.isArray(cycle?.revisions) ? cycle.revisions : []), [cycle]);
  const latest = revisions.at(-1) ?? null;
  const active = useMemo(() => resolveSelectedRevision(revisions, selectedRev), [revisions, selectedRev]);
  const hasMultiple = reuseEnabled && revisions.length > 1;
  const isViewingLatest = !active || !latest || active.rev === latest.rev;
  const effectiveMarkdown = hasMultiple && active?.markdown ? active.markdown : document?.markdown;
  const effectiveTarget = useMemo(
    () => resolveEffectiveTarget(hasMultiple, active?.callId, target),
    [hasMultiple, active?.callId, target],
  );

  return {
    hasMultiple,
    revisions,
    activeRev: active?.rev ?? null,
    latestRev: latest?.rev ?? null,
    isViewingLatest,
    effectiveMarkdown,
    effectiveTarget,
    selectRevision: rev => setSelectedRev(rev === latest?.rev ? null : rev),
    jumpToLatest: () => setSelectedRev(null),
  };
}

export function PlanRevisionBar({ revisions, activeRev, latestRev, isViewingLatest, onSelect, onJumpLatest, t }) {
  if (!Array.isArray(revisions) || revisions.length < 2) return null;
  return (
    <div className="dbp-rev-bar" role="region" aria-label={t('planRevisions')}>
      <div className="dbp-rev-left">
        <span className="dsh-sdot" data-tone={isViewingLatest ? 'active' : 'warn'} aria-hidden="true" />
        <label className="dbp-rev-label">
          <span>{t('planRevisions')}</span>
          <select
            className="dbp-rev-select"
            value={String(activeRev ?? latestRev ?? '')}
            onChange={ev => onSelect(Number(ev.target.value))}
          >
            {revisions.map(rev => (
              <option key={rev.rev} value={String(rev.rev)}>
                {rev.rev === latestRev
                  ? t('planRevLatestOption', { rev: rev.rev })
                  : t('planRevOption', { rev: rev.rev })}
              </option>
            ))}
          </select>
        </label>
        <span className="dbp-rev-count">{t('planRevCount', { count: revisions.length })}</span>
      </div>
      {!isViewingLatest && (
        <button type="button" className="dbp-code-btn dbp-rev-jump" onClick={onJumpLatest}>
          {t('planRevBackToLatest', { rev: latestRev })}
        </button>
      )}
    </div>
  );
}
