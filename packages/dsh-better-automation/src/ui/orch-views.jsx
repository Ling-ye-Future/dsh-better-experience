import { Fragment, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import {
  CountdownBadge,
  getDebatePhaseLabel,
  isDebatePhaseRunning,
} from './shared.jsx';

export const BASE_ACTIONABLE_KINDS = new Set(['bot', 'patrol', 'group', 'supervise']);
export const CANVAS_MIN_SCALE = 0.4;
export const CANVAS_MAX_SCALE = 2.4;

export function cleanDisplayTitle(raw) {
  return String(raw ?? '')
    .replace(/`+/g, '')
    .replace(/^['"\s]+|['"\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function summarizeToolTrail(recentTools, maxGroups = 3) {
  if (!Array.isArray(recentTools) || recentTools.length === 0) return [];
  const collapsed = [];
  for (const rawName of recentTools) {
    const name = String(rawName ?? '').trim();
    if (!name) continue;
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.name === name) {
      prev.count += 1;
    } else {
      collapsed.push({ name, count: 1 });
    }
  }
  return collapsed.slice(-maxGroups).map(g => (g.count > 1 ? `${g.name} ×${g.count}` : g.name));
}

export function isNodeActionable(node) {
  if (!node) return false;
  if (node.kind === 'archive') {
    return Array.isArray(node.archivedItems) && node.archivedItems.some(it => isNodeActionable(it));
  }
  if (BASE_ACTIONABLE_KINDS.has(node.kind)) return true;
  return Boolean(node.actionable);
}

export function openOrchestrationNode(node, handlers = {}) {
  if (!node) return;
  const {
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  } = handlers;

  if (node.kind === 'bot' || node.kind === 'patrol') onOpenAuto?.(node.item.id);
  else if (node.kind === 'group') onOpenCollab?.(node.group.id);
  else if (node.kind === 'peer-main' && node.linkedDebateId) onOpenCollab?.(node.linkedDebateId);
  else if ((node.kind === 'peer-bot' || node.kind === 'peer-patrol' || node.kind === 'peer-supervise') && node.linkedDebateId) {
    onOpenCollab?.(node.linkedDebateId);
  }
  else if (node.kind === 'supervise') onOpenSupervise?.();
  else if (node.kind === 'sidechat' && node.sidechat) onOpenSidechat?.(node.sidechat.id, node.sidechat.title, node.sidechat.parentSession);
  else if (node.kind === 'subagent' && node.subagent) onOpenSubagent?.(node.subagent.id, node.subagent.parentSession);
  else if (node.kind === 'placeholder') onOpenQuickSetup?.('bot');
  else if (node.kind === 'main' && node.latestCheckpoint) onLocateMainCheckpoint?.(node.latestCheckpoint);
}

export function CanvasViewportToolbar({
  t,
  scale = 1,
  onZoomOut,
  onZoomIn,
  onReset,
  extraButtons = null,
}) {
  return (
    <div
      className="dad-wf-toolbar"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        title={t('orchZoomOutTitle')}
        aria-label="zoom out"
        onClick={onZoomOut}
      >
        −
      </button>
      <span className="dad-wf-zoom-readout">{Math.round(scale * 100)}%</span>
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        title={t('orchZoomInTitle')}
        aria-label="zoom in"
        onClick={onZoomIn}
      >
        +
      </button>
      <button
        type="button"
        className="dad-btn-ghost dad-btn-xs"
        onClick={onReset}
      >
        {t('orchFitView')}
      </button>
      {extraButtons}
    </div>
  );
}

function formatViewportTransform(vp) {
  return `translate3d(${Math.round(vp.x)}px, ${Math.round(vp.y)}px, 0) scale(${vp.scale})`;
}

export const HUD_OVERLAY_SAFE_INSET = 56;

export function computeFitViewport({
  containerW,
  containerH,
  worldW = 640,
  worldH = 320,
  minScale = CANVAS_MIN_SCALE,
  fitPadding = 12,
  fitBottomInset = 0,
}) {
  const cw = containerW || worldW;
  const ch = containerH || worldH;
  const bottomInset = Math.max(0, Number(fitBottomInset) || 0);
  const usableH = Math.max(120, ch - bottomInset);
  const gw = Math.max(180, worldW);
  const gh = Math.max(140, worldH);
  const rawScale = Math.min(
    (cw - fitPadding * 2) / gw,
    (usableH - fitPadding * 2) / gh,
  );
  const scale = Number(Math.min(1, Math.max(Math.max(minScale, 0.45), rawScale)).toFixed(3));
  const x = Math.round((cw - gw * scale) / 2);
  const y = Math.round((usableH - gh * scale) / 2);
  return { x, y, scale };
}

export function useCanvasViewport({
  shellRef,
  worldRef = null,
  worldW = 640,
  worldH = 320,
  minScale = CANVAS_MIN_SCALE,
  maxScale = CANVAS_MAX_SCALE,
  fitPadding = 12,
  fitBottomInset = 0,
  autoFitKey = '',
  resetOnKeyChange = false,
  suspendAutoFit = false,
  onBlankClick = null,
}) {
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const viewportRef = useRef(viewport);
  const panRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const suspendAutoFitRef = useRef(Boolean(suspendAutoFit));
  suspendAutoFitRef.current = Boolean(suspendAutoFit);
  const pendingAutoFitRef = useRef(false);
  const prevAutoFitKeyRef = useRef(autoFitKey);
  const suppressClickUntilRef = useRef(0);
  const wheelCommitTimerRef = useRef(null);

  const applyTransform = useCallback((vp) => {
    const worldEl = worldRef?.current;
    if (worldEl) {
      worldEl.style.transform = formatViewportTransform(vp);
    }
  }, [worldRef]);

  const applyTransformRef = useRef(applyTransform);
  applyTransformRef.current = applyTransform;

  const rafCoalescerRef = useRef(null);
  if (!rafCoalescerRef.current) {
    rafCoalescerRef.current = createRafCoalescer(() => {
      if (worldRef?.current) {
        applyTransformRef.current(viewportRef.current);
      } else {
        setViewport({ ...viewportRef.current });
      }
    });
  }

  useEffect(() => () => {
    rafCoalescerRef.current?.cancel();
    if (wheelCommitTimerRef.current !== null) {
      clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
  }, []);

  const commitViewport = useCallback((next) => {
    viewportRef.current = next;
    applyTransform(next);
    setViewport(next);
  }, [applyTransform]);

  const fitView = useCallback(() => {
    const el = shellRef.current;
    if (!el) {
      commitViewport({ x: 0, y: 0, scale: 1 });
      return;
    }
    commitViewport(computeFitViewport({
      containerW: el.clientWidth,
      containerH: el.clientHeight,
      worldW,
      worldH,
      minScale,
      fitPadding,
      fitBottomInset,
    }));
  }, [shellRef, worldW, worldH, fitPadding, fitBottomInset, minScale, commitViewport]);

  useEffect(() => {
    if (resetOnKeyChange && prevAutoFitKeyRef.current !== autoFitKey) {
      prevAutoFitKeyRef.current = autoFitKey;
      userAdjustedRef.current = false;
    }
    if (!userAdjustedRef.current) {
      if (suspendAutoFitRef.current) {
        pendingAutoFitRef.current = true;
      } else {
        pendingAutoFitRef.current = false;
        fitView();
      }
    }
  }, [autoFitKey, resetOnKeyChange, fitView]);

  useEffect(() => {
    if (!suspendAutoFit && pendingAutoFitRef.current && !userAdjustedRef.current) {
      pendingAutoFitRef.current = false;
      fitView();
    }
  }, [suspendAutoFit, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
      if (userAdjustedRef.current) return;
      if (suspendAutoFitRef.current) {
        pendingAutoFitRef.current = true;
        return;
      }
      fitView();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [shellRef, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    const onWheel = (ev) => {
      ev.preventDefault();
      userAdjustedRef.current = true;
      const rect = el.getBoundingClientRect();
      const cx = ev.clientX - rect.left;
      const cy = ev.clientY - rect.top;
      const prev = viewportRef.current;
      const factor = ev.deltaY < 0 ? 1.11 : 0.9;
      const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      viewportRef.current = {
        scale: nextScale,
        x: Math.round(cx - (cx - prev.x) * ratio),
        y: Math.round(cy - (cy - prev.y) * ratio),
      };
      rafCoalescerRef.current.schedule();
      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
      }
      wheelCommitTimerRef.current = setTimeout(() => {
        wheelCommitTimerRef.current = null;
        rafCoalescerRef.current.flush();
        setViewport({ ...viewportRef.current });
      }, 120);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
    };
  }, [shellRef, minScale, maxScale]);

  const zoomBy = useCallback((factor) => {
    const el = shellRef.current;
    const cw = (el?.clientWidth || worldW) / 2;
    const ch = (el?.clientHeight || worldH) / 2;
    userAdjustedRef.current = true;
    const prev = viewportRef.current;
    const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
    const ratio = nextScale / prev.scale;
    commitViewport({
      scale: nextScale,
      x: Math.round(cw - (cw - prev.x) * ratio),
      y: Math.round(ch - (ch - prev.y) * ratio),
    });
  }, [shellRef, worldW, worldH, minScale, maxScale, commitViewport]);

  const resetView = useCallback(() => {
    userAdjustedRef.current = false;
    fitView();
  }, [fitView]);

  const onPointerDown = useCallback((ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target?.closest?.('.dad-wf-toolbar, .dad-hud-bar, .dad-syn-back-btn')) return;
    panRef.current = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      origX: viewportRef.current.x,
      origY: viewportRef.current.y,
      moved: false,
      captured: false,
    };
  }, []);

  const onPointerMove = useCallback((ev) => {
    const p = panRef.current;
    if (!p) return;
    const dx = ev.clientX - p.startX;
    const dy = ev.clientY - p.startY;
    if (!p.moved && Math.hypot(dx, dy) >= 4) {
      p.moved = true;
      userAdjustedRef.current = true;
      setIsPanning(true);
      if (!p.captured && p.pointerId !== undefined) {
        try {
          shellRef.current?.setPointerCapture?.(p.pointerId);
          p.captured = true;
        } catch {
          // Ignore optional pointer capture failure.
        }
      }
    }
    if (p.moved) {
      viewportRef.current = {
        ...viewportRef.current,
        x: Math.round(p.origX + dx),
        y: Math.round(p.origY + dy),
      };
      rafCoalescerRef.current.schedule();
    }
  }, [shellRef]);

  const onPointerUp = useCallback((ev) => {
    const p = panRef.current;
    panRef.current = null;
    if (!p) return;
    if (p.captured && p.pointerId !== undefined) {
      try {
        shellRef.current?.releasePointerCapture?.(p.pointerId);
      } catch {
        // Ignore release error.
      }
    }
    setIsPanning(false);
    if (p.moved) {
      rafCoalescerRef.current.flush();
      setViewport({ ...viewportRef.current });
      suppressClickUntilRef.current = Date.now() + 140;
    } else if (!ev.target?.closest?.('.dad-syn-node, .dad-metro-stop, .dad-wf-toolbar, .dad-syn-back-btn')) {
      onBlankClick?.();
    }
  }, [shellRef, onBlankClick]);

  const onClickCapture = useCallback((ev) => {
    if (Date.now() < suppressClickUntilRef.current) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, []);

  return {
    viewport,
    isPanning,
    zoomBy,
    resetView,
    bindCanvasHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onClickCapture,
    },
  };
}

function normalizeTriggerEntry(tr) {
  const isBot = typeof tr.isBot === 'boolean' ? tr.isBot : tr.kind === 'bot';
  const patrolEnabled = typeof tr.patrolEnabled === 'boolean' ? tr.patrolEnabled : Boolean(tr.enabled);
  const patrolRunCount = tr.patrolRunCount ?? tr.runCount ?? 0;
  const patrolMaxRuns = tr.patrolMaxRuns ?? tr.maxRuns ?? 0;
  return {
    ...tr,
    isBot,
    kind: isBot ? 'bot' : 'patrol',
    topic: tr.topic ?? tr.title ?? '',
    patrolEnabled,
    enabled: patrolEnabled,
    running: Boolean(tr.running),
    patrolRunCount,
    runCount: patrolRunCount,
    patrolMaxRuns,
    maxRuns: patrolMaxRuns,
    nextRunAt: tr.nextRunAt || null,
    lastVerdict: tr.lastVerdict || '',
    targetChannel: tr.targetChannel || 'main',
    targetDebateId: tr.targetDebateId || '',
  };
}

function mergeCompanionById(primary = [], fallback = []) {
  const out = [];
  const seen = new Set();
  for (const list of [primary, fallback]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

export function isGroupConverged(g, { peerMains = [], canonicalUnits = [] } = {}) {
  if (!g) return false;
  const lIds = Array.isArray(g.linkedSessionIds) ? g.linkedSessionIds : [];
  if (lIds.length >= 2) return true;
  if (peerMains.some(pm => pm?.linkedDebateIds?.includes(g.id))) return true;
  if (canonicalUnits.filter(u => u?.linkedDebateIds?.includes(g.id)).length >= 2) return true;
  return false;
}

function collectRawGroupSessionIds(g) {
  const out = [];
  const push = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && !out.includes(id)) out.push(id);
  };
  if (!g) return out;
  for (const lid of (Array.isArray(g.linkedSessionIds) ? g.linkedSessionIds : [])) {
    push(lid);
  }
  for (const pb of (Array.isArray(g.participantsBrief) ? g.participantsBrief : [])) {
    if (pb?.linkedSessionId) push(pb.linkedSessionId);
  }
  if (out.length > 0 && g.sessionId) push(g.sessionId);
  return out;
}

export function resolveGroupParticipantSessionIds(groupNode, sessionUnits = []) {
  const validIds = sessionUnits.map(u => String(u?.id || u?.sessionId || '').trim()).filter(Boolean);
  const validSet = new Set(validIds);
  if (validIds.length === 0 || !groupNode) return [];

  if (groupNode.kind === 'archive' && Array.isArray(groupNode.archivedItems)) {
    const union = [];
    const seen = new Set();
    for (const item of groupNode.archivedItems) {
      for (const sid of resolveGroupParticipantSessionIds(item, sessionUnits)) {
        if (!seen.has(sid)) {
          seen.add(sid);
          union.push(sid);
        }
      }
    }
    return union.length > 0 ? union : validIds;
  }

  const g = groupNode.group || groupNode;
  const gid = String(g?.id || '').trim();
  const matched = [];
  const pushValid = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && validSet.has(id) && !matched.includes(id)) matched.push(id);
  };

  for (const sid of collectRawGroupSessionIds(g)) {
    pushValid(sid);
  }
  if (gid) {
    for (const u of sessionUnits) {
      const uid = String(u?.id || u?.sessionId || '').trim();
      const linked = u?.linkedDebateIds || u?.unit?.linkedDebateIds || u?.peer?.linkedDebateIds || [];
      if (uid && Array.isArray(linked) && linked.includes(gid)) {
        pushValid(uid);
      }
    }
  }

  // Fallback only for legacy records missing all explicit participant metadata
  return matched.length > 0 ? matched : validIds;
}

export function resolveParticipantSessionBriefs(participantIds = [], sessionUnits = []) {
  if (!Array.isArray(participantIds) || participantIds.length === 0 || !Array.isArray(sessionUnits) || sessionUnits.length === 0) {
    return [];
  }
  const unitById = new Map();
  for (const raw of sessionUnits) {
    const u = raw?.unit || raw;
    const uid = String(u?.id || raw?.id || raw?.sessionId || '').trim();
    if (uid && !unitById.has(uid)) unitById.set(uid, u);
  }
  const out = [];
  const seen = new Set();
  for (const rawId of participantIds) {
    const sid = String(rawId ?? '').trim();
    if (!sid || seen.has(sid)) continue;
    const u = unitById.get(sid);
    if (!u) continue;
    seen.add(sid);
    out.push({
      id: sid,
      title: cleanDisplayTitle(u.title) || sid.slice(0, 8),
      workspaceLabel: String(u.workspaceLabel || '').trim(),
      isCurrent: Boolean(u.isCurrent),
      isLive: u.isLive !== false,
      isTurnActive: Boolean(u.isTurnActive),
    });
  }
  return out;
}

export function LinkedSessionChips({ t, sessions = [] }) {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;
  return (
    <div className="dad-hud-linked-sessions" data-linked-sessions-strip="true">
      <span className="dad-hud-linked-label">{t('orchHudLinkedSessions')}：</span>
      <div className="dad-hud-linked-chips">
        {sessions.map((s) => {
          const dotTone = s.isTurnActive ? 'pass' : (s.isLive ? 'accent' : 'idle');
          return (
            <span
              key={s.id}
              className="dad-hud-session-chip"
              data-current={String(Boolean(s.isCurrent))}
              data-session-id={s.id}
              title={s.workspaceLabel ? `[${s.workspaceLabel}] ${s.title}` : s.title}
            >
              <span className="dad-sdot" data-tone={dotTone} />
              {s.workspaceLabel && (
                <span className="dad-hud-session-ws">[{s.workspaceLabel}]</span>
              )}
              <span className="dad-truncate">{s.title}</span>
              {s.isCurrent && (
                <span className="dad-hud-session-cur">{t('sessionPickerCurrentTag')}</span>
              )}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Produces a deterministic, cross-session-identical ordered list of participating main session units
 * whenever a multi-main-session converged group chat exists.
 */
export function resolveCanonicalSessionUnits({
  sessionId = '',
  mainInfo = null,
  triggerItems = [],
  allTriggerItems = null,
  sidechats = [],
  subagents = [],
  superviseState = null,
  activeVerdict = 'IDLE',
  contractObjective = '',
  contractSourceId = '',
  recentAudits = [],
  peerMains = [],
  canonicalMainSessions = [],
  groupItems = [],
}) {
  const effectiveSessionId = sessionId || mainInfo?.id || '';
  const latestAudit = Array.isArray(recentAudits) && recentAudits.length > 0 ? recentAudits[0] : null;

  const allConvergedGroups = groupItems.filter(g => isGroupConverged(g, {
    peerMains,
    canonicalUnits: canonicalMainSessions,
  }));
  const convergedGroup = allConvergedGroups[0] || null;

  const hasConvergence = Boolean(
    convergedGroup && (peerMains.length > 0 || canonicalMainSessions.length >= 2),
  );
  if (!hasConvergence) {
    return { hasConvergence: false, convergedGroup: null, convergedGroups: [], units: [] };
  }

  const canonicalLookup = new Map();
  for (const c of canonicalMainSessions) {
    if (c?.id) canonicalLookup.set(c.id, c);
  }
  const peerLookup = new Map();
  for (const p of peerMains) {
    if (p?.id) peerLookup.set(p.id, p);
  }

  const orderedIds = [];
  const pushId = (rawId) => {
    const id = String(rawId ?? '').trim();
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };

  if (canonicalMainSessions.length >= 2) {
    for (const c of canonicalMainSessions) pushId(c?.id);
  } else {
    for (const cg of allConvergedGroups) {
      if (cg.sessionId) pushId(cg.sessionId);
      for (const pb of (cg.participantsBrief || [])) {
        if (pb?.linkedSessionId) pushId(pb.linkedSessionId);
      }
      for (const lid of (cg.linkedSessionIds || [])) {
        pushId(lid);
      }
    }
    if (effectiveSessionId) pushId(effectiveSessionId);
    for (const pm of peerMains) pushId(pm?.id);
  }

  const resolveLinkedDebateIdsForSession = (sid, explicitIds = []) => {
    const out = [];
    const push = (rawId) => {
      const id = String(rawId ?? '').trim();
      if (id && !out.includes(id)) out.push(id);
    };
    for (const id of (Array.isArray(explicitIds) ? explicitIds : [])) push(id);
    for (const cg of allConvergedGroups) {
      if (!cg?.id) continue;
      const rawSids = collectRawGroupSessionIds(cg);
      if (rawSids.includes(sid)) push(cg.id);
    }
    if (out.length === 0 && convergedGroup?.id) push(convergedGroup.id);
    return out;
  };

  const resolveReceiptForSession = (sid, explicitReceipt = null) => {
    if (explicitReceipt) return explicitReceipt;
    if (!sid) return null;
    for (const cg of allConvergedGroups) {
      if (cg?.handoffReceipts?.[sid]) {
        return { ...cg.handoffReceipts[sid], debateId: cg.id };
      }
    }
    return null;
  };

  const selfCanonical = effectiveSessionId ? canonicalLookup.get(effectiveSessionId) : null;
  const ownFilteredTriggers = triggerItems
    .filter(it => !it?.sessionId || !effectiveSessionId || it.sessionId === effectiveSessionId)
    .map(normalizeTriggerEntry);
  const selfTriggers = mergeCompanionById(ownFilteredTriggers, selfCanonical?.companions?.triggers || [])
    .map(normalizeTriggerEntry);

  const ownSingleGroups = groupItems.filter(
    g => g && !g.isPatrol
      && !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions })
      && (!g.sessionId || !effectiveSessionId || g.sessionId === effectiveSessionId),
  );
  const selfGroups = mergeCompanionById(
    ownSingleGroups,
    (selfCanonical?.companions?.groups || []).filter(
      g => !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
    ),
  );

  const selfReceipt = resolveReceiptForSession(
    effectiveSessionId,
    selfCanonical?.handoffReceipt || mainInfo?.handoffReceipt || null,
  );

  const selfUnit = effectiveSessionId ? {
    id: effectiveSessionId,
    isCurrent: true,
    title: mainInfo?.title || selfCanonical?.title || '',
    workspaceKey: mainInfo?.workspaceKey || selfCanonical?.workspaceKey || '',
    workspaceLabel: mainInfo?.workspaceLabel || selfCanonical?.workspaceLabel || '',
    isLive: true,
    isTurnActive: Boolean(mainInfo?.isTurnActive ?? selfCanonical?.isTurnActive),
    turnCount: Number(mainInfo?.turnCount ?? selfCanonical?.turnCount) || 0,
    recentTools: (mainInfo?.recentTools?.length ? mainInfo.recentTools : selfCanonical?.recentTools) || [],
    askedUser: Boolean(mainInfo?.askedUser ?? selfCanonical?.askedUser),
    exitedPlan: Boolean(mainInfo?.exitedPlan ?? selfCanonical?.exitedPlan),
    planActive: Boolean(mainInfo?.planActive ?? selfCanonical?.planActive),
    botPending: Boolean(mainInfo?.botPending ?? selfCanonical?.botPending),
    linkedDebateIds: resolveLinkedDebateIdsForSession(effectiveSessionId, selfCanonical?.linkedDebateIds),
    handoffReceipt: selfReceipt,
    triggers: selfTriggers,
    sidechats: mergeCompanionById(sidechats, selfCanonical?.companions?.sidechats || []),
    subagents: mergeCompanionById(subagents, selfCanonical?.companions?.subagents || []),
    groups: selfGroups,
    supervise: {
      active: Boolean(superviseState?.active ?? selfCanonical?.companions?.supervise?.active),
      auditing: Boolean(superviseState?.auditing ?? selfCanonical?.companions?.supervise?.auditing),
      lastVerdict: activeVerdict !== 'IDLE'
        ? activeVerdict
        : (selfCanonical?.companions?.supervise?.lastVerdict || 'IDLE'),
      contractObjective: contractObjective || selfCanonical?.companions?.supervise?.contractObjective || '',
      sourceDebateId: contractSourceId || selfCanonical?.companions?.supervise?.sourceDebateId || '',
      triggeredDimensions: Array.isArray(latestAudit?.triggeredDimensions)
        ? latestAudit.triggeredDimensions
        : (selfCanonical?.companions?.supervise?.triggeredDimensions || []),
    },
  } : null;

  const effectiveTriggerPool = Array.isArray(allTriggerItems) ? allTriggerItems : triggerItems;

  const units = [];
  for (const sid of orderedIds) {
    if (selfUnit && sid === selfUnit.id) {
      units.push(selfUnit);
      continue;
    }
    const src = canonicalLookup.get(sid) || peerLookup.get(sid);
    if (!src) continue;
    const fallbackReceipt = resolveReceiptForSession(sid, src.handoffReceipt || null);
    const rawSup = src.companions?.supervise || {};
    const peerLocalGroups = mergeCompanionById(
      (src.companions?.groups || []).filter(
        g => !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
      ),
      groupItems.filter(
        g => g && !g.isPatrol
          && g.sessionId === sid
          && !isGroupConverged(g, { peerMains, canonicalUnits: canonicalMainSessions }),
      ),
    );
    const peerTriggers = mergeCompanionById(
      (src.companions?.triggers || []).map(normalizeTriggerEntry),
      effectiveTriggerPool
        .filter(tr => tr && tr.sessionId === sid)
        .map(normalizeTriggerEntry),
    );
    units.push({
      id: sid,
      isCurrent: Boolean(effectiveSessionId && sid === effectiveSessionId),
      title: src.title || '',
      workspaceKey: src.workspaceKey || '',
      workspaceLabel: src.workspaceLabel || '',
      isLive: src.isLive !== false,
      isTurnActive: Boolean(src.isTurnActive),
      turnCount: Number(src.turnCount) || 0,
      recentTools: src.recentTools || [],
      askedUser: Boolean(src.askedUser),
      exitedPlan: Boolean(src.exitedPlan),
      planActive: Boolean(src.planActive),
      botPending: Boolean(src.botPending),
      linkedDebateIds: resolveLinkedDebateIdsForSession(sid, src.linkedDebateIds),
      handoffReceipt: fallbackReceipt,
      triggers: peerTriggers,
      sidechats: src.companions?.sidechats || [],
      subagents: src.companions?.subagents || [],
      groups: peerLocalGroups,
      supervise: {
        active: Boolean(rawSup.active),
        auditing: Boolean(rawSup.auditing),
        lastVerdict: rawSup.lastVerdict || 'IDLE',
        contractObjective: rawSup.contractObjective || '',
        sourceDebateId: rawSup.sourceDebateId || '',
        triggeredDimensions: Array.isArray(rawSup.triggeredDimensions) ? rawSup.triggeredDimensions : [],
      },
    });
  }

  return {
    hasConvergence: units.length >= 2,
    convergedGroup: units.length >= 2 ? convergedGroup : null,
    convergedGroups: units.length >= 2 ? allConvergedGroups : [],
    units: units.length >= 2 ? units : [],
  };
}

function partitionUnitHistory(items, {
  activeOnly = false,
  maxDone = 2,
  unitLabel = '',
  archiveKey = 'unit',
  role = 'driver',
  t,
}) {
  const active = [];
  const done = [];
  for (const item of items) {
    if (item.isCompleted) done.push(item);
    else active.push(item);
  }
  if (activeOnly) {
    return { visible: active, archiveNode: null };
  }
  if (done.length <= maxDone) {
    return { visible: [...active, ...done], archiveNode: null };
  }
  const keptDone = done.slice(0, maxDone);
  const archivedItems = done.slice(maxDone);
  const archiveTitle = t('orchArchiveTitle')
    .replace('{unit}', unitLabel ? ` ${unitLabel}` : '')
    .replace('{count}', String(archivedItems.length));
  const archiveNode = {
    id: `archive:${archiveKey}`,
    kind: 'archive',
    archiveKey,
    role,
    visualState: 'muted',
    badgeLabel: unitLabel || t('orchDoneTag'),
    tone: 'idle',
    dotTone: 'idle',
    isCompleted: true,
    isLive: false,
    shortTitle: archiveTitle,
    title: archiveTitle,
    sub: t('orchDoneTag'),
    detail: t('orchArchiveSub'),
    archivedItems,
    actionable: archivedItems.some(it => isNodeActionable(it)),
  };
  return {
    visible: [...active, ...keptDone, archiveNode],
    archiveNode,
  };
}

function buildTriggerNode(item, {
  t,
  idPrefix = 'trigger',
  kindPrefix = '',
  wsTag = '',
  activeAutoId = '',
  linkedDebateId = '',
  isPeer = false,
}) {
  const norm = normalizeTriggerEntry(item);
  const isLive = Boolean(norm.running || norm.patrolEnabled);
  const isDone = !isLive && (
    norm.lastVerdict === 'DONE'
    || (norm.patrolMaxRuns > 0 && (norm.patrolRunCount ?? 0) >= norm.patrolMaxRuns)
  );
  const hasCountdown = !norm.running && !isDone && !norm.isBot && norm.patrolEnabled;
  const runRatio = `${norm.patrolRunCount ?? 0}/${norm.patrolMaxRuns || (norm.isBot ? 10 : 15)}`;
  const subText = norm.running
    ? t(norm.isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
    : isDone
      ? `${t('orchDoneTag')} · ${norm.patrolRunCount ?? 0}/${norm.patrolMaxRuns || 10}`
      : norm.isBot
        ? `${t('orchUnitBot')} · ${runRatio}`
        : norm.patrolEnabled
          ? runRatio
          : t('phasePatrolIdle');
  const cleanTopic = cleanDisplayTitle(norm.topic) || t(norm.isBot ? 'botAgentName' : 'patrolAgentName');
  const unitBadge = t(norm.isBot ? 'orchUnitBot' : 'orchUnitPatrol');
  const kind = isPeer ? (norm.isBot ? 'peer-bot' : 'peer-patrol') : (norm.isBot ? 'bot' : 'patrol');

  return {
    id: `${idPrefix}:${norm.id}`,
    kind: kindPrefix || kind,
    role: 'driver',
    visualState: isLive ? 'live' : 'muted',
    badgeLabel: unitBadge,
    tone: isLive ? 'live' : 'idle',
    dotTone: isLive ? 'pass' : 'idle',
    isLive,
    isCompleted: isDone,
    current: !isPeer && norm.id === activeAutoId,
    unitPrefix: unitBadge,
    shortTitle: cleanTopic,
    title: `${wsTag}${cleanTopic}`,
    sub: subText,
    ratioText: runRatio,
    countdownAt: hasCountdown ? (norm.nextRunAt || null) : null,
    countdownSuffix: hasCountdown ? ` · ${runRatio}` : '',
    detail: `${wsTag}${norm.isBot ? t('modeBot') : t('modePatrol')} · ${subText}`,
    item: norm,
    linkedDebateId,
    actionable: isPeer ? Boolean(linkedDebateId) : true,
  };
}

function buildSidechatNode(sc, { t, idPrefix = 'side', wsTag = '', canOpenSidechat = false }) {
  const isSideErr = !sc.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sc.lastEndReason);
  const isDone = !sc.isTurnActive && !isSideErr;
  const scStatus = sc.isTurnActive
    ? t('orchSubRunning')
    : isSideErr
      ? t('orchSubError').replace('{reason}', sc.lastEndReason)
      : t('orchSubDone');
  const displayTitle = cleanDisplayTitle(sc.title) || t('orchSidechatUntitled');
  return {
    id: `${idPrefix}:${sc.id}`,
    kind: 'sidechat',
    role: 'sidechat',
    visualState: sc.isTurnActive ? 'live' : isSideErr ? 'critical' : 'muted',
    badgeLabel: t('orchUnitSidechat'),
    tone: sc.isTurnActive ? 'live' : isSideErr ? 'critical' : 'idle',
    dotTone: sc.isTurnActive ? 'pass' : isSideErr ? 'critical' : 'idle',
    isLive: Boolean(sc.isTurnActive),
    isCompleted: isDone,
    unitPrefix: t('orchUnitSidechat'),
    shortTitle: displayTitle,
    title: `${wsTag}${t('orchUnitSidechat')} · ${displayTitle}`,
    sub: `${scStatus}${sc.turnCount > 0 ? ` · #${sc.turnCount}` : ''}`,
    detail: `${wsTag}${t('orchUnitSidechat')} · ${displayTitle} · ${scStatus}`,
    sidechat: sc,
    isSideErr,
    actionable: Boolean(canOpenSidechat),
  };
}

function buildSubagentNode(sub, { t, idPrefix = 'sub', wsTag = '', canOpenSubagent = false }) {
  const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
  const isDone = !sub.isTurnActive && !isSubErr;
  const subStatus = sub.isTurnActive
    ? t('orchSubRunning')
    : isSubErr
      ? t('orchSubError').replace('{reason}', sub.lastEndReason)
      : t('orchSubDone');
  const presetLabel = cleanDisplayTitle(sub.agentPreset) || 'subagent';
  const cleanSubTitle = cleanDisplayTitle(sub.title) || sub.id.slice(0, 8);
  const combinedTitle = cleanSubTitle.toLowerCase() === presetLabel.toLowerCase()
    ? presetLabel
    : `${presetLabel} · ${cleanSubTitle}`;
  return {
    id: `${idPrefix}:${sub.id}`,
    kind: 'subagent',
    role: 'subagent',
    visualState: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'muted',
    badgeLabel: t('orchUnitSub'),
    tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
    dotTone: sub.isTurnActive ? 'pass' : isSubErr ? 'critical' : 'idle',
    isLive: Boolean(sub.isTurnActive),
    isCompleted: isDone,
    unitPrefix: presetLabel,
    shortTitle: cleanSubTitle,
    title: `${wsTag}${combinedTitle}`,
    sub: `${subStatus}${sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}`,
    detail: `${wsTag}${t('orchUnitSub')} ${combinedTitle} · ${subStatus}`,
    subagent: sub,
    isSubErr,
    actionable: Boolean(canOpenSubagent),
  };
}

function buildSuperviseUnitNode(sup, { t, nodeId = 'supervise:hub', isPeer = false, wsTag = '', linkedDebateId = '' }) {
  const verdict = sup?.lastVerdict || 'IDLE';
  const isActive = Boolean(sup?.active);
  const supTone = verdict === 'CRITICAL'
    ? 'critical'
    : verdict === 'WARN'
      ? 'warn'
      : isActive
        ? 'live'
        : 'idle';
  const supDot = verdict === 'CRITICAL'
    ? 'critical'
    : verdict === 'WARN'
      ? 'warn'
      : isActive
        ? 'pass'
        : 'idle';
  const supVisualState = !isActive
    ? 'off'
    : verdict === 'CRITICAL'
      ? 'critical'
      : verdict === 'WARN'
        ? 'warn'
        : 'pass';
  const cleanObj = cleanDisplayTitle(sup?.contractObjective);
  const displayVerdict = isActive ? (verdict === 'IDLE' ? 'PASS' : verdict) : 'OFF';

  return {
    id: nodeId,
    kind: isPeer ? 'peer-supervise' : 'supervise',
    role: 'supervise',
    visualState: supVisualState,
    badgeLabel: t('orchUnitSupervise'),
    tone: supTone,
    dotTone: supDot,
    isLive: isActive,
    isCompleted: false,
    shortTitle: t('orchSuperviseTitle'),
    title: `${wsTag}${t('orchSuperviseTitle')}`,
    sub: isActive
      ? `${displayVerdict} · ${cleanObj || t('guardEval')}`
      : t('supStatusOff'),
    detail: `${wsTag}${cleanObj || t('defaultRuleSummary')}`,
    triggeredDims: new Set(Array.isArray(sup?.triggeredDimensions) ? sup.triggeredDimensions : []),
    linkedDebateId,
    actionable: isPeer ? Boolean(linkedDebateId) : true,
  };
}

function buildGroupUnitNode(g, {
  t,
  idPrefix = 'group',
  wsTag = '',
  activeCollabId = '',
  contractSourceId = '',
  canonicalUnits = [],
  peerMains = [],
  isPeer = false,
}) {
  const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
  const gPaused = g.phase === 'paused';
  const isDone = !gLive && !gPaused && ['completed', 'aborted'].includes(g.phase);
  const phaseShort = getDebatePhaseLabel(g.phase, t);
  const cleanTopic = cleanDisplayTitle(g.topic) || t('orchUnitGroup');
  const isContractSrc = Boolean(contractSourceId && contractSourceId === g.id);
  const linkedIds = Array.isArray(g.linkedSessionIds) ? g.linkedSessionIds : [];
  const unitHitCount = canonicalUnits.filter(u => u.linkedDebateIds?.includes(g.id)).length;
  const peerHit = peerMains.some(pm => pm?.linkedDebateIds?.includes(g.id));
  const convergedMainCount = Math.max(linkedIds.length, unitHitCount, peerHit ? 2 : 0);
  const isConvergedHub = convergedMainCount >= 2;
  const convergeTag = isConvergedHub
    ? ` · ${t('orchConvergedHubBadge').replace('{count}', String(convergedMainCount))}`
    : '';
  const badgeLabel = isConvergedHub
    ? t('orchConvergedHubBadge').replace('{count}', String(convergedMainCount))
    : t('orchUnitGroup');

  return {
    id: `${idPrefix}:${g.id}`,
    kind: 'group',
    role: 'collab',
    visualState: gPaused ? 'warn' : (gLive || isContractSrc ? 'live' : 'muted'),
    badgeLabel,
    tone: gLive ? 'live' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
    dotTone: gLive ? 'pass' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
    isLive: gLive,
    isCompleted: isDone,
    current: !isPeer && g.id === activeCollabId,
    isContractSrc,
    isConvergedHub,
    convergedMainCount,
    unitPrefix: t('orchUnitGroup'),
    shortTitle: cleanTopic,
    title: isConvergedHub ? cleanTopic : `${wsTag}${t('orchUnitGroup')} · ${cleanTopic}`,
    sub: `${g.turnCount ?? 0}/${g.maxTurns ?? 6} · ${phaseShort}${convergeTag}`,
    detail: `${wsTag}${t('orchUnitGroup')} · ${cleanTopic} (${g.membersCount || 2}) · ${phaseShort}${convergeTag}`,
    group: g,
    gLive,
    gPaused,
    actionable: true,
  };
}

export function buildOrchestrationModel({
  t,
  sessionId = '',
  activeOnly = false,
  maxDonePerKind = 2,
  activeCollabId,
  activeAutoId,
  triggerItems = [],
  allTriggerItems = null,
  groupItems = [],
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  sidechats = [],
  subagents = [],
  peerMains = [],
  canonicalMainSessions = [],
  canOpenSidechat = false,
  canOpenSubagent = false,
  canLocateCheckpoint = false,
  latestMainCheckpoint = null,
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
  recentAudits = [],
}) {
  const effectiveSessionId = sessionId || mainInfo?.id || '';
  const ownTriggersInput = triggerItems.filter(
    it => !it?.sessionId || !effectiveSessionId || it.sessionId === effectiveSessionId,
  );
  const rawTriggers = ownTriggersInput.map(item => buildTriggerNode(item, {
    t,
    idPrefix: 'trigger',
    activeAutoId,
  }));
  const rawSidechats = sidechats.slice(0, 8).map(sc => buildSidechatNode(sc, {
    t,
    idPrefix: 'side',
    canOpenSidechat,
  }));
  const rawSubagents = subagents.slice(0, 8).map(sub => buildSubagentNode(sub, {
    t,
    idPrefix: 'sub',
    canOpenSubagent,
  }));

  const canonical = resolveCanonicalSessionUnits({
    sessionId: effectiveSessionId,
    mainInfo,
    triggerItems: ownTriggersInput,
    allTriggerItems: Array.isArray(allTriggerItems) ? allTriggerItems : triggerItems,
    sidechats,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    recentAudits,
    peerMains,
    canonicalMainSessions,
    groupItems,
  });

  const rawGroups = groupItems.slice(0, 24).map(g => buildGroupUnitNode(g, {
    t,
    idPrefix: 'group',
    activeCollabId,
    contractSourceId,
    canonicalUnits: canonical.units,
    peerMains,
    isPeer: false,
  }));

  const rawLocalSingleGroups = rawGroups.filter(g => !g.isConvergedHub);
  const rawConvergedGroups = rawGroups
    .filter(g => g.isConvergedHub)
    .map((g) => {
      const participantSessionIds = resolveGroupParticipantSessionIds(g, canonical.units);
      return {
        ...g,
        participantSessionIds,
        participantSessions: resolveParticipantSessionBriefs(participantSessionIds, canonical.units),
      };
    });

  const toolBadges = summarizeToolTrail(mainInfo?.recentTools, 3);
  const fullToolBadges = summarizeToolTrail(mainInfo?.recentTools, 6);
  const toolsSummary = toolBadges.length > 0 ? ` · ${toolBadges.join(', ')}` : '';
  const cleanMainTitle = cleanDisplayTitle(mainInfo?.title);

  const mainNode = {
    id: 'main:hub',
    sessionId: effectiveSessionId,
    isCurrentSession: true,
    kind: 'main',
    role: 'main',
    visualState: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'main-idle',
    badgeLabel: t('orchUnitMain'),
    tone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'idle',
    dotTone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'pass' : 'idle',
    isLive: mainVerdict === 'PASS',
    isCompleted: false,
    shortTitle: cleanMainTitle || t('orchMainLabel'),
    title: cleanMainTitle ? `${t('orchMainLabel')} · ${cleanMainTitle}` : t('orchMainLabel'),
    sub: `${mainStatusLabel}${toolsSummary}`,
    detail: `${mainStatusLabel}${fullToolBadges.length > 0 ? ` · ${fullToolBadges.join(', ')}` : ''}`,
    toolBadges,
    turnCount: Math.max(1, Number(mainInfo?.turnCount) || 1),
    mainInfo,
    latestCheckpoint: latestMainCheckpoint,
    actionable: Boolean(canLocateCheckpoint && latestMainCheckpoint),
  };

  const latestAudit = Array.isArray(recentAudits) && recentAudits.length > 0 ? recentAudits[0] : null;
  const superviseNode = buildSuperviseUnitNode({
    active: Boolean(superviseState?.active),
    lastVerdict: activeVerdict,
    contractObjective,
    triggeredDimensions: latestAudit?.triggeredDimensions || [],
  }, {
    t,
    nodeId: 'supervise:hub',
    isPeer: false,
  });

  const triggerPart = partitionUnitHistory(rawTriggers, {
    activeOnly,
    maxDone: maxDonePerKind,
    unitLabel: t('orchUnitBot'),
    archiveKey: 'trigger',
    role: 'driver',
    t,
  });
  const sidePart = partitionUnitHistory(rawSidechats, {
    activeOnly,
    maxDone: maxDonePerKind,
    unitLabel: t('orchUnitSidechat'),
    archiveKey: 'sidechat',
    role: 'sidechat',
    t,
  });
  const subPart = partitionUnitHistory(rawSubagents, {
    activeOnly,
    maxDone: maxDonePerKind,
    unitLabel: t('orchUnitSub'),
    archiveKey: 'subagent',
    role: 'subagent',
    t,
  });
  const localGroupPart = partitionUnitHistory(rawLocalSingleGroups, {
    activeOnly,
    maxDone: maxDonePerKind,
    unitLabel: t('orchUnitGroup'),
    archiveKey: 'group',
    role: 'collab',
    t,
  });
  const metroConvergedPart = partitionUnitHistory(rawConvergedGroups, {
    activeOnly,
    maxDone: 4,
    unitLabel: t('orchUnitConverged') || t('orchUnitGroup'),
    archiveKey: 'converged',
    role: 'collab',
    t,
  });
  const metroConvergedGroups = metroConvergedPart.visible.map((item) => {
    if (item.kind !== 'archive') return item;
    const participantSessionIds = resolveGroupParticipantSessionIds(item, canonical.units);
    return {
      ...item,
      isConvergedArchive: true,
      participantSessionIds,
      participantSessions: resolveParticipantSessionBriefs(participantSessionIds, canonical.units),
    };
  });
  const starfieldConvergedGroups = activeOnly
    ? rawConvergedGroups.filter(g => !g.isCompleted)
    : rawConvergedGroups;

  const placeholderTrigger = {
    id: 'trigger:empty',
    kind: 'placeholder',
    role: 'driver',
    visualState: 'off',
    badgeLabel: t('orchUnitBot'),
    tone: 'idle',
    dotTone: 'idle',
    placeholder: true,
    isLive: false,
    isCompleted: false,
    shortTitle: t('orchEmptyTriggerNode'),
    title: t('orchEmptyTriggerNode'),
    sub: t('orchEmptyTriggerSub'),
    detail: t('orchEmptyTriggerSub'),
    actionable: true,
  };

  const triggers = rawTriggers.length === 0
    ? [placeholderTrigger]
    : triggerPart.visible;

  const primaryConvergedGroup = starfieldConvergedGroups[0]
    || rawConvergedGroups[0]
    || null;
  const localSingleGroups = localGroupPart.visible;
  const convergedGroups = metroConvergedGroups;
  const visibleGroupsCombined = [...localSingleGroups, ...starfieldConvergedGroups];

  // Build symmetric canonical subsystems so every participating session window renders identical topology
  const orderedSubsystems = canonical.hasConvergence && primaryConvergedGroup
    ? canonical.units.map((unit) => {
      const cleanUnitTitle = cleanDisplayTitle(unit.title) || unit.id.slice(0, 8);
      const wsTag = unit.workspaceLabel ? `[${unit.workspaceLabel}] ` : '';
      const receiptStatus = unit.handoffReceipt?.status || '';
      const isQueued = receiptStatus === 'queued';
      const isDelivered = receiptStatus === 'delivered';
      const isGateWarn = Boolean(unit.askedUser || unit.planActive || unit.exitedPlan);
      const stateLabel = unit.isTurnActive
        ? t('orchSubRunning')
        : isGateWarn
          ? t('orchMainYieldAsk')
          : (unit.isLive !== false ? t('sessionPickerLiveTag') : t('sessionPickerColdTag'));
      const receiptSuffix = isDelivered
        ? ` · ✓ ${t('receiptDeliveredTag')}`
        : isQueued
          ? ` · ⏳ ${t('receiptQueuedTag')}`
          : '';
      const unitToolBadges = summarizeToolTrail(unit.recentTools, 2);
      const unitToolsSuffix = unitToolBadges.length > 0 ? ` · ${unitToolBadges.join(', ')}` : '';
      const linkedDebateId = unit.linkedDebateIds?.[0] || primaryConvergedGroup.group?.id || '';

      const uRawTriggers = (unit.triggers || []).map(tr => buildTriggerNode(tr, {
        t,
        idPrefix: unit.isCurrent ? 'trigger' : `peer-trig:${unit.id}`,
        wsTag: unit.isCurrent ? '' : wsTag,
        activeAutoId,
        linkedDebateId,
        isPeer: !unit.isCurrent,
      }));
      const uRawSides = (unit.sidechats || []).slice(0, 8).map(sc => buildSidechatNode(sc, {
        t,
        idPrefix: unit.isCurrent ? 'side' : `peer-side:${unit.id}`,
        wsTag: unit.isCurrent ? '' : wsTag,
        canOpenSidechat,
      }));
      const uRawSubs = (unit.subagents || []).slice(0, 8).map(sub => buildSubagentNode(sub, {
        t,
        idPrefix: unit.isCurrent ? 'sub' : `peer-sub:${unit.id}`,
        wsTag: unit.isCurrent ? '' : wsTag,
        canOpenSubagent,
      }));
      const uRawLocalGroups = (unit.groups || []).slice(0, 8).map(g => buildGroupUnitNode(g, {
        t,
        idPrefix: unit.isCurrent ? 'group' : `peer-grp:${unit.id}`,
        wsTag: unit.isCurrent ? '' : wsTag,
        activeCollabId,
        contractSourceId: unit.supervise?.sourceDebateId || (unit.isCurrent ? contractSourceId : ''),
        canonicalUnits: canonical.units,
        peerMains,
        isPeer: !unit.isCurrent,
      }));

      const uTrigPart = partitionUnitHistory(uRawTriggers, {
        activeOnly,
        maxDone: maxDonePerKind,
        unitLabel: t('orchUnitBot'),
        archiveKey: `trig_${unit.id}`,
        role: 'driver',
        t,
      });
      const uSidePart = partitionUnitHistory(uRawSides, {
        activeOnly,
        maxDone: maxDonePerKind,
        unitLabel: t('orchUnitSidechat'),
        archiveKey: `side_${unit.id}`,
        role: 'sidechat',
        t,
      });
      const uSubPart = partitionUnitHistory(uRawSubs, {
        activeOnly,
        maxDone: maxDonePerKind,
        unitLabel: t('orchUnitSub'),
        archiveKey: `sub_${unit.id}`,
        role: 'subagent',
        t,
      });
      const uGrpPart = partitionUnitHistory(uRawLocalGroups, {
        activeOnly,
        maxDone: maxDonePerKind,
        unitLabel: t('orchUnitGroup'),
        archiveKey: `grp_${unit.id}`,
        role: 'collab',
        t,
      });

      const uSupNode = unit.isCurrent
        ? superviseNode
        : buildSuperviseUnitNode(unit.supervise, {
          t,
          nodeId: `peer-sup:${unit.id}`,
          isPeer: true,
          wsTag,
          linkedDebateId,
        });

      const overviewCompanionMoons = [
        ...uTrigPart.visible,
        ...uSidePart.visible,
        ...uSubPart.visible,
        ...(uSupNode.isLive ? [uSupNode] : []),
      ];
      const overviewGroupMoons = uGrpPart.visible;
      const overviewMoons = [...overviewCompanionMoons, ...overviewGroupMoons];

      const totalCompanionCount = uRawTriggers.length
        + uRawSides.length
        + uRawSubs.length
        + (uSupNode.isLive ? 1 : 0);
      const visibleCompanionCount = activeOnly ? overviewCompanionMoons.length : totalCompanionCount;
      const visibleLocalGroupCount = activeOnly ? overviewGroupMoons.length : uRawLocalGroups.length;
      const companionTag = t('orchCompanionsCount').replace('{count}', String(visibleCompanionCount));
      const groupCountTag = visibleLocalGroupCount > 0
        ? ` · ${t('orchGroupsCount').replace('{count}', String(visibleLocalGroupCount))}`
        : '';

      const unitVisualState = unit.isTurnActive
        ? 'live'
        : (isQueued || isGateWarn)
          ? 'warn'
          : (unit.isLive !== false ? 'main-idle' : 'muted');
      const unitTone = unit.isTurnActive ? 'live' : (isQueued || isGateWarn) ? 'warn' : 'idle';
      const unitDotTone = unit.isTurnActive
        ? 'pass'
        : (isQueued || isGateWarn)
          ? 'warn'
          : (unit.isLive !== false ? 'accent' : 'idle');

      const unitMainNode = {
        id: unit.isCurrent ? 'main:hub' : `peer:${unit.id}`,
        sessionId: unit.id,
        isCurrentSession: Boolean(unit.isCurrent),
        kind: unit.isCurrent ? 'main' : 'peer-main',
        role: 'main',
        visualState: unitVisualState,
        badgeLabel: unit.workspaceLabel || (unit.isCurrent ? t('orchUnitMain') : t('orchPeerMainLabel')),
        tone: unitTone,
        dotTone: unitDotTone,
        isLive: Boolean(unit.isTurnActive || unit.isLive !== false),
        isCompleted: false,
        shortTitle: `${wsTag}${cleanUnitTitle}`,
        title: `${unit.isCurrent ? t('orchMainLabel') : t('orchPeerMainLabel')} · ${wsTag}${cleanUnitTitle}`,
        sub: `${stateLabel}${unit.turnCount > 0 ? ` · #${unit.turnCount}` : ''}${unitToolsSuffix}${receiptSuffix}`,
        planetSub: `${stateLabel} · ${companionTag}${groupCountTag}${receiptSuffix}`,
        detail: `${wsTag}${cleanUnitTitle} · ${stateLabel} · ${companionTag}${groupCountTag}${unitToolsSuffix}${receiptSuffix}`,
        turnCount: Math.max(1, Number(unit.turnCount) || 1),
        toolBadges: unitToolBadges,
        peer: unit,
        mainInfo: unit.isCurrent ? mainInfo : null,
        latestCheckpoint: unit.isCurrent ? latestMainCheckpoint : null,
        linkedDebateId,
        companionNodes: overviewCompanionMoons,
        companionCount: visibleCompanionCount,
        localGroupCount: visibleLocalGroupCount,
        actionable: unit.isCurrent
          ? Boolean(canLocateCheckpoint && latestMainCheckpoint)
          : Boolean(linkedDebateId),
      };

      return {
        id: unit.id,
        isCurrent: Boolean(unit.isCurrent),
        unit,
        mainNode: unitMainNode,
        triggers: uTrigPart.visible,
        rawTriggers: uRawTriggers,
        sidechats: uSidePart.visible,
        rawSidechats: uRawSides,
        subagents: uSubPart.visible,
        rawSubagents: uRawSubs,
        superviseNode: uSupNode,
        localGroups: uGrpPart.visible,
        rawLocalGroups: uRawLocalGroups,
        overviewCompanionMoons,
        overviewGroupMoons,
        overviewMoons,
        companionCount: visibleCompanionCount,
        localGroupCount: visibleLocalGroupCount,
      };
    })
    : [];

  const peerMainNodes = orderedSubsystems
    .filter(s => !s.isCurrent)
    .map(s => s.mainNode);

  const hasMultiSessionConvergence = Boolean(primaryConvergedGroup && orderedSubsystems.length >= 2);

  const hasAnyCompleted = rawTriggers.some(x => x.isCompleted)
    || rawSidechats.some(x => x.isCompleted)
    || rawSubagents.some(x => x.isCompleted)
    || rawGroups.some(x => x.isCompleted)
    || orderedSubsystems.some(s => (
      s.rawTriggers.some(x => x.isCompleted)
      || s.rawSidechats.some(x => x.isCompleted)
      || s.rawSubagents.some(x => x.isCompleted)
      || s.rawLocalGroups.some(x => x.isCompleted)
    ));

  const byId = new Map();
  byId.set(mainNode.id, mainNode);
  byId.set(superviseNode.id, superviseNode);
  for (const sys of orderedSubsystems) {
    byId.set(sys.mainNode.id, sys.mainNode);
    byId.set(sys.superviseNode.id, sys.superviseNode);
    for (const item of [
      ...sys.triggers,
      ...sys.sidechats,
      ...sys.subagents,
      ...sys.localGroups,
      ...sys.rawTriggers,
      ...sys.rawSidechats,
      ...sys.rawSubagents,
      ...sys.rawLocalGroups,
    ]) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  for (const list of [
    triggers,
    sidePart.visible,
    subPart.visible,
    localSingleGroups,
    metroConvergedGroups,
    starfieldConvergedGroups,
    rawTriggers,
    rawSidechats,
    rawSubagents,
    rawGroups,
  ]) {
    for (const item of list) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }

  return {
    mainNode,
    superviseNode,
    peerMains: peerMainNodes,
    orderedSubsystems,
    primaryConvergedGroup,
    convergedGroups,
    metroConvergedGroups,
    starfieldConvergedGroups,
    rawConvergedGroups,
    localSingleGroups,
    hasMultiSessionConvergence,
    triggers,
    rawTriggers,
    sidechats: sidePart.visible,
    rawSidechats,
    subagents: subPart.visible,
    rawSubagents,
    groups: visibleGroupsCombined,
    rawGroups,
    hasAnyCompleted,
    byId,
  };
}

export function OrchNodeActions({
  t,
  busy,
  node,
  superviseState,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onEnterDomain,
  onOpenNode,
  onClose,
}) {
  if (!node) return null;
  const actionable = isNodeActionable(node);
  const peerReceipt = node.kind === 'peer-main' ? node.peer?.handoffReceipt : null;

  return (
    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
      {typeof onEnterDomain === 'function' && (node.kind === 'main' || node.kind === 'peer-main') && node.sessionId && (
        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          onClick={() => onEnterDomain(node.sessionId)}
        >
          {t('orchEnterStarDomainBtn')}
        </button>
      )}

      {(node.kind === 'bot' || node.kind === 'patrol') && node.item && (
        <>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy}
            onClick={() => void onPatchPatrol?.({ enabled: !node.item.patrolEnabled }, node.item.id)}
          >
            {node.item.patrolEnabled ? t('botPauseBtn') : t('botEnableBtn')}
          </button>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy || node.item.running}
            onClick={() => void onContinueDebate?.(1, true, node.item.id)}
          >
            {t(node.item.isBot ? 'botNowBtn' : 'patrolNowBtn')}
          </button>
        </>
      )}

      {node.kind === 'supervise' && (
        <>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy}
            onClick={() => void onToggleSupervise?.()}
          >
            {superviseState?.active ? t('superviseToggleOn') : t('superviseToggleOff')}
          </button>
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            disabled={busy || superviseState?.auditing}
            onClick={() => void onAuditNow?.()}
          >
            {t('auditNowBtn')}
          </button>
        </>
      )}

      {node.kind === 'peer-main' && peerReceipt?.status === 'queued' && (
        <>
          {peerReceipt.summary && typeof onCopyActionText === 'function' && (
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              onClick={() => onCopyActionText(peerReceipt.summary)}
            >
              {t('copyActionBtn')}
            </button>
          )}
          {typeof onCancelPendingHandoff === 'function' && (
            <button
              type="button"
              className="dad-btn-ghost dad-btn-xs"
              disabled={busy}
              onClick={() => void onCancelPendingHandoff({
                pendingId: peerReceipt.pendingId || '',
                targetSessionId: node.peer.id,
                debateId: peerReceipt.debateId || node.linkedDebateId || '',
              })}
            >
              {t('cancelPendingBtn')}
            </button>
          )}
        </>
      )}

      {actionable && (
        <button
          type="button"
          className="dad-btn-link"
          onClick={() => onOpenNode?.(node)}
        >
          {node.kind === 'main'
            ? t('locateInMainBtn')
            : node.kind === 'peer-main'
              ? t('orchViewLinkedGroupBtn')
              : t('orchOpenDetail')}
        </button>
      )}

      {typeof onClose === 'function' && (
        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          title={t('orchHudUnlockTitle')}
          aria-label="close"
          onClick={onClose}
        >
          ×
        </button>
      )}
    </div>
  );
}

function useContainerMetrics(containerRef, defaultW = 620, defaultH = 256) {
  const [size, setSize] = useState({ w: defaultW, h: defaultH });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const sync = () => {
      const w = Math.round(el.clientWidth || defaultW);
      const h = Math.round(el.clientHeight || defaultH);
      if (w > 100) {
        setSize(prev => (Math.abs(prev.w - w) <= 1 && Math.abs(prev.h - h) <= 1 ? prev : { w, h }));
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, defaultW, defaultH]);

  return size;
}

function useOrchSelection(model) {
  const [hoveredId, setHoveredId] = useState('');
  const [lockedId, setLockedId] = useState('');
  const [archiveIdx, setArchiveIdx] = useState(0);
  const lockedIdRef = useRef(lockedId);
  lockedIdRef.current = lockedId;
  const archiveIdxRef = useRef(archiveIdx);
  archiveIdxRef.current = archiveIdx;

  useEffect(() => {
    if (lockedId && !model.byId.has(lockedId)) {
      setLockedId('');
      setArchiveIdx(0);
    }
  }, [lockedId, model.byId]);

  const activeId = lockedId || hoveredId || 'main:hub';
  const rawActiveNode = model.byId.get(activeId) || model.mainNode;
  const isLocked = Boolean(lockedId && model.byId.has(lockedId));

  const bindItemEvents = useCallback((node, onDoubleOpen) => ({
    onMouseEnter: () => {
      if (!lockedIdRef.current) setHoveredId(node.id);
    },
    onMouseLeave: () => {
      if (!lockedIdRef.current) setHoveredId(prev => (prev === node.id ? '' : prev));
    },
    onClick: (ev) => {
      ev.stopPropagation();
      if (node.kind === 'placeholder') {
        onDoubleOpen?.(node);
        return;
      }
      setArchiveIdx(0);
      setLockedId(prev => (prev === node.id ? '' : node.id));
    },
    onDoubleClick: (ev) => {
      ev.stopPropagation();
      if (node.kind === 'archive' && Array.isArray(node.archivedItems) && node.archivedItems.length > 0) {
        const picked = (lockedIdRef.current === node.id && node.archivedItems[archiveIdxRef.current])
          ? node.archivedItems[archiveIdxRef.current]
          : node.archivedItems[0];
        onDoubleOpen?.(picked);
      } else {
        onDoubleOpen?.(node);
      }
    },
    onKeyDown: (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        setArchiveIdx(0);
        setLockedId(prev => (prev === node.id ? '' : node.id));
      }
    },
  }), []);

  return {
    activeId,
    rawActiveNode,
    isLocked,
    hoveredId,
    lockedId,
    setLockedId,
    archiveIdx,
    setArchiveIdx,
    bindItemEvents,
  };
}

function OrchHudBar({
  t,
  busy,
  selection,
  superviseState,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onEnterDomain,
  onOpenNode,
}) {
  const { rawActiveNode, isLocked, setLockedId, archiveIdx, setArchiveIdx } = selection;
  const isArchive = rawActiveNode?.kind === 'archive' && Array.isArray(rawActiveNode.archivedItems);
  const effectiveNode = isArchive
    ? (rawActiveNode.archivedItems[archiveIdx] || rawActiveNode.archivedItems[0] || rawActiveNode)
    : rawActiveNode;

  return (
    <div
      className="dad-hud-bar"
      data-role={effectiveNode.role || 'main'}
      data-state={effectiveNode.visualState || 'main-idle'}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      <div className="dad-space-between">
        <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
          <span className="dad-sdot" data-tone={effectiveNode.dotTone || 'idle'} />
          {effectiveNode.badgeLabel && (
            <span
              className="dad-role-badge"
              data-role={effectiveNode.role || 'main'}
              data-state={effectiveNode.visualState || 'main-idle'}
            >
              {effectiveNode.badgeLabel}
            </span>
          )}
          <span className="dad-label dad-truncate" title={effectiveNode.title}>
            {effectiveNode.shortTitle || effectiveNode.title}
          </span>
          {effectiveNode.isCurrentSession && (
            <span className="dad-hud-lock-tag">{t('sessionPickerCurrentTag')}</span>
          )}
          {isLocked && <span className="dad-hud-lock-tag">{t('orchHudLocked')}</span>}
        </div>

        <OrchNodeActions
          t={t}
          busy={busy}
          node={effectiveNode}
          superviseState={superviseState}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
          onEnterDomain={onEnterDomain}
          onOpenNode={onOpenNode}
          onClose={isLocked ? () => setLockedId('') : undefined}
        />
      </div>

      <div className="dad-subtle dad-truncate" title={effectiveNode.detail || effectiveNode.sub}>
        {effectiveNode.countdownAt ? (
          <>
            <CountdownBadge targetAt={effectiveNode.countdownAt} />
            {effectiveNode.countdownSuffix}
          </>
        ) : (
          effectiveNode.detail || effectiveNode.sub
        )}
      </div>

      {Array.isArray(effectiveNode.participantSessions) && effectiveNode.participantSessions.length > 0 && (
        <LinkedSessionChips t={t} sessions={effectiveNode.participantSessions} />
      )}

      {isArchive && rawActiveNode.archivedItems.length > 1 && (
        <div className="dad-hud-archive-strip">
          {rawActiveNode.archivedItems.map((archItem, idx) => (
            <button
              key={archItem.id}
              type="button"
              className="dad-role-chip"
              data-selected={String(idx === archiveIdx)}
              onClick={() => setArchiveIdx(idx)}
            >
              <span className="dad-truncate" style={{ maxInlineSize: 140 }}>
                {archItem.shortTitle}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function roundedMetroPolyline(pts, radius = 10) {
  const clean = [];
  for (const p of pts) {
    const last = clean[clean.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.8) {
      clean.push(p);
    }
  }
  if (clean.length < 2) return '';
  if (clean.length === 2) {
    return `M ${clean[0][0]} ${clean[0][1]} L ${clean[1][0]} ${clean[1][1]}`;
  }

  let d = `M ${clean[0][0]} ${clean[0][1]}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const p0 = clean[i - 1];
    const p1 = clean[i];
    const p2 = clean[i + 1];
    const v1x = p1[0] - p0[0];
    const v1y = p1[1] - p0[1];
    const v2x = p2[0] - p1[0];
    const v2y = p2[1] - p1[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const r = Math.min(radius, len1 * 0.42, len2 * 0.42);
    if (r < 1.2) {
      d += ` L ${p1[0]} ${p1[1]}`;
      continue;
    }
    const inX = (p1[0] - (v1x / len1) * r).toFixed(1);
    const inY = (p1[1] - (v1y / len1) * r).toFixed(1);
    const outX = (p1[0] + (v2x / len2) * r).toFixed(1);
    const outY = (p1[1] + (v2y / len2) * r).toFixed(1);
    d += ` L ${inX} ${inY} Q ${p1[0]} ${p1[1]} ${outX} ${outY}`;
  }
  const end = clean[clean.length - 1];
  d += ` L ${end[0]} ${end[1]}`;
  return d;
}

function truncateChars(str, maxChars = 18) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(4, maxChars - 1))}…`;
}

function estimateSvgTextWidth(str, fontSize = 12) {
  let units = 0;
  for (const ch of String(str ?? '')) {
    const cp = ch.codePointAt(0) || 0;
    units += cp > 0x2e80 ? 1.0 : 0.58;
  }
  return Math.ceil(units * fontSize);
}

function buildDirect45HubPath(supExitX, sy, hubX, gy, ringRadius, supSafeRight) {
  const dy = gy - sy;
  const absDy = Math.abs(dy);
  if (absDy < 2) {
    return {
      pts: [[supExitX, sy], [Number((hubX - ringRadius).toFixed(1)), gy]],
      bendX: supExitX,
    };
  }
  const bendX = Number(Math.max(supSafeRight, hubX - absDy).toFixed(1));
  const vx = hubX - bendX;
  const vy = gy - sy;
  const len = Math.hypot(vx, vy) || 1;
  const endX = Number((hubX - (vx / len) * ringRadius).toFixed(1));
  const endY = Number((gy - (vy / len) * ringRadius).toFixed(1));
  return {
    pts: [[supExitX, sy], [bendX, sy], [endX, endY]],
    bendX,
  };
}

/**
 * GPU-composited pan & zoom frame for SVG maps:
 * Keeps `.dad-orch-pan-world` at fixed base `worldW × worldH` dimensions and
 * updates `transform: translate3d(x, y, 0) scale(s)` directly during gestures
 * via rAF coalescing without mutating layout width/height.
 */
function PanZoomSvgFrame({
  t,
  worldW,
  worldH,
  autoFitKey,
  fitBottomInset = HUD_OVERLAY_SAFE_INSET,
  suspendAutoFit = false,
  onBlankClick,
  children,
}) {
  const shellRef = useRef(null);
  const worldRef = useRef(null);
  const { viewport, isPanning, zoomBy, resetView, bindCanvasHandlers } = useCanvasViewport({
    shellRef,
    worldRef,
    worldW,
    worldH,
    fitPadding: 12,
    fitBottomInset,
    autoFitKey,
    suspendAutoFit,
    onBlankClick,
  });

  return (
    <div
      ref={shellRef}
      className="dad-orch-pan-shell"
      data-panning={String(isPanning)}
      {...bindCanvasHandlers}
    >
      <CanvasViewportToolbar
        t={t}
        scale={viewport.scale}
        onZoomOut={() => zoomBy(0.88)}
        onZoomIn={() => zoomBy(1.14)}
        onReset={resetView}
      />
      <div
        ref={worldRef}
        className="dad-orch-pan-world"
        style={{
          width: `${worldW}px`,
          height: `${worldH}px`,
          transform: formatViewportTransform(viewport),
        }}
      >
        {children}
      </div>
    </div>
  );
}

function renderNeonTrackPath({
  key,
  d,
  className = 'dad-metro-track',
  filamentClassName = 'dad-metro-filament',
  role,
  state,
  trunk = false,
  dashed = false,
  animated = false,
  energized = false,
  spotlight = false,
  dim = false,
  extraProps = null,
}) {
  const showFilament = Boolean(energized && !dim);
  const pathEl = (
    <path
      key={showFilament ? undefined : key}
      d={d}
      className={className}
      data-role={role}
      data-state={state}
      data-trunk={trunk ? 'true' : undefined}
      data-dashed={String(Boolean(dashed))}
      data-animated={String(Boolean(animated))}
      data-energized={energized ? 'true' : undefined}
      data-spotlight={spotlight ? 'true' : undefined}
      data-dim={dim ? 'true' : undefined}
      {...extraProps}
    />
  );
  if (!showFilament) return pathEl;
  return (
    <Fragment key={key}>
      {pathEl}
      <path
        d={d}
        className={filamentClassName}
        data-role={role}
        data-state={state}
        data-trunk={trunk ? 'true' : undefined}
        data-animated={animated ? 'true' : undefined}
      />
    </Fragment>
  );
}

const MetroLineageStage = memo(function MetroLineageStage({
  t,
  model,
  activeId,
  hoveredId = '',
  lockedId = '',
  bindItemEvents,
  setLockedId,
  onOpenNode,
}) {
  const onBlankClick = useCallback(() => setLockedId(''), [setLockedId]);

  const metroLayout = useMemo(() => {
    const {
      mainNode,
      superviseNode,
      orderedSubsystems = [],
      metroConvergedGroups = [],
      convergedGroups = [],
      localSingleGroups = [],
      hasMultiSessionConvergence,
      triggers,
      sidechats,
      subagents,
    } = model;

    // Build unified corridor list:
    // - Sidechats stay strictly on the upper-right 45° dead-end fork (`upperBranches`)
    // - Single-session Group Chats (`localGroups`) sit on an Inline Multi-Track Parallel Council Island
    //   AFTER the fork zone and BEFORE `◆ 独立执行督导` (Option A)
    // - Converged Multi-Session Group Chats (`metroConvergedGroups`, up to 4 completed + archive) sit AFTER `◆ 独立执行督导`
    const corridors = hasMultiSessionConvergence
      ? orderedSubsystems.map(sys => ({
        id: sys.id,
        isCurrent: sys.isCurrent,
        unit: sys.unit,
        mainNode: sys.mainNode,
        triggers: sys.triggers,
        upperBranches: sys.sidechats,
        subagents: sys.subagents,
        localGroups: sys.localGroups,
        superviseNode: sys.superviseNode,
      }))
      : [{
        id: mainNode.sessionId || 'single',
        isCurrent: true,
        unit: null,
        mainNode,
        triggers,
        upperBranches: sidechats,
        subagents,
        localGroups: localSingleGroups,
        superviseNode,
      }];

    const rawDownstreamGroups = hasMultiSessionConvergence
      ? (metroConvergedGroups.length > 0 ? metroConvergedGroups : convergedGroups)
      : [];
    const hasDownstreamHub = rawDownstreamGroups.length > 0;
    const hasAnyLocalGroups = corridors.some(cor => cor.localGroups.length > 0);

    const feederPitch = 50;
    const branchPitch = 50;
    const subPitch = 54;
    const localGroupPitch = 38;
    const corridorGap = 32;
    let cursorY = 46;

    const laidCorridors = corridors.map((cor) => {
      const feederHalf = cor.triggers.length > 0
        ? Math.ceil(((cor.triggers.length - 1) * feederPitch) / 2) + 32
        : 32;
      const localGroupHalf = cor.localGroups.length > 0
        ? Math.ceil(((cor.localGroups.length - 1) * localGroupPitch) / 2) + 28
        : 0;
      const upperHalf = Math.max(
        feederHalf,
        localGroupHalf,
        cor.upperBranches.length > 0 ? cor.upperBranches.length * branchPitch + 36 : 46,
      );
      const lowerHalf = Math.max(
        feederHalf,
        localGroupHalf,
        cor.subagents.length > 0 ? cor.subagents.length * subPitch + 34 : 44,
      );
      const trunkY = cursorY + upperHalf;
      const bottomY = trunkY + lowerHalf;
      cursorY = bottomY + corridorGap;
      return {
        ...cor,
        trunkY,
        topY: trunkY - upperHalf,
        bottomY,
      };
    });

    const corridorById = new Map(laidCorridors.map(cor => [cor.id, cor]));
    const firstTrunkY = laidCorridors[0]?.trunkY || 110;
    const lastTrunkY = laidCorridors[laidCorridors.length - 1]?.trunkY || firstTrunkY;
    const midHubY = Math.round((firstTrunkY + lastTrunkY) / 2);

    // Order downstream convergence hubs by barycenter of their participating corridors (keep archive at bottom)
    const sortedDownstream = rawDownstreamGroups
      .map((grp, origIdx) => {
        const pIds = (Array.isArray(grp.participantSessionIds) && grp.participantSessionIds.length > 0)
          ? grp.participantSessionIds.filter(id => corridorById.has(id))
          : resolveGroupParticipantSessionIds(grp, laidCorridors);
        const validIds = pIds.length > 0 ? pIds : laidCorridors.map(c => c.id);
        const avgY = validIds.reduce((acc, sid) => acc + (corridorById.get(sid)?.trunkY ?? midHubY), 0) / validIds.length;
        return {
          ...grp,
          origIdx,
          isArchivedHub: grp.kind === 'archive' || Boolean(grp.isConvergedArchive),
          participantIds: validIds,
          participantIdSet: new Set(validIds),
          barycenterY: avgY,
        };
      })
      .sort((a, b) => {
        if (a.isArchivedHub !== b.isArchivedHub) return a.isArchivedHub ? 1 : -1;
        if (Math.abs(a.barycenterY - b.barycenterY) > 1) return a.barycenterY - b.barycenterY;
        return a.origIdx - b.origIdx;
      });

    const groupPitch = 68;
    const groupStartTop = Math.max(
      62,
      Math.round(midHubY - ((Math.max(1, sortedDownstream.length) - 1) * groupPitch) / 2),
    );
    const laidDownstreamHubs = sortedDownstream.map((grp, gIdx) => {
      const gy = Math.round(groupStartTop + gIdx * groupPitch);
      const grpTitle = grp.isArchivedHub
        ? truncateChars(grp.shortTitle, 18)
        : truncateChars(`⇄ ${grp.shortTitle}`, 18);
      const titleW = estimateSvgTextWidth(grpTitle, 12);
      const subText = truncateChars(grp.sub, 22);
      const subW = estimateSvgTextWidth(subText, 11);
      const grpPillW = Math.min(224, Math.max(110, titleW + 22));
      return {
        ...grp,
        gy,
        grpTitle,
        subText,
        grpPillW,
        rightExtent: Math.max(grpPillW, subW + 12),
      };
    });

    const groupMaxBottom = hasDownstreamHub
      ? Math.round(groupStartTop + (laidDownstreamHubs.length - 1) * groupPitch + 40)
      : 0;
    const svgH = Math.max(244, cursorY - corridorGap + 30, groupMaxBottom + 18);

    const feederDotX = 180;
    const stubStartX = 208;
    const mergeX = 238;
    const mainX = 356;
    const forkStartX = 472;
    const upperBaseX = 532;
    const subMidX = 580;
    const subZoneEndX = 720;

    let maxSideTextRight = subZoneEndX;
    let maxSupLabelHalfW = 54;
    for (const cor of laidCorridors) {
      cor.upperBranches.forEach((ub, idx) => {
        const uStopX = upperBaseX + idx * 14;
        const tW = estimateSvgTextWidth(truncateChars(`↖ ${ub.shortTitle}`, 15), 12);
        const sW = estimateSvgTextWidth(truncateChars(ub.sub, 17), 11);
        maxSideTextRight = Math.max(maxSideTextRight, uStopX + 11 + Math.max(tW, sW) + 12);
      });
      const supTitleHalf = Math.ceil(estimateSvgTextWidth(cor.superviseNode.shortTitle, 12) / 2);
      const supSubHalf = Math.ceil(estimateSvgTextWidth(truncateChars(cor.superviseNode.sub, 16), 11) / 2);
      maxSupLabelHalfW = Math.max(maxSupLabelHalfW, supTitleHalf, supSubHalf);
    }

    const capW = 164;
    const capH = 30;
    const yardIn = hasAnyLocalGroups ? Math.max(732, Math.ceil(maxSideTextRight)) : subZoneEndX;
    const yardCx = hasAnyLocalGroups ? yardIn + 110 : subZoneEndX;
    const yardOut = hasAnyLocalGroups ? yardIn + 220 : subZoneEndX;
    const supX = hasAnyLocalGroups
      ? Math.max(yardOut + 70, Math.ceil(yardOut + maxSupLabelHalfW + 16))
      : Math.max(780, Math.ceil(maxSideTextRight + maxSupLabelHalfW + 14));
    const supSafeRight = Math.ceil(supX + maxSupLabelHalfW + 10);

    let maxEdgeDy = 0;
    for (const hub of laidDownstreamHubs) {
      for (const sid of hub.participantIds) {
        const cor = corridorById.get(sid);
        if (cor) maxEdgeDy = Math.max(maxEdgeDy, Math.abs(hub.gy - cor.trunkY));
      }
    }
    const diagSpanX = Math.min(210, Math.max(68, Math.round(maxEdgeDy)));
    const hubX = hasDownstreamHub ? Math.round(supSafeRight + diagSpanX) : supX + 96;
    const maxHubRightExtent = laidDownstreamHubs.reduce((acc, h) => Math.max(acc, h.rightExtent), 140);
    const worldW = hasDownstreamHub
      ? Math.round(hubX + 20 + maxHubRightExtent + 24)
      : Math.round(supX + Math.max(88, maxSupLabelHalfW + 30));

    // Precompute corridor track paths & station pill widths so hover never recomputes geometry
    const capX = Math.round(yardCx - capW / 2);
    const corridorGeometry = laidCorridors.map((cor) => {
      const { trunkY, mainNode: cMain } = cor;
      const hasFeeders = cor.triggers.length > 0;
      const feederStartTop = trunkY - ((cor.triggers.length - 1) * feederPitch) / 2;
      const trunkStartX = hasFeeders ? mergeX : stubStartX;
      const localCount = cor.localGroups.length;
      const connectedHubs = hasDownstreamHub
        ? laidDownstreamHubs.filter(h => h.participantIdSet.has(cor.id))
        : [];
      const currentSuffix = hasMultiSessionConvergence && cor.isCurrent
        ? ` · ${t('sessionPickerCurrentTag')}`
        : '';
      const mainLabel = `${truncateChars(cMain.shortTitle, 22)}${currentSuffix}`;
      const mainPillW = Math.min(252, Math.max(114, estimateSvgTextWidth(mainLabel, 12) + 22));

      const feederGeos = cor.triggers.map((node, idx) => {
        const fy = Math.round(feederStartTop + idx * feederPitch);
        const dy = Math.abs(trunkY - fy);
        const diag = Math.min(dy, 42);
        const pts = dy < 2
          ? [[feederDotX, fy], [mergeX, trunkY]]
          : [[feederDotX, fy], [mergeX - diag - 8, fy], [mergeX - 8, trunkY], [mergeX, trunkY]];
        return { node, fy, d: roundedMetroPolyline(pts, 10) };
      });

      const upperBranchGeos = cor.upperBranches.map((ub, idx) => {
        const sy = trunkY - 52 - idx * branchPitch;
        const fStart = forkStartX + idx * 14;
        const uStopX = upperBaseX + idx * 14;
        const pts = [[fStart, trunkY], [fStart + 8, trunkY], [uStopX - 10, sy], [uStopX, sy]];
        return { ub, sy, uStopX, d: roundedMetroPolyline(pts, 10) };
      });

      const subagentGeos = cor.subagents.map((sub, idx) => {
        const subY = trunkY + 54 + idx * subPitch;
        const dy = subY - trunkY;
        const halfFlat = 66 + idx * 6;
        const diagDx = Math.min(68, Math.round(dy * 0.36));
        const leftCornerX = subMidX - halfFlat;
        const rightCornerX = subMidX + halfFlat;
        const startX = leftCornerX - diagDx;
        const endX = rightCornerX + diagDx;
        const outPts = [[startX, trunkY], [leftCornerX, subY], [subMidX, subY]];
        const retPts = [[subMidX, subY], [rightCornerX, subY], [endX, trunkY]];
        return {
          sub,
          subY,
          leftCornerX,
          rightCornerX,
          outD: roundedMetroPolyline(outPts, 10),
          retD: roundedMetroPolyline(retPts, 10),
        };
      });

      const localGroupGeos = cor.localGroups.map((grp, gIdx) => {
        const gy = Math.round(trunkY + (gIdx - (localCount - 1) / 2) * localGroupPitch);
        const dy = Math.abs(gy - trunkY);
        const inPts = dy < 2
          ? [[yardIn, trunkY], [capX, gy]]
          : [[yardIn, trunkY], [yardIn + 20, gy], [capX, gy]];
        const outPts = dy < 2
          ? [[capX + capW, gy], [yardOut, trunkY]]
          : [[capX + capW, gy], [yardOut - 20, gy], [yardOut, trunkY]];
        return {
          grp,
          gy,
          inD: roundedMetroPolyline(inPts, 8),
          outD: roundedMetroPolyline(outPts, 8),
        };
      });

      const connectedHubGeos = connectedHubs.map((grp) => {
        const ringR = grp.isArchivedHub ? 7.5 : 14.5;
        const { pts, bendX } = buildDirect45HubPath(
          supX + 13,
          trunkY,
          hubX,
          grp.gy,
          ringR,
          supSafeRight,
        );
        return { grp, bendX, d: roundedMetroPolyline(pts, 10) };
      });

      return {
        cor,
        hasFeeders,
        trunkStartX,
        localCount,
        mainLabel,
        mainPillW,
        feederGeos,
        upperBranchGeos,
        subagentGeos,
        localGroupGeos,
        connectedHubGeos,
      };
    });

    return {
      hasMultiSessionConvergence,
      hasDownstreamHub,
      hasAnyLocalGroups,
      laidCorridors,
      corridorGeometry,
      laidDownstreamHubs,
      worldW,
      svgH,
      feederDotX,
      stubStartX,
      mainX,
      subMidX,
      capW,
      capH,
      capX,
      yardIn,
      yardCx,
      yardOut,
      supX,
      supSafeRight,
      hubX,
    };
  }, [model, t]);

  const {
    hasMultiSessionConvergence,
    hasDownstreamHub,
    hasAnyLocalGroups,
    laidCorridors,
    corridorGeometry,
    laidDownstreamHubs,
    worldW,
    svgH,
    feederDotX,
    stubStartX,
    mainX,
    subMidX,
    capW,
    capH,
    capX,
    yardIn,
    yardCx,
    yardOut,
    supX,
    supSafeRight,
    hubX,
  } = metroLayout;

  const explicitFocusId = lockedId || hoveredId || '';
  const focusedHub = hasDownstreamHub && explicitFocusId
    ? (laidDownstreamHubs.find(h => h.id === explicitFocusId) || null)
    : null;
  const focusedCorridor = hasMultiSessionConvergence && !focusedHub && explicitFocusId
    ? (laidCorridors.find(cor => cor.mainNode.id === explicitFocusId) || null)
    : null;
  const hasSpotlight = Boolean(focusedHub || focusedCorridor);

  const isCorridorLinked = (cor) => {
    if (focusedHub) return focusedHub.participantIdSet.has(cor.id);
    if (focusedCorridor) return focusedCorridor.id === cor.id;
    return false;
  };
  const isCorridorDim = (cor) => hasSpotlight && !isCorridorLinked(cor);
  const isHubLinked = (hub) => {
    if (focusedHub) return focusedHub.id === hub.id;
    if (focusedCorridor) return hub.participantIdSet.has(focusedCorridor.id);
    return false;
  };
  const isHubDim = (hub) => hasSpotlight && !isHubLinked(hub);
  const isConvEdgeSpotlight = (cor, hub) => {
    if (focusedHub) return focusedHub.id === hub.id && hub.participantIdSet.has(cor.id);
    if (focusedCorridor) return focusedCorridor.id === cor.id && hub.participantIdSet.has(cor.id);
    return false;
  };

  return (
    <PanZoomSvgFrame
      t={t}
      worldW={worldW}
      worldH={svgH}
      autoFitKey={`metro:${laidCorridors.length}:${Number(hasAnyLocalGroups)}:${laidDownstreamHubs.length}:${worldW}x${svgH}`}
      suspendAutoFit={Boolean(hoveredId)}
      onBlankClick={onBlankClick}
    >
      <svg
        className="dad-metro-svg"
        data-multi-trunk={String(hasMultiSessionConvergence)}
        data-spotlight-active={hasSpotlight ? 'true' : undefined}
        viewBox={`0 0 ${worldW} ${svgH}`}
        preserveAspectRatio="xMidYMid meet"
      >
        <text x="30" y="22" className="dad-metro-zone">{t('orchMetroZoneFeeders')}</text>
        <text x={mainX} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneTrunk')}</text>
        {hasAnyLocalGroups && (
          <text x={yardCx} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneLocalGroups')}</text>
        )}
        <text x={supX} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneSupervise')}</text>
        {hasDownstreamHub && (
          <text x={hubX + 86} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneConverge')}</text>
        )}

        {/* Subtle corridor lane dividers between parallel main session corridors */}
        {laidCorridors.slice(0, -1).map((cor, idx) => {
          const nextCor = laidCorridors[idx + 1];
          const sepY = Math.round((cor.bottomY + nextCor.topY) / 2);
          return (
            <line
              key={`sep_${cor.id}`}
              x1="26"
              y1={sepY}
              x2={supSafeRight - 4}
              y2={sepY}
              className="dad-metro-lane-sep"
            />
          );
        })}

        {/* Per-Corridor Tracks (Feeders -> Main Trunk -> Sidechat/Subagent Forks -> Local Group Council Island -> Supervisor Gate -> Direct 45° Convergence) */}
        {corridorGeometry.map(({
          cor,
          hasFeeders,
          trunkStartX,
          localCount,
          feederGeos,
          upperBranchGeos,
          subagentGeos,
          localGroupGeos,
          connectedHubGeos,
        }) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const corDim = isCorridorDim(cor);
          const corSpot = hasSpotlight && isCorridorLinked(cor);
          const isMainRunning = Boolean(cMain.peer ? cMain.peer.isTurnActive : cMain.isLive);
          const isMainEnergized = Boolean(cor.isCurrent || isMainRunning || corSpot);
          const isMainDashed = Boolean(!cMain.isLive && cMain.visualState === 'muted');
          const trunkExtraProps = cor.isCurrent ? { 'data-current-session': 'true' } : null;

          return (
            <g
              key={`cor_tracks_${cor.id}`}
              className="dad-metro-corridor-tracks"
              data-corridor-id={cor.id}
              data-current-session={cor.isCurrent ? 'true' : undefined}
              data-dim={corDim ? 'true' : undefined}
              data-spotlight={corSpot ? 'true' : undefined}
            >
              {/* Left Feeder Tracks starting from feederDotX (text sits cleanly on the left with zero line overlap) */}
              {feederGeos.map(({ node, d }) => renderNeonTrackPath({
                key: `ftrk_${node.id}`,
                d,
                role: node.role,
                state: node.visualState,
                dashed: Boolean(node.placeholder || (!node.isLive && (node.kind === 'patrol' || node.kind === 'peer-patrol'))),
                animated: Boolean(node.isLive),
                energized: Boolean(node.isLive),
                dim: corDim,
              }))}

              {/* Upper 45° Fork Tracks (Sidechats ONLY — terminates AT station dot so zero line crosses text!) */}
              {upperBranchGeos.map(({ ub, d }) => renderNeonTrackPath({
                key: `ubtrk_${ub.id}`,
                d,
                role: ub.role,
                state: ub.visualState,
                dashed: ub.kind === 'sidechat' && !ub.isLive,
                animated: Boolean(ub.isLive),
                energized: Boolean(ub.isLive),
                dim: corDim,
              }))}

              {/* Subagent Option B: Independent Parallel Nested Trapezoid Loops with Station Dot at Exact Center */}
              {subagentGeos.map(({ sub, leftCornerX, rightCornerX, outD, retD }) => {
                const isArch = sub.kind === 'archive';
                return (
                  <g
                    key={`subtrk_${sub.id}`}
                    data-sub-loop="trapezoid"
                    data-left-x={leftCornerX}
                    data-mid-x={subMidX}
                    data-right-x={rightCornerX}
                  >
                    {renderNeonTrackPath({
                      key: `subout_${sub.id}`,
                      d: outD,
                      role: sub.role,
                      state: sub.visualState,
                      dashed: isArch,
                      animated: Boolean(sub.isLive),
                      energized: Boolean(sub.isLive),
                      dim: corDim,
                    })}
                    <path
                      d={retD}
                      className="dad-metro-track"
                      data-role={sub.role}
                      data-state="muted"
                      data-dashed={String(!sub.isCompleted || isArch)}
                    />
                  </g>
                );
              })}

              {/* Corridor Horizontal Main Trunk & Optional Inline Multi-Track Council Island */}
              {localCount > 0 ? (
                <>
                  {renderNeonTrackPath({
                    key: `trunk_in_${cor.id}`,
                    d: `M ${trunkStartX} ${trunkY} L ${yardIn} ${trunkY}`,
                    role: cMain.role,
                    state: cMain.visualState,
                    trunk: true,
                    dashed: isMainDashed,
                    animated: isMainRunning,
                    energized: isMainEnergized,
                    spotlight: corSpot,
                    dim: corDim,
                    extraProps: trunkExtraProps,
                  })}
                  {localGroupGeos.map(({ grp, inD, outD }) => {
                    const lgEnergized = Boolean(grp.isLive || grp.isContractSrc);
                    const lgDashed = Boolean(grp.isCompleted || grp.kind === 'archive');
                    return (
                      <g key={`lgtrk_${grp.id}`}>
                        {renderNeonTrackPath({
                          key: `lgin_${grp.id}`,
                          d: inD,
                          role: 'collab',
                          state: grp.visualState,
                          dashed: lgDashed,
                          animated: Boolean(grp.isLive),
                          energized: lgEnergized,
                          dim: corDim,
                        })}
                        {renderNeonTrackPath({
                          key: `lgout_${grp.id}`,
                          d: outD,
                          role: 'collab',
                          state: grp.visualState,
                          dashed: lgDashed,
                          animated: Boolean(grp.isLive),
                          energized: lgEnergized,
                          dim: corDim,
                        })}
                      </g>
                    );
                  })}
                  {renderNeonTrackPath({
                    key: `trunk_out_${cor.id}`,
                    d: `M ${yardOut} ${trunkY} L ${supX - 13} ${trunkY}`,
                    role: cMain.role,
                    state: cMain.visualState,
                    trunk: true,
                    dashed: isMainDashed,
                    animated: isMainRunning,
                    energized: isMainEnergized,
                    spotlight: corSpot,
                    dim: corDim,
                    extraProps: trunkExtraProps,
                  })}
                </>
              ) : (
                renderNeonTrackPath({
                  key: `trunk_full_${cor.id}`,
                  d: `M ${trunkStartX} ${trunkY} L ${supX - 13} ${trunkY}`,
                  role: cMain.role,
                  state: cMain.visualState,
                  trunk: true,
                  dashed: isMainDashed,
                  animated: isMainRunning,
                  energized: isMainEnergized,
                  spotlight: corSpot,
                  dim: corDim,
                  extraProps: trunkExtraProps,
                })
              )}

              {/* Direct 45° Diagonal Tracks into Real Participating Convergence Hubs (Zero vertical bus & zero text overlap!) */}
              {connectedHubGeos.length === 0 ? (
                renderNeonTrackPath({
                  key: `suptail_${cor.id}`,
                  d: `M ${supX + 13} ${trunkY} L ${supX + 64} ${trunkY}`,
                  role: cSup.role,
                  state: cSup.visualState,
                  dashed: !cSup.isLive,
                  animated: Boolean(cSup.isLive && isMainRunning),
                  energized: Boolean(cSup.isLive),
                  dim: corDim,
                })
              ) : (
                connectedHubGeos.map(({ grp, bendX, d }) => {
                  const edgeSpot = isConvEdgeSpotlight(cor, grp);
                  const edgeDim = hasSpotlight && !edgeSpot;
                  const isHubEnergized = Boolean(edgeSpot || (!grp.isArchivedHub && (grp.isLive || grp.isContractSrc)));
                  return renderNeonTrackPath({
                    key: `conv_${cor.id}_${grp.id}`,
                    d,
                    role: grp.isConvergedHub || grp.isArchivedHub ? 'collab' : cSup.role,
                    state: grp.isArchivedHub ? 'muted' : (grp.isConvergedHub ? grp.visualState : cMain.visualState),
                    trunk: Boolean(grp.isConvergedHub),
                    dashed: !isHubEnergized,
                    animated: Boolean(edgeSpot || (!grp.isArchivedHub && grp.isLive)),
                    energized: isHubEnergized,
                    spotlight: edgeSpot,
                    dim: edgeDim,
                    extraProps: {
                      'data-route': 'direct-45',
                      'data-source-corridor': cor.id,
                      'data-target-hub': grp.id,
                      'data-bend-x': bendX,
                    },
                  });
                })
              )}

              {/* Origin Terminal Ring when corridor has 0 triggers */}
              {!hasFeeders && (
                <circle
                  cx={stubStartX}
                  cy={trunkY}
                  r="4.2"
                  className="dad-metro-ring"
                  data-role={cMain.role}
                  data-state={cMain.visualState}
                />
              )}
            </g>
          );
        })}

        {/* Per-Corridor Interactive Stations */}
        {corridorGeometry.map(({
          cor,
          mainLabel,
          mainPillW,
          feederGeos,
          upperBranchGeos,
          subagentGeos,
          localGroupGeos,
        }) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const corDim = isCorridorDim(cor);
          const corSpot = hasSpotlight && isCorridorLinked(cor);
          const isMainRunning = Boolean(cMain.peer ? cMain.peer.isTurnActive : cMain.isLive);
          const isMainEnergized = Boolean(cor.isCurrent || isMainRunning || corSpot);

          return (
            <g
              key={`cor_stops_${cor.id}`}
              className="dad-metro-corridor-stops"
              data-corridor-id={cor.id}
              data-current-session={cor.isCurrent ? 'true' : undefined}
              data-dim={corDim ? 'true' : undefined}
              data-spotlight={corSpot ? 'true' : undefined}
            >
              {/* Feeder Stations (Bot / Patrol): Text placed to LEFT of ring so track never passes through text */}
              {feederGeos.map(({ node, fy }) => (
                <g
                  key={node.id}
                  role="button"
                  tabIndex={0}
                  className="dad-metro-stop"
                  data-role={node.role}
                  data-state={node.visualState}
                  data-energized={node.isLive ? 'true' : undefined}
                  data-active={String(activeId === node.id)}
                  {...bindItemEvents(node, onOpenNode)}
                >
                  {node.isLive && <circle cx={feederDotX} cy={fy} r="10.5" className="dad-metro-halo" />}
                  <circle cx={feederDotX} cy={fy} r="6" className="dad-metro-ring" />
                  <text
                    x={feederDotX - 12}
                    y={fy - 2}
                    textAnchor="end"
                    className="dad-metro-title"
                    data-accent-text={String(Boolean(node.isLive))}
                    data-muted={String(Boolean(node.isCompleted))}
                  >
                    {truncateChars(node.unitPrefix ? `${node.unitPrefix} · ${node.shortTitle}` : node.shortTitle, 15)}
                  </text>
                  <text x={feederDotX - 12} y={fy + 13} textAnchor="end" className="dad-metro-sub">
                    {truncateChars(node.sub, 18)}
                  </text>
                </g>
              ))}

              {/* Upper Branch Stations (Sidechats ONLY: `↖` circular terminal station, pure text on right) */}
              {upperBranchGeos.map(({ ub, sy, uStopX }) => (
                <g
                  key={ub.id}
                  role="button"
                  tabIndex={0}
                  className="dad-metro-stop"
                  data-kind="sidechat-fork"
                  data-role={ub.role}
                  data-state={ub.visualState}
                  data-energized={ub.isLive ? 'true' : undefined}
                  data-active={String(activeId === ub.id)}
                  {...bindItemEvents(ub, onOpenNode)}
                >
                  {ub.isLive && <circle cx={uStopX} cy={sy} r="10" className="dad-metro-halo" />}
                  <circle cx={uStopX} cy={sy} r="5.6" className="dad-metro-ring" />
                  <text
                    x={uStopX + 11}
                    y={sy - 2}
                    className="dad-metro-title"
                    data-accent-text={String(Boolean(ub.isLive || ub.visualState === 'critical'))}
                    data-muted={String(Boolean(ub.isCompleted))}
                  >
                    {truncateChars(`↖ ${ub.shortTitle}`, 15)}
                  </text>
                  <text x={uStopX + 11} y={sy + 13} className="dad-metro-sub">
                    {truncateChars(ub.sub, 17)}
                  </text>
                </g>
              ))}

              {/* Subagent Lower Stations (Option B: Centered at subMidX, title above dot, status below dot) */}
              {subagentGeos.map(({ sub, subY }) => {
                const subCaption = (sub.isCompleted && sub.kind !== 'archive')
                  ? `${t('orchMergedSub')} · #${sub.subagent?.turnCount || 1}`
                  : sub.sub;
                return (
                  <g
                    key={sub.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-kind="subagent-loop-stop"
                    data-role={sub.role}
                    data-state={sub.visualState}
                    data-energized={sub.isLive ? 'true' : undefined}
                    data-active={String(activeId === sub.id)}
                    {...bindItemEvents(sub, onOpenNode)}
                  >
                    {sub.isLive && <circle cx={subMidX} cy={subY} r="10.5" className="dad-metro-halo" />}
                    <circle cx={subMidX} cy={subY} r="6" className="dad-metro-ring" />
                    {sub.isLive && <circle cx={subMidX} cy={subY} r="2.4" className="dad-metro-core" />}
                    <text
                      x={subMidX}
                      y={subY - 10}
                      textAnchor="middle"
                      className="dad-metro-title"
                      data-accent-text={String(Boolean(sub.isLive || sub.visualState === 'critical'))}
                      data-muted={String(Boolean(sub.isCompleted))}
                    >
                      {truncateChars(`↳ ${sub.shortTitle || sub.title}`, 15)}
                    </text>
                    <text x={subMidX} y={subY + 18} textAnchor="middle" className="dad-metro-sub">
                      {truncateChars(subCaption, 17)}
                    </text>
                  </g>
                );
              })}

              {/* Main Session Hub Station */}
              <g
                role="button"
                tabIndex={0}
                className="dad-metro-stop"
                data-kind="main-hub"
                data-session-id={cor.id}
                data-role={cMain.role}
                data-state={cMain.visualState}
                data-current-session={String(Boolean(cor.isCurrent))}
                data-energized={isMainEnergized ? 'true' : undefined}
                data-active={String(activeId === cMain.id)}
                data-spotlight={corSpot ? 'true' : undefined}
                data-dim={corDim ? 'true' : undefined}
                {...bindItemEvents(cMain, onOpenNode)}
              >
                {corSpot && (
                  <circle cx={mainX} cy={trunkY} r="16.5" className="dad-metro-spotlight-ring" />
                )}
                <rect
                  x={Math.round(mainX - mainPillW / 2)}
                  y={trunkY - 33}
                  width={mainPillW}
                  height="20"
                  rx="10"
                  className="dad-metro-hub-pill"
                />
                {(isMainRunning || cMain.visualState === 'live') && (
                  <circle cx={mainX} cy={trunkY} r="15.5" className="dad-metro-halo" />
                )}
                <circle cx={mainX} cy={trunkY} r={cor.isCurrent ? '10.2' : '9'} className="dad-metro-ring" />
                <circle cx={mainX} cy={trunkY} r="4" className="dad-metro-core" />
                <text x={mainX} y={trunkY - 19} textAnchor="middle" className="dad-metro-title" data-pill-text="true" data-accent-text="true">
                  {mainLabel}
                </text>
                <text x={mainX} y={trunkY + 24} textAnchor="middle" className="dad-metro-sub">
                  {truncateChars(cMain.sub, 25)}
                </text>
              </g>

              {/* Inline Parallel Council Island: Single-Session Group Chat Capsules (Positioned BEFORE Supervisor Gate!) */}
              {localGroupGeos.map(({ grp, gy }) => {
                const isDashed = Boolean(grp.isCompleted || grp.kind === 'archive');
                const tagLabel = grp.kind === 'archive' ? t('orchDoneTag') : t('orchUnitGroup');
                const lgEnergized = Boolean(grp.isLive || grp.isContractSrc);
                return (
                  <g
                    key={grp.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-kind="local-group"
                    data-role="collab"
                    data-state={grp.visualState}
                    data-energized={lgEnergized ? 'true' : undefined}
                    data-active={String(activeId === grp.id)}
                    {...bindItemEvents(grp, onOpenNode)}
                  >
                    {grp.isLive && (
                      <rect
                        x={capX - 3}
                        y={gy - capH / 2 - 3}
                        width={capW + 6}
                        height={capH + 6}
                        rx="9"
                        className="dad-metro-halo"
                      />
                    )}
                    <rect
                      x={capX}
                      y={gy - capH / 2}
                      width={capW}
                      height={capH}
                      rx="7"
                      className="dad-metro-group-capsule"
                      data-dashed={String(isDashed)}
                    />
                    <rect
                      x={capX + 5}
                      y={gy - 9}
                      width="30"
                      height="18"
                      rx="4"
                      className="dad-metro-group-tag"
                    />
                    <text
                      x={capX + 20}
                      y={gy + 3.5}
                      textAnchor="middle"
                      className="dad-metro-group-tag-text"
                    >
                      {tagLabel}
                    </text>
                    <text
                      x={capX + 41}
                      y={gy - 2}
                      className="dad-metro-title dad-metro-capsule-title"
                      data-accent-text={String(Boolean(grp.isLive || grp.visualState === 'warn'))}
                      data-muted={String(Boolean(grp.isCompleted))}
                    >
                      {truncateChars(grp.shortTitle, 10)}
                    </text>
                    <text
                      x={capX + 41}
                      y={gy + 10}
                      className="dad-metro-sub dad-metro-capsule-sub"
                    >
                      {truncateChars(grp.sub, 14)}
                    </text>
                  </g>
                );
              })}

              {/* Rotated Diamond Supervisor Checkpoint Gate (Positioned AFTER Local Groups & BEFORE Convergence Hub!) */}
              <g
                role="button"
                tabIndex={0}
                className="dad-metro-stop"
                data-kind="supervise-gate"
                data-role={cSup.role}
                data-state={cSup.visualState}
                data-energized={cSup.isLive ? 'true' : undefined}
                data-active={String(activeId === cSup.id)}
                {...bindItemEvents(cSup, onOpenNode)}
              >
                <rect
                  x={supX - 10.5}
                  y={trunkY - 10.5}
                  width="21"
                  height="21"
                  rx="4.8"
                  transform={`rotate(45 ${supX} ${trunkY})`}
                  className="dad-metro-gate-shape"
                />
                <circle cx={supX} cy={trunkY} r="3.4" className="dad-metro-core" />
                <text
                  x={supX}
                  y={trunkY - 19}
                  textAnchor="middle"
                  className="dad-metro-title"
                  data-accent-text={String(Boolean(cSup.isLive))}
                  data-muted={String(!cSup.isLive)}
                >
                  {cSup.shortTitle}
                </text>
                <text x={supX} y={trunkY + 26} textAnchor="middle" className="dad-metro-sub">
                  {truncateChars(cSup.sub, 16)}
                </text>
              </g>
            </g>
          );
        })}

        {/* Downstream Group Convergence Hub(s) — Labels placed cleanly to RIGHT of ring for zero diagonal-track intersection */}
        {laidDownstreamHubs.map((grp) => {
          const { gy, grpTitle, subText, grpPillW, isArchivedHub } = grp;
          const pillX = hubX + 20;
          const hubSpot = hasSpotlight && isHubLinked(grp);
          const hubDim = isHubDim(grp);
          const hubEnergized = Boolean(!isArchivedHub && (grp.isLive || grp.isContractSrc || hubSpot));
          return (
            <g
              key={grp.id}
              role="button"
              tabIndex={0}
              className="dad-metro-stop"
              data-kind="converged-hub"
              data-archived={isArchivedHub ? 'true' : undefined}
              data-role={grp.role}
              data-state={grp.visualState}
              data-converged={String(Boolean(grp.isConvergedHub))}
              data-energized={hubEnergized ? 'true' : undefined}
              data-active={String(activeId === grp.id)}
              data-spotlight={hubSpot ? 'true' : undefined}
              data-dim={hubDim ? 'true' : undefined}
              {...bindItemEvents(grp, onOpenNode)}
            >
              {grp.isConvergedHub && !isArchivedHub && (
                <circle cx={hubX} cy={gy} r="14.5" className="dad-metro-interchange-outer" />
              )}
              {grp.isLive && !isArchivedHub && <circle cx={hubX} cy={gy} r="12" className="dad-metro-halo" />}
              <circle
                cx={hubX}
                cy={gy}
                r={isArchivedHub ? '7.2' : (grp.isConvergedHub ? '9' : '6.8')}
                className="dad-metro-ring"
                data-dashed={isArchivedHub ? 'true' : undefined}
              />
              <circle cx={hubX} cy={gy} r="3.6" className="dad-metro-core" />
              <rect
                x={pillX}
                y={gy - 17}
                width={grpPillW}
                height="20"
                rx="10"
                className="dad-metro-hub-pill"
              />
              <text
                x={pillX + 10}
                y={gy - 3.5}
                textAnchor="start"
                className="dad-metro-title"
                data-pill-text="true"
                data-accent-text={String(Boolean(!isArchivedHub && (grp.isLive || grp.isContractSrc || grp.visualState === 'warn')))}
                data-muted={String(Boolean(isArchivedHub || (grp.isCompleted && !grp.isContractSrc)))}
              >
                {grpTitle}
              </text>
              <text x={pillX + 10} y={gy + 15} textAnchor="start" className="dad-metro-sub">
                {subText}
              </text>
            </g>
          );
        })}
      </svg>
    </PanZoomSvgFrame>
  );
});

function computeMultiStarOrbitalLayout(starGroups = [], orderedSubsystems = []) {
  if (!Array.isArray(starGroups) || starGroups.length === 0 || orderedSubsystems.length === 0) {
    return null;
  }

  const S = starGroups.length;
  const K = orderedSubsystems.length;
  const lunarR = K >= 4 || S >= 3 ? 44 : 50;

  // 1. Place Suns deterministically across 1 / 2 / 3 / N converged group stars
  const sunOrbitRx = S === 1 ? Math.min(256, 152 + K * 18) : S === 2 ? 166 : 150;
  const sunOrbitRy = S === 1 ? Math.min(162, 106 + K * 12) : S === 2 ? 124 : 112;

  const rawSuns = starGroups.map((g, idx) => {
    let x = 0;
    let y = 0;
    if (S === 1) {
      x = 0;
      y = 0;
    } else if (S === 2) {
      x = idx === 0 ? -206 : 206;
      y = 0;
    } else if (S === 3) {
      const angles = [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6];
      const clusterR = 236;
      x = Math.round(clusterR * Math.cos(angles[idx]));
      y = Math.round(clusterR * Math.sin(angles[idx]));
    } else {
      const cols = Math.min(3, Math.ceil(Math.sqrt(S)));
      const rows = Math.ceil(S / cols);
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const itemsInRow = row === rows - 1 ? S - row * cols : cols;
      const colGap = 408;
      const rowGap = 324;
      x = Math.round((col - (itemsInRow - 1) / 2) * colGap);
      y = Math.round((row - (rows - 1) / 2) * rowGap);
    }

    const pIds = (Array.isArray(g.participantSessionIds) && g.participantSessionIds.length > 0)
      ? g.participantSessionIds.filter(sid => orderedSubsystems.some(s => s.id === sid))
      : resolveGroupParticipantSessionIds(g, orderedSubsystems);
    const validIds = pIds.length > 0 ? pIds : orderedSubsystems.map(s => s.id);
    return {
      id: g.id,
      node: g,
      x,
      y,
      rx: sunOrbitRx,
      ry: sunOrbitRy,
      participantIds: validIds,
      participantIdSet: new Set(validIds),
    };
  });

  const clusterCx = rawSuns.reduce((acc, s) => acc + s.x, 0) / S;
  const clusterCy = rawSuns.reduce((acc, s) => acc + s.y, 0) / S;

  // 2. Classify participating main sessions into single-star vs shared multi-star intersection planets
  const exclusiveBySun = new Map(rawSuns.map(s => [s.id, []]));
  const sharedGroups = new Map();
  const planetRecords = [];

  for (const sys of orderedSubsystems) {
    const linkedSuns = rawSuns.filter(s => s.participantIdSet.has(sys.id));
    const effectiveSuns = linkedSuns.length > 0 ? linkedSuns : [rawSuns[0]];
    const rec = {
      sessionId: sys.id,
      sys,
      node: sys.mainNode,
      isCurrent: sys.isCurrent,
      companionCount: sys.companionCount,
      linkedSunIds: effectiveSuns.map(s => s.id),
      linkedSunIdSet: new Set(effectiveSuns.map(s => s.id)),
      linkedSuns: effectiveSuns,
      x: 0,
      y: 0,
      baseAngle: Math.PI / 2,
      lunarR,
      moons: [],
    };
    planetRecords.push(rec);
    if (effectiveSuns.length === 1) {
      exclusiveBySun.get(effectiveSuns[0].id).push(rec);
    } else {
      const key = effectiveSuns.map(s => s.id).join('|');
      if (!sharedGroups.has(key)) sharedGroups.set(key, { suns: effectiveSuns, items: [] });
      sharedGroups.get(key).items.push(rec);
    }
  }

  if (S === 1) {
    const onlySun = rawSuns[0];
    planetRecords.forEach((pl, idx) => {
      const theta = Math.PI / 2 + (idx * Math.PI * 2) / K;
      pl.x = Math.round(onlySun.x + onlySun.rx * Math.cos(theta));
      pl.y = Math.round(onlySun.y + onlySun.ry * Math.sin(theta));
      pl.baseAngle = theta;
    });
  } else {
    // 2a. Place exclusive planets on outward-facing orbital arcs away from the cluster centroid
    for (const sun of rawSuns) {
      const list = exclusiveBySun.get(sun.id) || [];
      if (list.length === 0) continue;
      const dx = sun.x - clusterCx;
      const dy = sun.y - clusterCy;
      const outAngle = Math.hypot(dx, dy) > 1 ? Math.atan2(dy, dx) : -Math.PI / 2;
      const spread = list.length > 1 ? Math.min(Math.PI * 1.16, (list.length - 1) * 0.78) : 0;
      list.forEach((pl, idx) => {
        const theta = list.length === 1
          ? outAngle
          : outAngle + (idx - (list.length - 1) / 2) * (spread / (list.length - 1));
        pl.x = Math.round(sun.x + sun.rx * Math.cos(theta));
        pl.y = Math.round(sun.y + sun.ry * Math.sin(theta));
        pl.baseAngle = theta;
      });
    }

    // 2b. Place shared planets at the gravitational barycenter of their linked suns
    for (const { suns: groupSuns, items } of sharedGroups.values()) {
      let gx = groupSuns.reduce((acc, s) => acc + s.x, 0) / groupSuns.length;
      let gy = groupSuns.reduce((acc, s) => acc + s.y, 0) / groupSuns.length;

      let perpX = 0;
      let perpY = 1;
      if (groupSuns.length === 2) {
        const vx = groupSuns[1].x - groupSuns[0].x;
        const vy = groupSuns[1].y - groupSuns[0].y;
        const vLen = Math.hypot(vx, vy) || 1;
        perpX = -vy / vLen;
        perpY = vx / vLen;
      }

      // If barycenter collides with an unrelated collinear sun, nudge cleanly along perpendicular
      const collidingSun = rawSuns.find(s => Math.hypot(s.x - gx, s.y - gy) < 92);
      if (collidingSun) {
        gx += perpX * 116;
        gy += perpY * 116;
      }

      if (items.length === 1) {
        items[0].x = Math.round(gx);
        items[0].y = Math.round(gy);
      } else if (groupSuns.length === 2 || items.length <= 2) {
        const step = 122;
        items.forEach((pl, idx) => {
          const offset = (idx - (items.length - 1) / 2) * step;
          pl.x = Math.round(gx + perpX * offset);
          pl.y = Math.round(gy + perpY * offset);
        });
      } else {
        const ringR = 72;
        items.forEach((pl, idx) => {
          const a = -Math.PI / 2 + (idx * Math.PI * 2) / items.length;
          pl.x = Math.round(gx + ringR * Math.cos(a));
          pl.y = Math.round(gy + ringR * Math.sin(a));
        });
      }
    }

    // 2c. Deterministic separation pass (keeps suns fixed, prevents planet/caption overlap)
    const minPlanetDist = 136;
    const minSunPlanetDist = 122;
    for (let pass = 0; pass < 5; pass += 1) {
      for (let i = 0; i < planetRecords.length; i += 1) {
        for (let j = i + 1; j < planetRecords.length; j += 1) {
          const a = planetRecords[i];
          const b = planetRecords[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          if (dist < minPlanetDist) {
            const nx = dist > 0.5 ? dx / dist : 0;
            const ny = dist > 0.5 ? dy / dist : 1;
            const push = (minPlanetDist - dist) * 0.52;
            a.x -= nx * push;
            a.y -= ny * push;
            b.x += nx * push;
            b.y += ny * push;
          }
        }
        const p = planetRecords[i];
        for (const s of rawSuns) {
          const dx = p.x - s.x;
          const dy = p.y - s.y;
          const dist = Math.hypot(dx, dy);
          if (dist < minSunPlanetDist) {
            const nx = dist > 0.5 ? dx / dist : 0;
            const ny = dist > 0.5 ? dy / dist : -1;
            const push = minSunPlanetDist - dist;
            p.x += nx * push;
            p.y += ny * push;
          }
        }
      }
    }
    for (const pl of planetRecords) {
      pl.x = Math.round(pl.x);
      pl.y = Math.round(pl.y);
    }
  }

  // 3. Place companion moons on open outward arcs away from each planet's linked sun(s)
  for (const pl of planetRecords) {
    let sumVx = 0;
    let sumVy = 0;
    for (const s of pl.linkedSuns) {
      const dx = s.x - pl.x;
      const dy = s.y - pl.y;
      const len = Math.hypot(dx, dy) || 1;
      sumVx += dx / len;
      sumVy += dy / len;
    }
    let moonCenterAngle;
    if (S === 1) {
      moonCenterAngle = pl.baseAngle;
    } else if (Math.hypot(sumVx, sumVy) > 0.25) {
      moonCenterAngle = Math.atan2(-sumVy, -sumVx);
    } else {
      // Symmetrically flanked shared planet (e.g., center of binary stars): fan moons cleanly above/below
      moonCenterAngle = pl.y >= clusterCy ? Math.PI / 2 : -Math.PI / 2;
    }
    const moonSource = pl.sys.overviewMoons || [];
    const M = moonSource.length;
    const step = M > 1 ? Math.min(0.42, 1.9 / (M - 1)) : 0;
    pl.moons = moonSource.map((mNode, mIdx) => {
      const phi = moonCenterAngle + (mIdx - (M - 1) / 2) * step;
      return {
        node: mNode,
        ownerId: pl.node.id,
        x: Math.round(pl.x + pl.lunarR * Math.cos(phi)),
        y: Math.round(pl.y + pl.lunarR * Math.sin(phi)),
      };
    });
  }

  // 4. Normalize coordinates into a crisp auto-sized viewport bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y, padX, padY) => {
    minX = Math.min(minX, x - padX);
    maxX = Math.max(maxX, x + padX);
    minY = Math.min(minY, y - padY);
    maxY = Math.max(maxY, y + padY);
  };

  for (const s of rawSuns) {
    expand(s.x, s.y, Math.max(s.rx + 18, 108), Math.max(s.ry + 18, 72));
  }
  for (const pl of planetRecords) {
    expand(pl.x, pl.y, 102, 68);
    if (pl.moons.length > 0) expand(pl.x, pl.y, pl.lunarR + 20, pl.lunarR + 20);
    for (const mn of pl.moons) expand(mn.x, mn.y, 20, 20);
  }

  const pad = 28;
  const contentW = Math.ceil(maxX - minX + pad * 2);
  const contentH = Math.ceil(maxY - minY + pad * 2);
  const worldW = Math.max(780, contentW);
  const worldH = Math.max(500, contentH);
  const shiftX = Math.round((worldW - (maxX - minX)) / 2 - minX);
  const shiftY = Math.round((worldH - (maxY - minY)) / 2 - minY);

  const suns = rawSuns.map(s => ({
    ...s,
    x: s.x + shiftX,
    y: s.y + shiftY,
  }));
  const sunById = new Map(suns.map(s => [s.id, s]));

  const planets = planetRecords.map(pl => ({
    sessionId: pl.sessionId,
    node: pl.node,
    isCurrent: pl.isCurrent,
    companionCount: pl.companionCount,
    linkedSunIds: pl.linkedSunIds,
    linkedSunIdSet: pl.linkedSunIdSet,
    x: pl.x + shiftX,
    y: pl.y + shiftY,
    lunarR: pl.lunarR,
    moons: pl.moons.map(mn => ({
      ...mn,
      x: mn.x + shiftX,
      y: mn.y + shiftY,
    })),
  }));

  const arcs = [];
  for (const pl of planets) {
    pl.linkedSunIds.forEach((sunId, sIdx) => {
      const targetSun = sunById.get(sunId);
      if (!targetSun) return;
      const curveSign = pl.linkedSunIds.length > 1 ? (sIdx % 2 === 0 ? 1 : -1) : 1;
      arcs.push({
        id: `orb_sun_${pl.node.id}_${targetSun.id}`,
        sx: pl.x,
        sy: pl.y,
        tx: targetSun.x,
        ty: targetSun.y,
        fromRole: pl.node.role,
        fromState: pl.node.visualState,
        toRole: targetSun.node.role,
        toState: targetSun.node.visualState,
        role: pl.node.role,
        visualState: pl.node.visualState,
        isLive: Boolean(targetSun.node.isLive || targetSun.node.isContractSrc || pl.node.peer?.isTurnActive),
        ownerId: pl.node.id,
        sunId: targetSun.id,
        curveSign,
        tier: 'planet',
      });
    });
    for (const mn of pl.moons) {
      arcs.push({
        id: `orb_moon_${mn.node.id}`,
        sx: pl.x,
        sy: pl.y,
        tx: mn.x,
        ty: mn.y,
        fromRole: pl.node.role,
        fromState: pl.node.visualState,
        toRole: mn.node.role,
        toState: mn.node.visualState,
        role: mn.node.role,
        visualState: mn.node.visualState,
        isLive: Boolean(mn.node.isLive),
        ownerId: pl.node.id,
        sunId: '',
        curveSign: 1,
        tier: 'moon',
      });
    }
  }

  return {
    worldW,
    worldH,
    suns,
    planets,
    arcs,
  };
}

const SynapseConstellationStage = memo(function SynapseConstellationStage({
  t,
  model,
  activeId,
  hoveredId,
  lockedId,
  bindItemEvents,
  setLockedId,
  stageSize,
  focusedDomainId = '',
  onChangeFocusedDomainId,
  onOpenNode,
}) {
  const rawId = useId();
  const gradPrefix = useMemo(() => `dad-syn-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const shellRef = useRef(null);
  const worldRef = useRef(null);
  const onBlankClick = useCallback(() => setLockedId(''), [setLockedId]);
  const {
    mainNode,
    superviseNode,
    orderedSubsystems = [],
    primaryConvergedGroup,
    starfieldConvergedGroups = [],
    hasMultiSessionConvergence,
    triggers,
    sidechats,
    subagents,
    groups,
  } = model;

  const focusedSubsystem = useMemo(
    () => (hasMultiSessionConvergence && focusedDomainId
      ? orderedSubsystems.find(s => s.id === focusedDomainId) || null
      : null),
    [hasMultiSessionConvergence, focusedDomainId, orderedSubsystems],
  );

  useEffect(() => {
    if (focusedDomainId && (!hasMultiSessionConvergence || !focusedSubsystem)) {
      onChangeFocusedDomainId?.('');
    }
  }, [focusedDomainId, hasMultiSessionConvergence, focusedSubsystem, onChangeFocusedDomainId]);

  const activeStarGroups = hasMultiSessionConvergence
    ? (starfieldConvergedGroups.length > 0 ? starfieldConvergedGroups : [])
    : [];
  const showGalaxyOverview = Boolean(hasMultiSessionConvergence && activeStarGroups.length > 0 && !focusedSubsystem);

  // Multi-Star (多恒星) & Shared-Planet Gravitational Intersection Overview (Zero convergence collapsing!)
  const orbitalSystem = useMemo(() => {
    if (!showGalaxyOverview) return null;
    const layout = computeMultiStarOrbitalLayout(activeStarGroups, orderedSubsystems);
    if (!layout) return null;
    const planetByNodeId = new Map(layout.planets.map(p => [p.node.id, p]));
    const arcGeos = layout.arcs.map((arc) => {
      const bend = (arc.tier === 'planet' ? 0.11 : 0.08) * (arc.curveSign || 1);
      const cpx = Math.round((arc.sx + arc.tx) / 2 + (arc.sy - arc.ty) * bend);
      const cpy = Math.round((arc.sy + arc.ty) / 2 + (arc.tx - arc.sx) * (bend * 0.72));
      return { arc, d: `M ${arc.sx} ${arc.sy} Q ${cpx} ${cpy} ${arc.tx} ${arc.ty}` };
    });
    return { ...layout, planetByNodeId, arcGeos };
  }, [showGalaxyOverview, activeStarGroups, orderedSubsystems]);

  const worldW = orbitalSystem ? orbitalSystem.worldW : Math.max(420, stageSize.w || 580);
  const worldH = orbitalSystem
    ? orbitalSystem.worldH
    : Math.max(220, (stageSize.h || 292) - HUD_OVERLAY_SAFE_INSET);

  const { viewport, isPanning, zoomBy, resetView, bindCanvasHandlers } = useCanvasViewport({
    shellRef,
    worldRef,
    worldW,
    worldH,
    fitPadding: showGalaxyOverview ? 16 : 12,
    fitBottomInset: HUD_OVERLAY_SAFE_INSET,
    autoFitKey: `${showGalaxyOverview ? `galaxy:${activeStarGroups.length}` : `domain:${focusedSubsystem?.id || 'self'}`}:${worldW}x${worldH}:${orderedSubsystems.length}:${groups.length}`,
    resetOnKeyChange: true,
    suspendAutoFit: Boolean(hoveredId),
    onBlankClick,
  });

  // Single-Session Star Domain (either classic single-session OR drilled-in main session from Multi-Star Galaxy!)
  const singleDomainLayout = useMemo(() => {
    if (orbitalSystem) return null;
    const W = worldW;
    const H = worldH;
    const cx = Math.round(W * 0.5);
    const cy = Math.round(H * 0.5);
    const rx = Math.max(118, Math.min(254, Math.round(W * 0.36)));
    const ry = Math.max(84, Math.min(122, Math.round(H * 0.37)));

    const hubNode = focusedSubsystem ? focusedSubsystem.mainNode : mainNode;
    const domTriggers = focusedSubsystem ? focusedSubsystem.triggers : triggers;
    const domSides = focusedSubsystem ? focusedSubsystem.sidechats : sidechats;
    const domSubs = focusedSubsystem ? focusedSubsystem.subagents : subagents;
    const domSup = focusedSubsystem ? focusedSubsystem.superviseNode : superviseNode;
    const focusedConverged = focusedSubsystem
      ? activeStarGroups.filter(g => (
        Array.isArray(g.participantSessionIds) && g.participantSessionIds.includes(focusedSubsystem.id)
      ))
      : [];
    const domGroups = focusedSubsystem
      ? [
        ...(focusedConverged.length > 0 ? focusedConverged : (primaryConvergedGroup ? [primaryConvergedGroup] : [])),
        ...(focusedSubsystem.localGroups || []),
      ]
      : groups;

    const raw = [];
    domSides.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: -Math.PI / 2 + (i - (domSides.length - 1) / 2) * 0.4 }));
    domGroups.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: -Math.PI / 8 + (i - (domGroups.length - 1) / 2) * 0.38 }));
    raw.push({ node: domSup, dir: 'out', targetAngle: Math.PI / 4 });
    domSubs.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: Math.PI / 2 + (i - (domSubs.length - 1) / 2) * 0.44 }));
    domTriggers.forEach((n, i) => raw.push({ node: n, dir: 'in', targetAngle: Math.PI + (i - (domTriggers.length - 1) / 2) * 0.46 }));

    raw.sort((a, b) => a.targetAngle - b.targetAngle);

    const count = raw.length;
    const minGap = Math.min(0.48, (Math.PI * 2) / Math.max(4, count + 1));
    for (let pass = 0; pass < 4; pass += 1) {
      for (let i = 1; i < count; i += 1) {
        if (raw[i].targetAngle - raw[i - 1].targetAngle < minGap) {
          const mid = (raw[i].targetAngle + raw[i - 1].targetAngle) / 2;
          raw[i - 1].targetAngle = mid - minGap / 2;
          raw[i].targetAngle = mid + minGap / 2;
        }
      }
    }

    const satellites = raw.map((entry) => {
      const distFactor = entry.node.isLive ? 0.85 : 0.98;
      const x = Math.round(cx + rx * distFactor * Math.cos(entry.targetAngle));
      const y = Math.round(cy + ry * distFactor * Math.sin(entry.targetAngle));
      const sx = entry.dir === 'in' ? x : cx;
      const sy = entry.dir === 'in' ? y : cy;
      const tx = entry.dir === 'in' ? cx : x;
      const ty = entry.dir === 'in' ? cy : y;
      const cpx = Math.round((sx + tx) / 2 + (sy - ty) * 0.14);
      const cpy = Math.round((sy + ty) / 2 + (tx - sx) * 0.1);
      return { ...entry, x, y, sx, sy, tx, ty, arcD: `M ${sx} ${sy} Q ${cpx} ${cpy} ${tx} ${ty}` };
    });

    const satIdSet = new Set(satellites.map(s => s.node.id));
    const supPos = satellites.find(s => s.node.id === domSup.id) || null;
    const contractSrcSats = supPos ? satellites.filter(s => s.node.isContractSrc) : [];

    return { W, H, cx, cy, rx, ry, hubNode, domSup, satellites, satIdSet, supPos, contractSrcSats };
  }, [
    orbitalSystem,
    worldW,
    worldH,
    focusedSubsystem,
    mainNode,
    triggers,
    sidechats,
    subagents,
    superviseNode,
    activeStarGroups,
    primaryConvergedGroup,
    groups,
  ]);

  if (orbitalSystem) {
    const { suns, planets, arcs, planetByNodeId, arcGeos } = orbitalSystem;
    const explicitFocusId = lockedId || hoveredId || '';
    const focusedSun = explicitFocusId ? suns.find(s => s.id === explicitFocusId) || null : null;
    let focusedPlanet = null;
    if (explicitFocusId && !focusedSun) {
      focusedPlanet = planetByNodeId.get(explicitFocusId)
        || planets.find(p => p.moons.some(m => m.node.id === explicitFocusId))
        || null;
    }

    const isSunDim = (sun) => {
      if (focusedSun) return focusedSun.id !== sun.id;
      if (focusedPlanet) return !focusedPlanet.linkedSunIdSet.has(sun.id);
      return false;
    };
    const isPlanetDim = (pl) => {
      if (focusedSun) return !pl.linkedSunIdSet.has(focusedSun.id);
      if (focusedPlanet) return focusedPlanet.node.id !== pl.node.id;
      return false;
    };
    const isArcDim = (arc) => {
      if (focusedSun) {
        if (arc.tier === 'planet') return arc.sunId !== focusedSun.id;
        const ownerPl = planetByNodeId.get(arc.ownerId);
        return !ownerPl || !ownerPl.linkedSunIdSet.has(focusedSun.id);
      }
      if (focusedPlanet) return arc.ownerId !== focusedPlanet.node.id;
      return false;
    };

    return (
      <div
        ref={shellRef}
        className="dad-syn-stage dad-orch-pan-shell"
        data-sun-earth-moon="true"
        data-star-count={String(suns.length)}
        data-panning={String(isPanning)}
        {...bindCanvasHandlers}
      >
        <CanvasViewportToolbar
          t={t}
          scale={viewport.scale}
          onZoomOut={() => zoomBy(0.88)}
          onZoomIn={() => zoomBy(1.14)}
          onReset={resetView}
        />

        <div
          ref={worldRef}
          className="dad-orch-pan-world"
          style={{
            width: `${worldW}px`,
            height: `${worldH}px`,
            transform: formatViewportTransform(viewport),
          }}
        >
          <svg className="dad-syn-svg" viewBox={`0 0 ${worldW} ${worldH}`} preserveAspectRatio="none" aria-hidden="true">
            <defs>
              {arcs.map((arc, idx) => (
                <linearGradient
                  key={`grad_${arc.id}`}
                  id={`${gradPrefix}-sem-${idx}`}
                  x1={arc.sx}
                  y1={arc.sy}
                  x2={arc.tx}
                  y2={arc.ty}
                  gradientUnits="userSpaceOnUse"
                >
                  <stop
                    offset="0%"
                    data-role={arc.fromRole}
                    data-state={arc.fromState}
                    style={{ stopColor: 'var(--dad-item-color)' }}
                  />
                  <stop
                    offset="100%"
                    data-role={arc.toRole}
                    data-state={arc.toState}
                    style={{ stopColor: 'var(--dad-item-color)' }}
                  />
                </linearGradient>
              ))}
            </defs>

            {/* Solar-Planetary Main Orbit Rings (One per Converged Group Star!) */}
            {suns.map(sun => (
              <ellipse
                key={`sun_orbit_${sun.id}`}
                cx={sun.x}
                cy={sun.y}
                rx={sun.rx}
                ry={sun.ry}
                className="dad-syn-planet-orbit"
                data-dim={String(isSunDim(sun))}
              />
            ))}

            {/* Local Lunar Companion Orbit Rings around each Main Session Planet */}
            {planets.filter(p => p.moons.length > 0).map(p => (
              <circle
                key={`lunar_ring_${p.node.id}`}
                cx={p.x}
                cy={p.y}
                r={p.lunarR}
                className="dad-syn-lunar-ring"
                data-dim={String(isPlanetDim(p))}
              />
            ))}

            {/* Gravitational Arcs (Planet->Linked Suns & Planet->Moon) */}
            {arcGeos.map(({ arc, d }, idx) => {
              const arcDim = isArcDim(arc);
              const arcSpot = Boolean((focusedSun || focusedPlanet) && !arcDim && arc.tier === 'planet');
              const arcEnergized = Boolean(arc.isLive || arcSpot);
              return renderNeonTrackPath({
                key: arc.id,
                d,
                className: 'dad-syn-arc',
                filamentClassName: 'dad-syn-filament',
                role: arc.role,
                state: arc.visualState,
                trunk: arc.tier === 'planet',
                dashed: !arc.isLive && !arcSpot,
                animated: Boolean(arc.isLive || arcSpot),
                energized: arcEnergized,
                spotlight: arcSpot,
                dim: arcDim,
                extraProps: {
                  'data-tier': arc.tier,
                  'data-owner-planet': arc.ownerId,
                  'data-target-sun': arc.sunId || undefined,
                  style: { stroke: `url(#${gradPrefix}-sem-${idx})` },
                },
              });
            })}
          </svg>

          {/* Multiple Converged Group Stars (Zero collapsing: every multi-session converged group renders as its own Sun!) */}
          {suns.map((sun) => {
            const dim = isSunDim(sun);
            const spot = Boolean((focusedSun || focusedPlanet) && !dim);
            const sunEnergized = Boolean(sun.node.isLive || sun.node.isContractSrc || spot);
            return (
              <button
                key={sun.id}
                type="button"
                className="dad-syn-node"
                data-role={sun.node.role}
                data-state={sun.node.visualState}
                data-tier="sun"
                data-sun-id={sun.id}
                data-energized={sunEnergized ? 'true' : undefined}
                data-active={String(activeId === sun.id)}
                data-dim={String(dim)}
                data-spotlight={spot ? 'true' : undefined}
                style={{ left: `${sun.x}px`, top: `${sun.y}px` }}
                {...bindItemEvents(sun.node, onOpenNode)}
              >
                <span className="dad-syn-orb" data-sun="true">
                  <span className="dad-sdot" data-tone={sun.node.dotTone} />
                </span>
                <span className="dad-syn-caption">
                  <span className="dad-label dad-truncate" style={{ maxInlineSize: 168 }}>{sun.node.shortTitle}</span>
                  <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 168 }}>{sun.node.sub}</span>
                </span>
              </button>
            );
          })}

          {/* Participating Main Session Planets (Shared single-node intersection + Double-click enters dedicated Star Domain!) */}
          {planets.map((pl) => {
            const dim = isPlanetDim(pl);
            const spot = Boolean((focusedSun || focusedPlanet) && !dim);
            const planetEnergized = Boolean(pl.isCurrent || pl.node.peer?.isTurnActive || spot);
            const planetEvents = bindItemEvents(pl.node, () => {
              onChangeFocusedDomainId?.(pl.sessionId);
              setLockedId('');
            });
            return (
              <button
                key={pl.node.id}
                type="button"
                className="dad-syn-node"
                data-role={pl.node.role}
                data-state={pl.node.visualState}
                data-tier="planet"
                data-session-id={pl.sessionId}
                data-shared-stars={pl.linkedSunIds.length > 1 ? String(pl.linkedSunIds.length) : undefined}
                data-current-session={String(Boolean(pl.isCurrent))}
                data-energized={planetEnergized ? 'true' : undefined}
                data-active={String(activeId === pl.node.id)}
                data-dim={String(dim)}
                data-spotlight={spot ? 'true' : undefined}
                title={`${pl.node.title} · ${t('orchDoubleClickDomainHint')}`}
                style={{ left: `${pl.x}px`, top: `${pl.y}px` }}
                {...planetEvents}
              >
                <span className="dad-syn-orb" data-planet="true">
                  <span className="dad-sdot" data-tone={pl.node.dotTone} />
                </span>
                <span className="dad-syn-caption">
                  <span className="dad-row-nowrap" style={{ maxInlineSize: 168, gap: 4 }}>
                    <span className="dad-label dad-truncate">{pl.node.shortTitle}</span>
                    {pl.isCurrent && (
                      <span className="dad-syn-current-pill">{t('sessionPickerCurrentTag')}</span>
                    )}
                  </span>
                  <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 168 }}>
                    {pl.node.planetSub || pl.node.sub}
                  </span>
                </span>
              </button>
            );
          })}

          {/* Outward Semicircle Moons: Caption-Free Colored Dots & Rounded-Square Group Satellites */}
          {planets.flatMap(pl => pl.moons.map((mn) => {
            const dim = isPlanetDim(pl);
            const isGroupMoon = mn.node.role === 'collab';
            return (
              <button
                key={mn.node.id}
                type="button"
                className="dad-syn-node dad-syn-moon-dot"
                data-role={mn.node.role}
                data-state={mn.node.visualState}
                data-tier="moon"
                data-group-moon={isGroupMoon ? 'true' : undefined}
                data-energized={mn.node.isLive ? 'true' : undefined}
                data-active={String(activeId === mn.node.id)}
                data-dim={String(dim)}
                aria-label={mn.node.title}
                title={`${mn.node.title} · ${mn.node.sub}`}
                style={{ left: `${mn.x}px`, top: `${mn.y}px` }}
                {...bindItemEvents(mn.node, onOpenNode)}
              >
                <span
                  className="dad-syn-orb"
                  data-moon="true"
                  data-group-moon={isGroupMoon ? 'true' : undefined}
                >
                  <span className="dad-sdot" data-tone={mn.node.dotTone} />
                </span>
              </button>
            );
          }))}
        </div>
      </div>
    );
  }

  const { W, H, cx, cy, rx, ry, hubNode, satellites, satIdSet, supPos, contractSrcSats } = singleDomainLayout;
  const focusedSatellite = activeId !== hubNode.id && satIdSet.has(activeId);

  return (
    <div
      ref={shellRef}
      className="dad-syn-stage dad-orch-pan-shell"
      data-focused-domain={focusedSubsystem ? focusedSubsystem.id : undefined}
      data-panning={String(isPanning)}
      {...bindCanvasHandlers}
    >
      {hasMultiSessionConvergence && focusedSubsystem && (
        <button
          type="button"
          className="dad-syn-back-btn"
          onPointerDown={e => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onChangeFocusedDomainId?.('');
            setLockedId('');
          }}
        >
          {t('orchBackToGalaxyBtn')}
        </button>
      )}

      <CanvasViewportToolbar
        t={t}
        scale={viewport.scale}
        onZoomOut={() => zoomBy(0.88)}
        onZoomIn={() => zoomBy(1.14)}
        onReset={resetView}
      />

      <div
        ref={worldRef}
        className="dad-orch-pan-world"
        style={{
          width: `${W}px`,
          height: `${H}px`,
          transform: formatViewportTransform(viewport),
        }}
      >
        <svg className="dad-syn-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            {satellites.map(({ node, dir, sx, sy, tx, ty }, idx) => (
              <linearGradient
                key={`grad_${node.id}`}
                id={`${gradPrefix}-${idx}`}
                x1={sx}
                y1={sy}
                x2={tx}
                y2={ty}
                gradientUnits="userSpaceOnUse"
              >
                {dir === 'in' ? (
                  <>
                    <stop
                      offset="0%"
                      data-role={node.role}
                      data-state={node.visualState}
                      style={{ stopColor: 'var(--dad-item-color)' }}
                    />
                    <stop
                      offset="100%"
                      data-role={hubNode.role}
                      data-state={hubNode.visualState}
                      style={{ stopColor: 'var(--dad-item-color)' }}
                    />
                  </>
                ) : (
                  <>
                    <stop
                      offset="0%"
                      data-role={hubNode.role}
                      data-state={hubNode.visualState}
                      style={{ stopColor: 'var(--dad-item-color)' }}
                    />
                    <stop
                      offset="100%"
                      data-role={node.role}
                      data-state={node.visualState}
                      style={{ stopColor: 'var(--dad-item-color)' }}
                    />
                  </>
                )}
              </linearGradient>
            ))}
          </defs>

          <ellipse cx={cx} cy={cy} rx={Math.round(rx * 0.88)} ry={Math.round(ry * 0.88)} className="dad-syn-ring-guide" />

          {satellites.map(({ node, arcD }, idx) => {
            const dim = focusedSatellite && activeId !== node.id;
            const satEnergized = Boolean(node.isLive || node.isContractSrc || activeId === node.id);
            return renderNeonTrackPath({
              key: `arc_${node.id}`,
              d: arcD,
              className: 'dad-syn-arc',
              filamentClassName: 'dad-syn-filament',
              role: node.role,
              state: node.visualState,
              dashed: !node.isLive,
              animated: Boolean(node.isLive),
              energized: satEnergized,
              dim,
              extraProps: {
                style: { stroke: `url(#${gradPrefix}-${idx})` },
              },
            });
          })}

          {/* Optional contract link between source group and supervisor */}
          {supPos && contractSrcSats.map(grpSat => (
            <path
              key={`ctrk_${grpSat.node.id}`}
              d={`M ${grpSat.x} ${grpSat.y} L ${supPos.x} ${supPos.y}`}
              className="dad-syn-arc"
              data-role="collab"
              data-state="live"
              data-energized="true"
              data-dashed="true"
            />
          ))}
        </svg>

        {/* Central Breathing Hub: Focused or Current Main Session */}
        <button
          type="button"
          className="dad-syn-node"
          data-role={hubNode.role}
          data-state={hubNode.visualState}
          data-energized="true"
          data-current-session={String(Boolean(focusedSubsystem ? focusedSubsystem.isCurrent : true))}
          data-active={String(activeId === hubNode.id)}
          style={{ left: `${cx}px`, top: `${cy}px` }}
          {...bindItemEvents(hubNode, onOpenNode)}
        >
          <span className="dad-syn-orb" data-hub="true">
            <span className="dad-sdot" data-tone={hubNode.dotTone} />
          </span>
          <span className="dad-syn-caption">
            <span className="dad-row-nowrap" style={{ maxInlineSize: 168, gap: 4 }}>
              <span className="dad-label dad-truncate">{hubNode.shortTitle}</span>
              {focusedSubsystem?.isCurrent && (
                <span className="dad-syn-current-pill">{t('sessionPickerCurrentTag')}</span>
              )}
            </span>
            <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 168 }}>{hubNode.sub}</span>
          </span>
        </button>

        {/* Satellites (Full 2-line captions inside dedicated Star Domain!) */}
        {satellites.map(({ node, x, y }) => {
          const dim = focusedSatellite && activeId !== node.id;
          const isGroupSat = node.role === 'collab';
          const satEnergized = Boolean(node.isLive || node.isContractSrc || activeId === node.id);
          const satLabel = isGroupSat && !node.isConvergedHub
            ? `${t('orchUnitGroup')} · ${node.shortTitle}`
            : node.role === 'sidechat'
              ? `${t('orchUnitSidechat')} · ${node.shortTitle}`
              : node.shortTitle;
          return (
            <button
              key={node.id}
              type="button"
              className="dad-syn-node"
              data-role={node.role}
              data-state={node.visualState}
              data-energized={satEnergized ? 'true' : undefined}
              data-active={String(activeId === node.id)}
              data-dim={String(dim)}
              style={{ left: `${x}px`, top: `${y}px` }}
              {...bindItemEvents(node, onOpenNode)}
            >
              <span className="dad-syn-orb" data-group-sat={isGroupSat ? 'true' : undefined}>
                {!node.placeholder && <span className="dad-sdot" data-tone={node.dotTone} />}
              </span>
              <span className="dad-syn-caption">
                <span className="dad-meta dad-truncate" style={{ maxInlineSize: 146 }}>{satLabel}</span>
                <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 146 }}>{node.sub}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

export function NovelOrchestrationSurface({
  mode,
  t,
  busy,
  model,
  superviseState,
  initialFocusedDomainId = '',
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
  onOpenNode,
}) {
  const stageRef = useRef(null);
  const stageSize = useContainerMetrics(stageRef, 620, 256);
  const selection = useOrchSelection(model);
  const [focusedDomainId, setFocusedDomainId] = useState(initialFocusedDomainId || '');

  const canEnterDomainInHud = mode === 'synapse'
    && model.hasMultiSessionConvergence
    && !focusedDomainId;

  return (
    <div
      className="dad-orch-stage-wrap"
      data-orch-mode={mode}
      onClick={() => selection.setLockedId('')}
    >
      <div
        ref={stageRef}
        className="dad-orch-stage-body"
        data-aura={String(mode === 'metro')}
      >
        {mode === 'metro' && (
          <MetroLineageStage
            t={t}
            model={model}
            activeId={selection.activeId}
            hoveredId={selection.hoveredId}
            lockedId={selection.lockedId}
            bindItemEvents={selection.bindItemEvents}
            setLockedId={selection.setLockedId}
            onOpenNode={onOpenNode}
          />
        )}
        {mode === 'synapse' && (
          <SynapseConstellationStage
            t={t}
            model={model}
            activeId={selection.activeId}
            hoveredId={selection.hoveredId}
            lockedId={selection.lockedId}
            bindItemEvents={selection.bindItemEvents}
            setLockedId={selection.setLockedId}
            stageSize={stageSize}
            focusedDomainId={focusedDomainId}
            onChangeFocusedDomainId={setFocusedDomainId}
            onOpenNode={onOpenNode}
          />
        )}
      </div>

      <OrchHudBar
        t={t}
        busy={busy}
        selection={selection}
        superviseState={superviseState}
        onPatchPatrol={onPatchPatrol}
        onContinueDebate={onContinueDebate}
        onToggleSupervise={onToggleSupervise}
        onAuditNow={onAuditNow}
        onCancelPendingHandoff={onCancelPendingHandoff}
        onCopyActionText={onCopyActionText}
        onEnterDomain={canEnterDomainInHud ? sid => setFocusedDomainId(sid) : undefined}
        onOpenNode={onOpenNode}
      />
    </div>
  );
}
