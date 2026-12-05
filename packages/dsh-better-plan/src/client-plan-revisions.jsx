import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { postHostJson } from '@local/dsh-better-shared/client';
import { getSessionTrailState, subscribeSessionTrail, updateSessionTrailState } from './client-trail-store.js';

const EMPTY_SUB = () => () => { /* No sessionStatus subscription available. */ };
const recordedPlanSignatures = new Set();

function readLivePendingPlan(sessionStatus, sessionId) {
  if (!sessionId || typeof sessionStatus?.getSnapshot !== 'function') return null;
  const pending = sessionStatus.getSnapshot()?.get(sessionId)?.pendingInteraction;
  if (pending?.kind !== 'plan-review' || !Array.isArray(pending.questions) || pending.questions.length !== 1) {
    return null;
  }
  const question = pending.questions[0];
  const callId = question?.intent?.kind === 'plan-review' && typeof question.intent.callId === 'string'
    ? question.intent.callId
    : '';
  const markdown = typeof question?.detail === 'string' ? question.detail : '';
  if (!callId || !markdown.trim()) return null;
  return {
    key: String(pending.key ?? ''),
    callId,
    markdown,
  };
}

function usePendingPlanReview(sessionStatus, sessionId) {
  const cachedRef = useRef(null);
  const readSnapshot = useCallback(() => {
    const next = readLivePendingPlan(sessionStatus, sessionId);
    const prev = cachedRef.current;
    if (!next) {
      cachedRef.current = null;
      return null;
    }
    if (prev && prev.key === next.key && prev.callId === next.callId && prev.markdown === next.markdown) {
      return prev;
    }
    cachedRef.current = next;
    return next;
  }, [sessionStatus, sessionId]);
  const subscribe = useCallback(
    listener => (sessionId && typeof sessionStatus?.subscribe === 'function' ? sessionStatus.subscribe(listener) : EMPTY_SUB()),
    [sessionStatus, sessionId],
  );
  return useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
}

function usePlanCyclesState(ctx, sessionId, triggerKey, visible) {
  const trailState = useSyncExternalStore(
    subscribeSessionTrail,
    () => getSessionTrailState(sessionId),
    () => getSessionTrailState(sessionId),
  );

  const refresh = useCallback(async () => {
    if (!sessionId || typeof fetch !== 'function') return;
    try {
      const payload = await postHostJson(ctx, 'better-plan/api/state', { sessionId });
      if (!payload?.ok) return;
      updateSessionTrailState(sessionId, {
        ...(Array.isArray(payload.planCycles) ? { planCycles: payload.planCycles } : {}),
        ...(Array.isArray(payload.walkthroughs) ? { walkthroughs: payload.walkthroughs } : {}),
        ...(payload.config ? { config: payload.config } : {}),
      });
    } catch {
      // Fall back silently to native plan document when host route is absent.
    }
  }, [ctx, sessionId]);

  useEffect(() => {
    if (visible && sessionId) void refresh();
  }, [visible, sessionId, triggerKey, refresh]);

  return {
    cycles: trailState.planCycles,
    reuseEnabled: trailState.config.reusePlanView !== false,
  };
}

function resolveTargetIdentity(target) {
  if (!target) return '';
  return String(target.callId ?? target.requestKey ?? '');
}

function bindTargetCallId(target, callId) {
  if (!target || target.kind !== 'plan' || !callId || target.callId === callId) return target;
  return { ...target, callId };
}

function resolveLatestActiveRevision(cycles) {
  if (!Array.isArray(cycles) || cycles.length === 0) return null;
  const last = cycles.at(-1);
  if (!last || last.status !== 'active' || !Array.isArray(last.revisions) || last.revisions.length === 0) {
    return null;
  }
  return last.revisions.at(-1) ?? null;
}

export function usePlanRevisions({ ctx, sessionId, target, document, sessionStatus, visible }) {
  const isSubagent = Boolean(target?.childSessionId);
  const targetIdentity = resolveTargetIdentity(target);
  const pendingPlan = usePendingPlanReview(sessionStatus, isSubagent ? '' : sessionId);
  const triggerKey = `${pendingPlan?.key ?? ''}:${pendingPlan?.callId ?? ''}:${targetIdentity}`;
  const { cycles, reuseEnabled } = usePlanCyclesState(ctx, isSubagent ? '' : sessionId, triggerKey, visible);

  // Sync authoritative raw Markdown (untrimmed) & callId to Host store so SSE and Walkthrough stay aligned.
  const syncCallId = pendingPlan?.callId || targetIdentity;
  const syncMarkdown = pendingPlan?.markdown
    ?? (typeof document?.markdown === 'string' && document.markdown.trim() ? document.markdown : '');

  useEffect(() => {
    if (!visible || !sessionId || isSubagent || !syncMarkdown || typeof fetch !== 'function') return;
    const sig = `${sessionId}::${syncCallId}::${syncMarkdown.length}::${syncMarkdown.slice(0, 64)}::${syncMarkdown.slice(-32)}`;
    if (recordedPlanSignatures.has(sig)) return;
    recordedPlanSignatures.add(sig);
    void postHostJson(ctx, 'better-plan/api/plan/record', {
      sessionId,
      callId: syncCallId,
      markdown: syncMarkdown,
      authoritative: true,
    }).then((payload) => {
      if (payload?.ok && Array.isArray(payload.planCycles)) {
        updateSessionTrailState(sessionId, { planCycles: payload.planCycles });
      }
    }).catch(() => {
      recordedPlanSignatures.delete(sig);
    });
  }, [ctx, visible, sessionId, isSubagent, syncCallId, syncMarkdown]);

  const latestActive = useMemo(() => resolveLatestActiveRevision(cycles), [cycles]);

  const { effectiveMarkdown, effectiveTarget } = useMemo(() => {
    if (isSubagent || !reuseEnabled) {
      return { effectiveMarkdown: document?.markdown, effectiveTarget: target };
    }
    // 1. When this tab already addresses the live pending review, keep exact verbatim markdown & callId.
    if (pendingPlan && target?.kind === 'plan' && target.callId === pendingPlan.callId) {
      return { effectiveMarkdown: pendingPlan.markdown, effectiveTarget: target };
    }
    // 2. When an active revision cycle has pushed/recorded a newer plan for this session,
    //    replace the reused tab in-place (preferring live pendingPlan verbatim so annotations stay bound).
    if (latestActive?.markdown) {
      if (pendingPlan && pendingPlan.markdown.trim() === latestActive.markdown.trim()) {
        return {
          effectiveMarkdown: pendingPlan.markdown,
          effectiveTarget: bindTargetCallId(target, pendingPlan.callId),
        };
      }
      const nativeMd = typeof document?.markdown === 'string' ? document.markdown : '';
      if (nativeMd && nativeMd.trim() === latestActive.markdown.trim()) {
        return { effectiveMarkdown: nativeMd, effectiveTarget: target };
      }
      return {
        effectiveMarkdown: latestActive.markdown,
        effectiveTarget: bindTargetCallId(target, latestActive.callId),
      };
    }
    return { effectiveMarkdown: document?.markdown, effectiveTarget: target };
  }, [isSubagent, reuseEnabled, pendingPlan, latestActive, document?.markdown, target]);

  return {
    effectiveMarkdown,
    effectiveTarget,
  };
}
