import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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

export function useCanvasViewport({
  shellRef,
  worldW = 640,
  worldH = 320,
  minScale = CANVAS_MIN_SCALE,
  maxScale = CANVAS_MAX_SCALE,
  fitPadding = 12,
  autoFitKey = '',
  resetOnKeyChange = false,
  onBlankClick = null,
}) {
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const panRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const prevAutoFitKeyRef = useRef(autoFitKey);
  const suppressClickUntilRef = useRef(0);

  const fitView = useCallback(() => {
    const el = shellRef.current;
    if (!el) {
      setViewport({ x: 0, y: 0, scale: 1 });
      return;
    }
    const cw = el.clientWidth || worldW;
    const ch = el.clientHeight || worldH;
    const gw = Math.max(180, worldW);
    const gh = Math.max(140, worldH);
    const rawScale = Math.min(
      (cw - fitPadding * 2) / gw,
      (ch - fitPadding * 2) / gh,
    );
    const scale = Number(Math.min(1, Math.max(Math.max(minScale, 0.45), rawScale)).toFixed(3));
    const x = Math.round((cw - gw * scale) / 2);
    const y = Math.round((ch - gh * scale) / 2);
    setViewport({ x, y, scale });
  }, [shellRef, worldW, worldH, fitPadding, minScale]);

  useEffect(() => {
    if (resetOnKeyChange && prevAutoFitKeyRef.current !== autoFitKey) {
      prevAutoFitKeyRef.current = autoFitKey;
      userAdjustedRef.current = false;
    }
    if (!userAdjustedRef.current) {
      fitView();
    }
  }, [autoFitKey, resetOnKeyChange, fitView]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
      if (!userAdjustedRef.current) fitView();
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
      setViewport((prev) => {
        const factor = ev.deltaY < 0 ? 1.11 : 0.9;
        const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          x: Math.round(cx - (cx - prev.x) * ratio),
          y: Math.round(cy - (cy - prev.y) * ratio),
        };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [shellRef, minScale, maxScale]);

  const zoomBy = useCallback((factor) => {
    const el = shellRef.current;
    const cw = (el?.clientWidth || worldW) / 2;
    const ch = (el?.clientHeight || worldH) / 2;
    userAdjustedRef.current = true;
    setViewport((prev) => {
      const nextScale = Math.min(maxScale, Math.max(minScale, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: Math.round(cw - (cw - prev.x) * ratio),
        y: Math.round(ch - (ch - prev.y) * ratio),
      };
    });
  }, [shellRef, worldW, worldH, minScale, maxScale]);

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
      origX: viewport.x,
      origY: viewport.y,
      moved: false,
      captured: false,
    };
  }, [viewport.x, viewport.y]);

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
      setViewport(prev => ({
        ...prev,
        x: Math.round(p.origX + dx),
        y: Math.round(p.origY + dy),
      }));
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

/**
 * Produces a deterministic, cross-session-identical ordered list of participating main session units
 * whenever a multi-main-session converged group chat exists.
 */
export function resolveCanonicalSessionUnits({
  sessionId = '',
  mainInfo = null,
  triggerItems = [],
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

  const convergedGroup = groupItems.find(g => isGroupConverged(g, {
    peerMains,
    canonicalUnits: canonicalMainSessions,
  })) || null;

  const hasConvergence = Boolean(
    convergedGroup && (peerMains.length > 0 || canonicalMainSessions.length >= 2),
  );
  if (!hasConvergence) {
    return { hasConvergence: false, convergedGroup: null, units: [] };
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
    if (convergedGroup.sessionId) pushId(convergedGroup.sessionId);
    for (const pb of (convergedGroup.participantsBrief || [])) {
      if (pb?.linkedSessionId) pushId(pb.linkedSessionId);
    }
    for (const lid of (convergedGroup.linkedSessionIds || [])) {
      pushId(lid);
    }
    if (effectiveSessionId) pushId(effectiveSessionId);
    for (const pm of peerMains) pushId(pm?.id);
  }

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

  const selfReceipt = selfCanonical?.handoffReceipt
    || mainInfo?.handoffReceipt
    || (effectiveSessionId && convergedGroup.handoffReceipts?.[effectiveSessionId]
      ? { ...convergedGroup.handoffReceipts[effectiveSessionId], debateId: convergedGroup.id }
      : null);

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
    linkedDebateIds: selfCanonical?.linkedDebateIds?.length ? selfCanonical.linkedDebateIds : [convergedGroup.id],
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

  const units = [];
  for (const sid of orderedIds) {
    if (selfUnit && sid === selfUnit.id) {
      units.push(selfUnit);
      continue;
    }
    const src = canonicalLookup.get(sid) || peerLookup.get(sid);
    if (!src) continue;
    const fallbackReceipt = src.handoffReceipt
      || (convergedGroup.handoffReceipts?.[sid]
        ? { ...convergedGroup.handoffReceipts[sid], debateId: convergedGroup.id }
        : null);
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
      linkedDebateIds: src.linkedDebateIds?.length ? src.linkedDebateIds : [convergedGroup.id],
      handoffReceipt: fallbackReceipt,
      triggers: (src.companions?.triggers || []).map(normalizeTriggerEntry),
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
    visualState: gPaused ? 'warn' : (gLive || isContractSrc || isConvergedHub ? 'live' : 'muted'),
    badgeLabel,
    tone: gLive ? 'live' : gPaused ? 'warn' : (isContractSrc || isConvergedHub) ? 'accent' : 'idle',
    dotTone: gLive ? 'pass' : gPaused ? 'warn' : (isContractSrc || isConvergedHub) ? 'accent' : 'idle',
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

  const rawGroups = groupItems.slice(0, 8).map(g => buildGroupUnitNode(g, {
    t,
    idPrefix: 'group',
    activeCollabId,
    contractSourceId,
    canonicalUnits: canonical.units,
    peerMains,
    isPeer: false,
  }));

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
  const groupPart = partitionUnitHistory(rawGroups, {
    activeOnly,
    maxDone: maxDonePerKind,
    unitLabel: t('orchUnitGroup'),
    archiveKey: 'group',
    role: 'collab',
    t,
  });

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

  const primaryConvergedGroup = groupPart.visible.find(g => g.isConvergedHub)
    || rawGroups.find(g => g.isConvergedHub)
    || null;
  const localSingleGroups = groupPart.visible.filter(g => !g.isConvergedHub);
  const convergedGroups = groupPart.visible.filter(g => g.isConvergedHub);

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
  for (const list of [triggers, sidePart.visible, subPart.visible, groupPart.visible, rawTriggers, rawSidechats, rawSubagents, rawGroups]) {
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
    convergedGroups: convergedGroups.length > 0 ? convergedGroups : (primaryConvergedGroup ? [primaryConvergedGroup] : []),
    localSingleGroups,
    hasMultiSessionConvergence,
    triggers,
    rawTriggers,
    sidechats: sidePart.visible,
    rawSidechats,
    subagents: subPart.visible,
    rawSubagents,
    groups: groupPart.visible,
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

  useEffect(() => {
    if (lockedId && !model.byId.has(lockedId)) {
      setLockedId('');
      setArchiveIdx(0);
    }
  }, [lockedId, model.byId]);

  const activeId = lockedId || hoveredId || 'main:hub';
  const rawActiveNode = model.byId.get(activeId) || model.mainNode;
  const isLocked = Boolean(lockedId && model.byId.has(lockedId));

  const bindItemEvents = (node, onDoubleOpen) => ({
    onMouseEnter: () => {
      if (!lockedId) setHoveredId(node.id);
    },
    onMouseLeave: () => {
      if (!lockedId) setHoveredId(prev => (prev === node.id ? '' : prev));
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
        const picked = (lockedId === node.id && node.archivedItems[archiveIdx])
          ? node.archivedItems[archiveIdx]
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
  });

  return {
    activeId,
    rawActiveNode,
    isLocked,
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

/**
 * Pure-vector crisp pan & zoom frame for SVG maps:
 * Sizes the SVG directly in physical CSS pixels (`worldW * scale` × `worldH * scale`)
 * and applies integer-pixel `translate(x, y)` WITHOUT CSS `scale()` so strokes & text
 * rasterize natively at 100% sharpness at any zoom level.
 */
function PanZoomSvgFrame({ t, worldW, worldH, autoFitKey, onBlankClick, children }) {
  const shellRef = useRef(null);
  const { viewport, isPanning, zoomBy, resetView, bindCanvasHandlers } = useCanvasViewport({
    shellRef,
    worldW,
    worldH,
    fitPadding: 12,
    autoFitKey,
    onBlankClick,
  });

  const scaledW = Math.max(64, Math.round(worldW * viewport.scale));
  const scaledH = Math.max(48, Math.round(worldH * viewport.scale));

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
        className="dad-orch-pan-world"
        style={{
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          transform: `translate(${Math.round(viewport.x)}px, ${Math.round(viewport.y)}px)`,
        }}
      >
        {children}
      </div>
    </div>
  );
}

function MetroLineageStage({ t, model, selection, onOpenNode }) {
  const { activeId, bindItemEvents, setLockedId } = selection;
  const {
    mainNode,
    superviseNode,
    orderedSubsystems = [],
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
  // - Converged Multi-Session Group Chats (`convergedGroups`) sit AFTER `◆ 独立执行督导`
  const corridors = hasMultiSessionConvergence
    ? orderedSubsystems.map(sys => ({
      id: sys.id,
      isCurrent: sys.isCurrent,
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
      mainNode,
      triggers,
      upperBranches: sidechats,
      subagents,
      localGroups: localSingleGroups,
      superviseNode,
    }];

  const downstreamGroups = hasMultiSessionConvergence ? convergedGroups : [];
  const hasDownstreamHub = downstreamGroups.length > 0;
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

  const firstTrunkY = laidCorridors[0]?.trunkY || 110;
  const lastTrunkY = laidCorridors[laidCorridors.length - 1]?.trunkY || firstTrunkY;
  const midHubY = Math.round((firstTrunkY + lastTrunkY) / 2);

  const groupPitch = 92;
  const groupStartTop = Math.max(
    68,
    Math.round(midHubY - ((Math.max(1, downstreamGroups.length) - 1) * groupPitch) / 2),
  );
  const groupMaxBottom = hasDownstreamHub
    ? Math.round(groupStartTop + (downstreamGroups.length - 1) * groupPitch + 48)
    : 0;
  const svgH = Math.max(244, cursorY - corridorGap + 30, groupMaxBottom + 18);

  const feederDotX = 176;
  const stubStartX = 204;
  const mergeX = 234;
  const mainX = 352;
  const forkStartX = 468;
  const upperBaseX = 528;
  const subMidX = 576;
  const subZoneEndX = 716;

  const capW = 164;
  const capH = 30;
  const yardIn = hasAnyLocalGroups ? 728 : subZoneEndX;
  const yardCx = hasAnyLocalGroups ? 838 : subZoneEndX;
  const yardOut = hasAnyLocalGroups ? 948 : subZoneEndX;
  const supX = hasAnyLocalGroups ? 1018 : 776;
  const hubX = hasAnyLocalGroups ? 1196 : 956;
  const worldW = hasAnyLocalGroups
    ? (hasDownstreamHub ? 1316 : 1106)
    : (hasDownstreamHub ? 1076 : 868);

  return (
    <PanZoomSvgFrame
      t={t}
      worldW={worldW}
      worldH={svgH}
      autoFitKey={`metro:${laidCorridors.length}:${Number(hasAnyLocalGroups)}:${downstreamGroups.length}:${svgH}`}
      onBlankClick={() => setLockedId('')}
    >
      <svg
        className="dad-metro-svg"
        data-multi-trunk={String(hasMultiSessionConvergence)}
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
          <text x={hubX} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneConverge')}</text>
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
              x2={supX + 42}
              y2={sepY}
              className="dad-metro-lane-sep"
            />
          );
        })}

        {/* Per-Corridor Tracks (Feeders -> Main Trunk -> Sidechat/Subagent Forks -> Local Group Council Island -> Supervisor Gate) */}
        {laidCorridors.map((cor, corIdx) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const hasFeeders = cor.triggers.length > 0;
          const feederStartTop = trunkY - ((cor.triggers.length - 1) * feederPitch) / 2;
          const trunkStartX = hasFeeders ? mergeX : stubStartX;
          const localCount = cor.localGroups.length;
          const capX = Math.round(yardCx - capW / 2);
          const busX = supX + 58 + (corIdx % 4) * 5;

          return (
            <g key={`cor_tracks_${cor.id}`}>
              {/* Left Feeder Tracks starting from feederDotX (text sits cleanly on the left with zero line overlap) */}
              {cor.triggers.map((node, idx) => {
                const fy = Math.round(feederStartTop + idx * feederPitch);
                const dy = Math.abs(trunkY - fy);
                const diag = Math.min(dy, 42);
                const pts = dy < 2
                  ? [[feederDotX, fy], [mergeX, trunkY]]
                  : [[feederDotX, fy], [mergeX - diag - 8, fy], [mergeX - 8, trunkY], [mergeX, trunkY]];
                return (
                  <path
                    key={`ftrk_${node.id}`}
                    d={roundedMetroPolyline(pts, 10)}
                    className="dad-metro-track"
                    data-role={node.role}
                    data-state={node.visualState}
                    data-dashed={String(Boolean(node.placeholder || (!node.isLive && (node.kind === 'patrol' || node.kind === 'peer-patrol'))))}
                    data-animated={String(Boolean(node.isLive))}
                  />
                );
              })}

              {/* Upper 45° Fork Tracks (Sidechats ONLY — terminates AT station dot so zero line crosses text!) */}
              {cor.upperBranches.map((ub, idx) => {
                const sy = trunkY - 52 - idx * branchPitch;
                const fStart = forkStartX + idx * 14;
                const uStopX = upperBaseX + idx * 14;
                const pts = [[fStart, trunkY], [fStart + 8, trunkY], [uStopX - 10, sy], [uStopX, sy]];
                return (
                  <path
                    key={`ubtrk_${ub.id}`}
                    d={roundedMetroPolyline(pts, 10)}
                    className="dad-metro-track"
                    data-role={ub.role}
                    data-state={ub.visualState}
                    data-dashed={String(ub.kind === 'sidechat' && !ub.isLive)}
                    data-animated={String(Boolean(ub.isLive))}
                  />
                );
              })}

              {/* Subagent Option B: Independent Parallel Nested Trapezoid Loops with Station Dot at Exact Center */}
              {cor.subagents.map((sub, idx) => {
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
                const isArch = sub.kind === 'archive';
                return (
                  <g
                    key={`subtrk_${sub.id}`}
                    data-sub-loop="trapezoid"
                    data-left-x={leftCornerX}
                    data-mid-x={subMidX}
                    data-right-x={rightCornerX}
                  >
                    <path
                      d={roundedMetroPolyline(outPts, 10)}
                      className="dad-metro-track"
                      data-role={sub.role}
                      data-state={sub.visualState}
                      data-dashed={String(isArch)}
                      data-animated={String(Boolean(sub.isLive))}
                    />
                    <path
                      d={roundedMetroPolyline(retPts, 10)}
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
                  <path
                    d={`M ${trunkStartX} ${trunkY} L ${yardIn} ${trunkY}`}
                    className="dad-metro-track"
                    data-trunk="true"
                    data-role={cMain.role}
                    data-state={cMain.visualState}
                    data-dashed={String(!cMain.isLive && cMain.visualState === 'muted')}
                    data-animated={String(Boolean(cMain.peer?.isTurnActive || (cMain.isCurrentSession && cMain.isLive)))}
                  />
                  {cor.localGroups.map((grp, gIdx) => {
                    const gy = Math.round(trunkY + (gIdx - (localCount - 1) / 2) * localGroupPitch);
                    const dy = Math.abs(gy - trunkY);
                    const inPts = dy < 2
                      ? [[yardIn, trunkY], [capX, gy]]
                      : [[yardIn, trunkY], [yardIn + 20, gy], [capX, gy]];
                    const outPts = dy < 2
                      ? [[capX + capW, gy], [yardOut, trunkY]]
                      : [[capX + capW, gy], [yardOut - 20, gy], [yardOut, trunkY]];
                    return (
                      <g key={`lgtrk_${grp.id}`}>
                        <path
                          d={roundedMetroPolyline(inPts, 8)}
                          className="dad-metro-track"
                          data-role="collab"
                          data-state={grp.visualState}
                          data-dashed={String(Boolean(grp.isCompleted || grp.kind === 'archive'))}
                          data-animated={String(Boolean(grp.isLive))}
                        />
                        <path
                          d={roundedMetroPolyline(outPts, 8)}
                          className="dad-metro-track"
                          data-role="collab"
                          data-state={grp.visualState}
                          data-dashed={String(Boolean(grp.isCompleted || grp.kind === 'archive'))}
                          data-animated={String(Boolean(grp.isLive))}
                        />
                      </g>
                    );
                  })}
                  <path
                    d={`M ${yardOut} ${trunkY} L ${supX - 13} ${trunkY}`}
                    className="dad-metro-track"
                    data-trunk="true"
                    data-role={cMain.role}
                    data-state={cMain.visualState}
                    data-dashed={String(!cMain.isLive && cMain.visualState === 'muted')}
                    data-animated={String(Boolean(cMain.peer?.isTurnActive || (cMain.isCurrentSession && cMain.isLive)))}
                  />
                </>
              ) : (
                <path
                  d={`M ${trunkStartX} ${trunkY} L ${supX - 13} ${trunkY}`}
                  className="dad-metro-track"
                  data-trunk="true"
                  data-role={cMain.role}
                  data-state={cMain.visualState}
                  data-dashed={String(!cMain.isLive && cMain.visualState === 'muted')}
                  data-animated={String(Boolean(cMain.peer?.isTurnActive || (cMain.isCurrentSession && cMain.isLive)))}
                />
              )}

              {/* Post-Supervisor Collector Bus -> Horizontal Entry into Downstream Group Hub (Zero pill/text intersection!) */}
              {!hasDownstreamHub ? (
                <path
                  d={`M ${supX + 13} ${trunkY} L ${supX + 76} ${trunkY}`}
                  className="dad-metro-track"
                  data-role={cSup.role}
                  data-state={cSup.visualState}
                  data-dashed={String(!cSup.isLive)}
                  data-animated={String(Boolean(cSup.isLive && cMain.isLive))}
                />
              ) : (
                downstreamGroups.map((grp, gIdx) => {
                  const gy = Math.round(groupStartTop + gIdx * groupPitch);
                  const dy = Math.abs(gy - trunkY);
                  const hubPortX = grp.isConvergedHub ? hubX - 15 : hubX - 9;
                  const pts = dy < 2
                    ? [[supX + 13, trunkY], [hubPortX, gy]]
                    : [[supX + 13, trunkY], [busX, trunkY], [busX, gy], [hubPortX, gy]];
                  return (
                    <path
                      key={`conv_${cor.id}_${grp.id}`}
                      d={roundedMetroPolyline(pts, 12)}
                      className="dad-metro-track"
                      data-trunk={grp.isConvergedHub ? 'true' : undefined}
                      data-role={grp.isConvergedHub ? 'collab' : cSup.role}
                      data-state={grp.isConvergedHub ? grp.visualState : cMain.visualState}
                      data-dashed={String(!cMain.isLive && !grp.isLive)}
                      data-animated={String(Boolean(grp.isLive || cMain.peer?.isTurnActive))}
                    />
                  );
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
        {laidCorridors.map((cor) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const feederStartTop = trunkY - ((cor.triggers.length - 1) * feederPitch) / 2;
          const currentSuffix = hasMultiSessionConvergence && cor.isCurrent
            ? ` · ${t('sessionPickerCurrentTag')}`
            : '';
          const mainLabel = `${truncateChars(cMain.shortTitle, 22)}${currentSuffix}`;
          const mainPillW = Math.min(252, Math.max(114, mainLabel.length * 10.2 + 20));
          const localCount = cor.localGroups.length;
          const capX = Math.round(yardCx - capW / 2);

          return (
            <g key={`cor_stops_${cor.id}`}>
              {/* Feeder Stations (Bot / Patrol): Text placed to LEFT of ring so track never passes through text */}
              {cor.triggers.map((node, idx) => {
                const fy = Math.round(feederStartTop + idx * feederPitch);
                return (
                  <g
                    key={node.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-role={node.role}
                    data-state={node.visualState}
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
                );
              })}

              {/* Upper Branch Stations (Sidechats ONLY: `↖` circular terminal station, pure text on right) */}
              {cor.upperBranches.map((ub, idx) => {
                const sy = trunkY - 52 - idx * branchPitch;
                const uStopX = upperBaseX + idx * 14;
                return (
                  <g
                    key={ub.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-kind="sidechat-fork"
                    data-role={ub.role}
                    data-state={ub.visualState}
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
                );
              })}

              {/* Subagent Lower Stations (Option B: Centered at subMidX, title above dot, status below dot) */}
              {cor.subagents.map((sub, idx) => {
                const subY = trunkY + 54 + idx * subPitch;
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
                data-role={cMain.role}
                data-state={cMain.visualState}
                data-current-session={String(Boolean(cor.isCurrent))}
                data-active={String(activeId === cMain.id)}
                {...bindItemEvents(cMain, onOpenNode)}
              >
                <rect
                  x={Math.round(mainX - mainPillW / 2)}
                  y={trunkY - 33}
                  width={mainPillW}
                  height="20"
                  rx="10"
                  className="dad-metro-hub-pill"
                />
                {(cMain.isLive && (cMain.peer?.isTurnActive || cMain.visualState === 'live')) && (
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
              {cor.localGroups.map((grp, gIdx) => {
                const gy = Math.round(trunkY + (gIdx - (localCount - 1) / 2) * localGroupPitch);
                const isDashed = Boolean(grp.isCompleted || grp.kind === 'archive');
                const tagLabel = grp.kind === 'archive' ? t('orchDoneTag') : t('orchUnitGroup');
                return (
                  <g
                    key={grp.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-kind="local-group"
                    data-role="collab"
                    data-state={grp.visualState}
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

        {/* Downstream Group Convergence Hub(s) — Positioned AFTER Supervisor Gates (`hubX > supX`) */}
        {downstreamGroups.map((grp, gIdx) => {
          const gy = Math.round(groupStartTop + gIdx * groupPitch);
          const grpTitle = truncateChars(`⇄ ${grp.shortTitle}`, 18);
          const grpPillW = Math.min(212, Math.max(106, grpTitle.length * 10.2 + 18));
          return (
            <g
              key={grp.id}
              role="button"
              tabIndex={0}
              className="dad-metro-stop"
              data-kind="converged-hub"
              data-role={grp.role}
              data-state={grp.visualState}
              data-converged={String(Boolean(grp.isConvergedHub))}
              data-active={String(activeId === grp.id)}
              {...bindItemEvents(grp, onOpenNode)}
            >
              <rect
                x={Math.round(hubX - grpPillW / 2)}
                y={gy - 36}
                width={grpPillW}
                height="20"
                rx="10"
                className="dad-metro-hub-pill"
              />
              {grp.isConvergedHub && (
                <circle cx={hubX} cy={gy} r="14.5" className="dad-metro-interchange-outer" />
              )}
              {grp.isLive && <circle cx={hubX} cy={gy} r="12" className="dad-metro-halo" />}
              <circle cx={hubX} cy={gy} r={grp.isConvergedHub ? '9' : '6.8'} className="dad-metro-ring" />
              <circle cx={hubX} cy={gy} r="3.6" className="dad-metro-core" />
              <text
                x={hubX}
                y={gy - 22}
                textAnchor="middle"
                className="dad-metro-title"
                data-pill-text="true"
                data-accent-text={String(Boolean(grp.isLive || grp.isConvergedHub || grp.visualState === 'warn'))}
                data-muted={String(Boolean(grp.isCompleted && !grp.isConvergedHub))}
              >
                {grpTitle}
              </text>
              <text x={hubX} y={gy + 27} textAnchor="middle" className="dad-metro-sub">
                {truncateChars(grp.sub, 22)}
              </text>
            </g>
          );
        })}
      </svg>
    </PanZoomSvgFrame>
  );
}

function SynapseConstellationStage({
  t,
  model,
  selection,
  stageSize,
  focusedDomainId = '',
  onChangeFocusedDomainId,
  onOpenNode,
}) {
  const rawId = useId();
  const gradPrefix = useMemo(() => `dad-syn-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const shellRef = useRef(null);
  const { activeId, bindItemEvents, setLockedId } = selection;
  const {
    mainNode,
    superviseNode,
    orderedSubsystems = [],
    primaryConvergedGroup,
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

  const showGalaxyOverview = Boolean(hasMultiSessionConvergence && primaryConvergedGroup && !focusedSubsystem);
  const worldW = showGalaxyOverview ? 780 : Math.max(420, stageSize.w || 580);
  const worldH = showGalaxyOverview ? 500 : Math.max(276, stageSize.h || 292);

  const { viewport, isPanning, zoomBy, resetView, bindCanvasHandlers } = useCanvasViewport({
    shellRef,
    worldW,
    worldH,
    fitPadding: showGalaxyOverview ? 16 : 12,
    autoFitKey: `${showGalaxyOverview ? 'galaxy' : `domain:${focusedSubsystem?.id || 'self'}`}:${worldW}x${worldH}:${orderedSubsystems.length}:${groups.length}`,
    resetOnKeyChange: true,
    onBlankClick: () => setLockedId(''),
  });

  // Sun-Earth-Moon (日·地·月) Total Star Domain Overview (caption-free moons + companion count badge!)
  const orbitalSystem = useMemo(() => {
    if (!showGalaxyOverview || !primaryConvergedGroup) return null;
    const cx = Math.round(worldW * 0.5);
    const cy = Math.round(worldH * 0.5);

    const K = orderedSubsystems.length;
    const Rx = Math.min(256, 152 + K * 18);
    const Ry = Math.min(162, 106 + K * 12);
    const lunarR = K >= 4 ? 46 : 52;

    const planets = orderedSubsystems.map((sys, idx) => {
      // Deterministic canonical angle for every session so all participating windows match 100%
      const theta = Math.PI / 2 + (idx * Math.PI * 2) / K;
      const px = Math.round(cx + Rx * Math.cos(theta));
      const py = Math.round(cy + Ry * Math.sin(theta));
      const moonSource = sys.overviewMoons || [];
      const M = moonSource.length;
      const step = M > 1 ? Math.min(0.42, 1.9 / (M - 1)) : 0;
      const moons = moonSource.map((mNode, mIdx) => {
        const phi = theta + (mIdx - (M - 1) / 2) * step;
        const mx = Math.round(px + lunarR * Math.cos(phi));
        const my = Math.round(py + lunarR * Math.sin(phi));
        return {
          node: mNode,
          ownerId: sys.mainNode.id,
          x: mx,
          y: my,
        };
      });
      return {
        sessionId: sys.id,
        node: sys.mainNode,
        isCurrent: sys.isCurrent,
        companionCount: sys.companionCount,
        x: px,
        y: py,
        lunarR,
        moons,
      };
    });

    const arcs = [];
    for (const pl of planets) {
      arcs.push({
        id: `orb_sun_${pl.node.id}`,
        sx: pl.x,
        sy: pl.y,
        tx: cx,
        ty: cy,
        fromRole: pl.node.role,
        fromState: pl.node.visualState,
        toRole: primaryConvergedGroup.role,
        toState: primaryConvergedGroup.visualState,
        role: pl.node.role,
        visualState: pl.node.visualState,
        isLive: Boolean(pl.node.isLive || primaryConvergedGroup.isLive),
        ownerId: pl.node.id,
        tier: 'planet',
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
          tier: 'moon',
        });
      }
    }

    return {
      sun: primaryConvergedGroup,
      cx,
      cy,
      Rx,
      Ry,
      planets,
      arcs,
    };
  }, [showGalaxyOverview, primaryConvergedGroup, worldW, worldH, orderedSubsystems]);

  // Single-Session Star Domain (either classic single-session OR drilled-in main session from Galaxy!)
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
    const domGroups = focusedSubsystem
      ? [...(primaryConvergedGroup ? [primaryConvergedGroup] : []), ...(focusedSubsystem.localGroups || [])]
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
      return { ...entry, x, y };
    });

    return { W, H, cx, cy, rx, ry, hubNode, domSup, satellites };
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
    primaryConvergedGroup,
    groups,
  ]);

  if (orbitalSystem) {
    const { sun, cx, cy, Rx, Ry, planets, arcs } = orbitalSystem;
    let focusedSubsystemId = '';
    if (activeId && activeId !== sun.id) {
      const directPlanet = planets.find(p => p.node.id === activeId);
      if (directPlanet) {
        focusedSubsystemId = directPlanet.node.id;
      } else {
        const ownerPlanet = planets.find(p => p.moons.some(m => m.node.id === activeId));
        if (ownerPlanet) focusedSubsystemId = ownerPlanet.node.id;
      }
    }

    return (
      <div
        ref={shellRef}
        className="dad-syn-stage dad-orch-pan-shell"
        data-sun-earth-moon="true"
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
          className="dad-orch-pan-world"
          style={{
            width: `${worldW}px`,
            height: `${worldH}px`,
            transform: `translate(${Math.round(viewport.x)}px, ${Math.round(viewport.y)}px) scale(${viewport.scale})`,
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

            {/* Solar-Planetary Main Orbit Ring */}
            <ellipse cx={cx} cy={cy} rx={Rx} ry={Ry} className="dad-syn-planet-orbit" />

            {/* Local Lunar Companion Orbit Rings around each Main Session Planet */}
            {planets.filter(p => p.moons.length > 0).map(p => (
              <circle
                key={`lunar_ring_${p.node.id}`}
                cx={p.x}
                cy={p.y}
                r={p.lunarR}
                className="dad-syn-lunar-ring"
              />
            ))}

            {/* Gravitational Arcs (Planet->Sun & Planet->Moon) */}
            {arcs.map((arc, idx) => {
              const cpx = Math.round((arc.sx + arc.tx) / 2 + (arc.sy - arc.ty) * (arc.tier === 'planet' ? 0.12 : 0.08));
              const cpy = Math.round((arc.sy + arc.ty) / 2 + (arc.tx - arc.sx) * (arc.tier === 'planet' ? 0.08 : 0.06));
              const dim = Boolean(focusedSubsystemId && arc.ownerId !== focusedSubsystemId);
              return (
                <path
                  key={arc.id}
                  d={`M ${arc.sx} ${arc.sy} Q ${cpx} ${cpy} ${arc.tx} ${arc.ty}`}
                  className="dad-syn-arc"
                  data-role={arc.role}
                  data-state={arc.visualState}
                  data-dashed={String(!arc.isLive)}
                  data-animated={String(Boolean(arc.isLive))}
                  data-dim={String(dim)}
                  style={{ stroke: `url(#${gradPrefix}-sem-${idx})` }}
                />
              );
            })}
          </svg>

          {/* Center Sun: Converged Multi-Session Group Chat */}
          <button
            type="button"
            className="dad-syn-node"
            data-role={sun.role}
            data-state={sun.visualState}
            data-tier="sun"
            data-active={String(activeId === sun.id)}
            style={{ left: `${cx}px`, top: `${cy}px` }}
            {...bindItemEvents(sun, onOpenNode)}
          >
            <span className="dad-syn-orb" data-sun="true">
              <span className="dad-sdot" data-tone={sun.dotTone} />
            </span>
            <span className="dad-syn-caption">
              <span className="dad-label dad-truncate" style={{ maxInlineSize: 168 }}>{sun.shortTitle}</span>
              <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 168 }}>{sun.sub}</span>
            </span>
          </button>

          {/* Orbiting Planets: Participating Main Sessions (Double-click enters dedicated Star Domain!) */}
          {planets.map((pl) => {
            const dim = Boolean(focusedSubsystemId && focusedSubsystemId !== pl.node.id);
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
                data-current-session={String(Boolean(pl.isCurrent))}
                data-active={String(activeId === pl.node.id)}
                data-dim={String(dim)}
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
            const dim = Boolean(focusedSubsystemId && focusedSubsystemId !== pl.node.id);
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

  const { W, H, cx, cy, rx, ry, hubNode, domSup, satellites } = singleDomainLayout;
  const focusedSatellite = activeId !== hubNode.id && satellites.some(s => s.node.id === activeId);
  const supPos = satellites.find(s => s.node.id === domSup.id);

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
        className="dad-orch-pan-world"
        style={{
          width: `${W}px`,
          height: `${H}px`,
          transform: `translate(${Math.round(viewport.x)}px, ${Math.round(viewport.y)}px) scale(${viewport.scale})`,
        }}
      >
        <svg className="dad-syn-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            {satellites.map(({ node, dir, x, y }, idx) => {
              const sx = dir === 'in' ? x : cx;
              const sy = dir === 'in' ? y : cy;
              const tx = dir === 'in' ? cx : x;
              const ty = dir === 'in' ? cy : y;
              return (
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
              );
            })}
          </defs>

          <ellipse cx={cx} cy={cy} rx={Math.round(rx * 0.88)} ry={Math.round(ry * 0.88)} className="dad-syn-ring-guide" />

          {satellites.map(({ node, dir, x, y }, idx) => {
            const sx = dir === 'in' ? x : cx;
            const sy = dir === 'in' ? y : cy;
            const tx = dir === 'in' ? cx : x;
            const ty = dir === 'in' ? cy : y;
            const cpx = Math.round((sx + tx) / 2 + (sy - ty) * 0.14);
            const cpy = Math.round((sy + ty) / 2 + (tx - sx) * 0.1);
            const dim = focusedSatellite && activeId !== node.id;
            return (
              <path
                key={`arc_${node.id}`}
                d={`M ${sx} ${sy} Q ${cpx} ${cpy} ${tx} ${ty}`}
                className="dad-syn-arc"
                data-role={node.role}
                data-state={node.visualState}
                data-dashed={String(!node.isLive)}
                data-animated={String(Boolean(node.isLive))}
                data-dim={String(dim)}
                style={{ stroke: `url(#${gradPrefix}-${idx})` }}
              />
            );
          })}

          {/* Optional contract link between source group and supervisor */}
          {supPos && satellites.filter(s => s.node.isContractSrc).map(grpSat => (
            <path
              key={`ctrk_${grpSat.node.id}`}
              d={`M ${grpSat.x} ${grpSat.y} L ${supPos.x} ${supPos.y}`}
              className="dad-syn-arc"
              data-role="collab"
              data-state="live"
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
}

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
            selection={selection}
            onOpenNode={onOpenNode}
          />
        )}
        {mode === 'synapse' && (
          <SynapseConstellationStage
            t={t}
            model={model}
            selection={selection}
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
