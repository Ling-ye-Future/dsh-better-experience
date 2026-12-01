import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CountdownBadge,
  GUARDRAIL_LABEL_KEYS,
  GUARDRAIL_ORDER,
  getDebatePhaseLabel,
  isDebatePhaseRunning,
} from './shared.jsx';

export const BASE_ACTIONABLE_KINDS = new Set(['bot', 'patrol', 'group', 'supervise']);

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
  else if (node.kind === 'supervise') onOpenSupervise?.();
  else if (node.kind === 'sidechat' && node.sidechat) onOpenSidechat?.(node.sidechat.id, node.sidechat.title);
  else if (node.kind === 'subagent' && node.subagent) onOpenSubagent?.(node.subagent.id, node.subagent.parentSession);
  else if (node.kind === 'placeholder') onOpenQuickSetup?.('bot');
  else if (node.kind === 'main' && node.latestCheckpoint) onLocateMainCheckpoint?.(node.latestCheckpoint);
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

export function buildOrchestrationModel({
  t,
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
  const rawTriggers = triggerItems.map((item) => {
    const isLive = Boolean(item.running || item.patrolEnabled);
    const isDone = !isLive && (
      item.lastVerdict === 'DONE'
      || (item.patrolMaxRuns > 0 && (item.patrolRunCount ?? 0) >= item.patrolMaxRuns)
    );
    const hasCountdown = !item.running && !isDone && !item.isBot && item.patrolEnabled;
    const runRatio = `${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || (item.isBot ? 10 : 15)}`;
    const subText = item.running
      ? t(item.isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
      : isDone
        ? `${t('orchDoneTag')} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
        : item.isBot
          ? `${t('orchUnitBot')} · ${runRatio}`
          : item.patrolEnabled
            ? runRatio
            : t('phasePatrolIdle');
    const cleanTopic = cleanDisplayTitle(item.topic) || t(item.isBot ? 'botAgentName' : 'patrolAgentName');
    const unitBadge = t(item.isBot ? 'orchUnitBot' : 'orchUnitPatrol');

    return {
      id: `trigger:${item.id}`,
      kind: item.isBot ? 'bot' : 'patrol',
      role: 'driver',
      visualState: isLive ? 'live' : 'muted',
      badgeLabel: unitBadge,
      tone: isLive ? 'live' : 'idle',
      dotTone: isLive ? 'pass' : 'idle',
      isLive,
      isCompleted: isDone,
      current: item.id === activeAutoId,
      unitPrefix: unitBadge,
      shortTitle: cleanTopic,
      title: cleanTopic,
      sub: subText,
      ratioText: runRatio,
      countdownAt: hasCountdown ? (item.nextRunAt || null) : null,
      countdownSuffix: hasCountdown ? ` · ${runRatio}` : '',
      detail: `${item.isBot ? t('modeBot') : t('modePatrol')} · ${subText}`,
      item,
      actionable: true,
    };
  });

  const rawSidechats = sidechats.slice(0, 8).map((sc) => {
    const isSideErr = !sc.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sc.lastEndReason);
    const isDone = !sc.isTurnActive && !isSideErr;
    const scStatus = sc.isTurnActive
      ? t('orchSubRunning')
      : isSideErr
        ? t('orchSubError').replace('{reason}', sc.lastEndReason)
        : t('orchSubDone');
    const displayTitle = cleanDisplayTitle(sc.title) || t('orchSidechatUntitled');
    return {
      id: `side:${sc.id}`,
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
      title: `${t('orchUnitSidechat')} · ${displayTitle}`,
      sub: `${scStatus}${sc.turnCount > 0 ? ` · #${sc.turnCount}` : ''}`,
      detail: `${t('orchUnitSidechat')} · ${displayTitle} · ${scStatus}`,
      sidechat: sc,
      isSideErr,
      actionable: Boolean(canOpenSidechat),
    };
  });

  const rawSubagents = subagents.slice(0, 8).map((sub) => {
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
      id: `sub:${sub.id}`,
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
      title: combinedTitle,
      sub: `${subStatus}${sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}`,
      detail: `${t('orchUnitSub')} ${combinedTitle} · ${subStatus}`,
      subagent: sub,
      isSubErr,
      actionable: Boolean(canOpenSubagent),
    };
  });

  const rawGroups = groupItems.slice(0, 8).map((g) => {
    const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
    const gPaused = g.phase === 'paused';
    const isDone = !gLive && !gPaused && ['completed', 'aborted'].includes(g.phase);
    const phaseShort = getDebatePhaseLabel(g.phase, t);
    const cleanTopic = cleanDisplayTitle(g.topic) || t('orchUnitGroup');
    const isContractSrc = Boolean(contractSourceId && contractSourceId === g.id);
    return {
      id: `group:${g.id}`,
      kind: 'group',
      role: 'collab',
      visualState: gPaused ? 'warn' : (gLive || isContractSrc ? 'live' : 'muted'),
      badgeLabel: t('orchUnitGroup'),
      tone: gLive ? 'live' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
      dotTone: gLive ? 'pass' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
      isLive: gLive,
      isCompleted: isDone,
      current: g.id === activeCollabId,
      isContractSrc,
      unitPrefix: t('orchUnitGroup'),
      shortTitle: cleanTopic,
      title: cleanTopic,
      sub: `${g.turnCount ?? 0}/${g.maxTurns ?? 6} · ${phaseShort}`,
      detail: `${cleanTopic} (${g.membersCount || 2}) · ${phaseShort}`,
      group: g,
      gLive,
      gPaused,
      actionable: true,
    };
  });

  const toolBadges = summarizeToolTrail(mainInfo?.recentTools, 3);
  const fullToolBadges = summarizeToolTrail(mainInfo?.recentTools, 6);
  const toolsSummary = toolBadges.length > 0 ? ` · ${toolBadges.join(', ')}` : '';
  const cleanMainTitle = cleanDisplayTitle(mainInfo?.title);

  const mainNode = {
    id: 'main:hub',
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

  const supTone = activeVerdict === 'CRITICAL'
    ? 'critical'
    : activeVerdict === 'WARN'
      ? 'warn'
      : superviseState?.active
        ? 'live'
        : 'idle';
  const supDot = activeVerdict === 'CRITICAL'
    ? 'critical'
    : activeVerdict === 'WARN'
      ? 'warn'
      : superviseState?.active
        ? 'pass'
        : 'idle';
  const supVisualState = !superviseState?.active
    ? 'off'
    : activeVerdict === 'CRITICAL'
      ? 'critical'
      : activeVerdict === 'WARN'
        ? 'warn'
        : 'pass';
  const latestAudit = Array.isArray(recentAudits) && recentAudits.length > 0 ? recentAudits[0] : null;
  const triggeredDims = new Set(Array.isArray(latestAudit?.triggeredDimensions) ? latestAudit.triggeredDimensions : []);

  const superviseNode = {
    id: 'supervise:hub',
    kind: 'supervise',
    role: 'supervise',
    visualState: supVisualState,
    badgeLabel: t('orchUnitSupervise'),
    tone: supTone,
    dotTone: supDot,
    isLive: Boolean(superviseState?.active),
    isCompleted: false,
    shortTitle: t('orchSuperviseTitle'),
    title: t('orchSuperviseTitle'),
    sub: superviseState?.active
      ? `${activeVerdict} · ${cleanDisplayTitle(contractObjective) || t('guardEval')}`
      : t('supStatusOff'),
    detail: cleanDisplayTitle(contractObjective) || t('defaultRuleSummary'),
    triggeredDims,
    actionable: true,
  };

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

  const hasAnyCompleted = rawTriggers.some(x => x.isCompleted)
    || rawSidechats.some(x => x.isCompleted)
    || rawSubagents.some(x => x.isCompleted)
    || rawGroups.some(x => x.isCompleted);

  const byId = new Map();
  byId.set(mainNode.id, mainNode);
  byId.set(superviseNode.id, superviseNode);
  for (const list of [triggers, sidePart.visible, subPart.visible, groupPart.visible, rawTriggers, rawSidechats, rawSubagents, rawGroups]) {
    for (const item of list) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }

  return {
    mainNode,
    superviseNode,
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
  onOpenNode,
  onClose,
}) {
  if (!node) return null;
  const actionable = isNodeActionable(node);

  return (
    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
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

      {actionable && (
        <button
          type="button"
          className="dad-btn-link"
          onClick={() => onOpenNode?.(node)}
        >
          {node.kind === 'main' ? t('locateInMainBtn') : t('orchOpenDetail')}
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
      if (node.kind === 'archive' && node.archivedItems?.[0]) {
        onDoubleOpen?.(node.archivedItems[0]);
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

function MetroLineageStage({ t, model, selection, narrow, onOpenNode }) {
  const { activeId, bindItemEvents } = selection;
  const { mainNode, superviseNode, triggers, sidechats, subagents, groups } = model;

  if (narrow) {
    const trunkX = 34;
    const branchX = 72;
    let cursorY = 26;

    const feederEntries = triggers.map((tr) => {
      const y = cursorY;
      cursorY += 48;
      return { node: tr, x: branchX, y };
    });

    const mergeY = cursorY + 8;
    const mainY = mergeY + 26;
    cursorY = mainY + 50;

    const branchEntries = [];
    for (const sc of sidechats) {
      const forkY = cursorY - 18;
      const y = cursorY + 8;
      branchEntries.push({ node: sc, forkY, x: branchX, y, mergeBackY: null });
      cursorY = y + 48;
    }
    for (const sub of subagents) {
      const forkY = cursorY - 18;
      const y = cursorY + 8;
      const mergeBackY = sub.isCompleted ? y + 24 : null;
      branchEntries.push({ node: sub, forkY, x: branchX, y, mergeBackY });
      cursorY = (mergeBackY || y) + 38;
    }
    for (const grp of groups) {
      const forkY = cursorY - 18;
      const y = cursorY + 8;
      branchEntries.push({ node: grp, forkY, x: branchX, y, mergeBackY: null });
      cursorY = y + 48;
    }

    const supY = cursorY + 14;
    const svgH = supY + 42;
    const mainLabel = truncateChars(mainNode.title, 22);

    return (
      <svg className="dad-metro-svg" viewBox={`0 0 344 ${svgH}`} preserveAspectRatio="xMidYMin meet">
        {/* Feeders merging into vertical trunk */}
        {feederEntries.map(({ node, x, y }) => {
          const bendY = Math.min(mergeY - 4, y + 20);
          const d = roundedMetroPolyline([[x, y], [x, bendY], [trunkX, mergeY]], 9);
          return (
            <path
              key={`trk_${node.id}`}
              d={d}
              className="dad-metro-track"
              data-role={node.role}
              data-state={node.visualState}
              data-dashed={String(Boolean(node.placeholder || (!node.isLive && node.kind === 'patrol')))}
              data-animated={String(Boolean(node.isLive))}
            />
          );
        })}

        {/* Vertical Main Trunk & Forward Supervisor Track */}
        <path
          d={`M ${trunkX} ${Math.max(18, mergeY - 10)} L ${trunkX} ${supY - 14}`}
          className="dad-metro-track"
          data-trunk="true"
          data-role={mainNode.role}
          data-state={mainNode.visualState}
        />
        <path
          d={`M ${trunkX} ${supY - 14} L ${trunkX} ${supY + 24}`}
          className="dad-metro-track"
          data-role={superviseNode.role}
          data-state={superviseNode.visualState}
          data-dashed={String(!superviseNode.isLive)}
          data-animated={String(Boolean(superviseNode.isLive && mainNode.isLive))}
        />

        {/* Sidechat / Subagent / Group vertical branches */}
        {branchEntries.map(({ node, forkY, x, y, mergeBackY }) => {
          const forkPath = roundedMetroPolyline([[trunkX, forkY], [x, forkY + 18], [x, y]], 9);
          const returnPath = mergeBackY
            ? roundedMetroPolyline([[x, y], [x, y + 8], [trunkX, mergeBackY]], 9)
            : '';
          return (
            <g key={`btrk_${node.id}`}>
              <path
                d={forkPath}
                className="dad-metro-track"
                data-role={node.role}
                data-state={node.visualState}
                data-dashed={String(node.kind === 'sidechat' && !node.isLive)}
                data-animated={String(Boolean(node.isLive))}
              />
              {returnPath && (
                <path
                  d={returnPath}
                  className="dad-metro-track"
                  data-role={node.role}
                  data-state="muted"
                />
              )}
            </g>
          );
        })}

        {/* Feeder Stations */}
        {feederEntries.map(({ node, x, y }) => (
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
            {node.isLive && <circle cx={x} cy={y} r="10" className="dad-metro-halo" />}
            <circle cx={x} cy={y} r="5.5" className="dad-metro-ring" />
            <text
              x={x + 14}
              y={y - 2}
              className="dad-metro-title"
              data-accent-text={String(Boolean(node.isLive))}
              data-muted={String(Boolean(node.isCompleted))}
            >
              {truncateChars(node.unitPrefix ? `${node.unitPrefix} · ${node.shortTitle}` : node.shortTitle, 20)}
            </text>
            <text x={x + 14} y={y + 13} className="dad-metro-sub">
              {truncateChars(node.sub, 26)}
            </text>
          </g>
        ))}

        {/* Main Interchange Hub */}
        <g
          role="button"
          tabIndex={0}
          className="dad-metro-stop"
          data-role={mainNode.role}
          data-state={mainNode.visualState}
          data-active={String(activeId === mainNode.id)}
          {...bindItemEvents(mainNode, onOpenNode)}
        >
          <rect
            x={trunkX + 13}
            y={mainY - 15}
            width={Math.min(268, Math.max(96, mainLabel.length * 11 + 14))}
            height="19"
            rx="9.5"
            className="dad-metro-hub-pill"
          />
          {mainNode.isLive && <circle cx={trunkX} cy={mainY} r="15" className="dad-metro-halo" />}
          <circle cx={trunkX} cy={mainY} r="9.5" className="dad-metro-ring" />
          <circle cx={trunkX} cy={mainY} r="4" className="dad-metro-core" />
          <text x={trunkX + 20} y={mainY - 1.5} className="dad-metro-title" data-accent-text="true">
            {mainLabel}
          </text>
          <text x={trunkX + 18} y={mainY + 14} className="dad-metro-sub">
            {truncateChars(mainNode.sub, 28)}
          </text>
        </g>

        {/* Branch Stations */}
        {branchEntries.map(({ node, x, y }) => {
          const prefix = node.kind === 'sidechat' ? '↖ ' : node.kind === 'subagent' ? '↳ ' : '⇄ ';
          const subLabel = node.kind === 'subagent' && node.isCompleted
            ? `${t('orchMergedSub')} · #${node.subagent?.turnCount || 1}`
            : node.sub;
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
              {node.isLive && <circle cx={x} cy={y} r="10" className="dad-metro-halo" />}
              <circle cx={x} cy={y} r="5.5" className="dad-metro-ring" />
              <text
                x={x + 14}
                y={y - 2}
                className="dad-metro-title"
                data-accent-text={String(Boolean(node.isLive || node.visualState === 'warn' || node.visualState === 'critical'))}
                data-muted={String(Boolean(node.isCompleted))}
              >
                {truncateChars(`${prefix}${node.title}`, 21)}
              </text>
              <text x={x + 14} y={y + 13} className="dad-metro-sub">
                {truncateChars(subLabel, 26)}
              </text>
            </g>
          );
        })}

        {/* Supervisor Rotated Diamond Checkpoint Gate */}
        <g
          role="button"
          tabIndex={0}
          className="dad-metro-stop"
          data-role={superviseNode.role}
          data-state={superviseNode.visualState}
          data-active={String(activeId === superviseNode.id)}
          {...bindItemEvents(superviseNode, onOpenNode)}
        >
          <rect
            x={trunkX - 9}
            y={supY - 9}
            width="18"
            height="18"
            rx="4"
            transform={`rotate(45 ${trunkX} ${supY})`}
            className="dad-metro-gate-shape"
          />
          <circle cx={trunkX} cy={supY} r="3.2" className="dad-metro-core" />
          <text
            x={trunkX + 18}
            y={supY - 2}
            className="dad-metro-title"
            data-accent-text={String(Boolean(superviseNode.isLive))}
          >
            {superviseNode.title}
          </text>
          <text x={trunkX + 18} y={supY + 13} className="dad-metro-sub">
            {truncateChars(superviseNode.sub, 28)}
          </text>
        </g>
      </svg>
    );
  }

  // Horizontal Vignelli 45° Metro Lineage Map (width >= 520)
  const upperRows = Math.max(sidechats.length, groups.length);
  const lowerRows = subagents.length;
  const feederPitch = 52;
  const feederSpanHalf = Math.ceil(((Math.max(1, triggers.length) - 1) * feederPitch) / 2) + 46;
  const upperNeed = upperRows > 0 ? upperRows * 48 + 46 : 86;
  const lowerNeed = lowerRows > 0 ? lowerRows * 48 + 48 : 82;
  const trunkY = Math.max(upperNeed, feederSpanHalf, 98);
  const svgH = Math.max(232, trunkY + Math.max(lowerNeed, feederSpanHalf));

  const feederX = 36;
  const mergeX = 258;
  const mainX = 374;
  const supX = 636;
  const endX = 716;

  const feederStartTop = trunkY - ((triggers.length - 1) * feederPitch) / 2;
  const mainTitleText = truncateChars(mainNode.title, 20);
  const mainPillW = Math.min(236, Math.max(112, mainTitleText.length * 11 + 18));

  return (
    <svg className="dad-metro-svg" viewBox={`0 0 740 ${svgH}`} preserveAspectRatio="xMidYMid meet">
      <text x="28" y="22" className="dad-metro-zone">{t('orchMetroZoneFeeders')}</text>
      <text x="292" y="22" className="dad-metro-zone">{t('orchMetroZoneTrunk')}</text>
      <text x="576" y="22" className="dad-metro-zone">{t('orchMetroZoneGates')}</text>

      {/* Left Feeder Tracks merging at 45° into Main Trunk */}
      {triggers.map((node, idx) => {
        const fy = Math.round(feederStartTop + idx * feederPitch);
        const dy = Math.abs(trunkY - fy);
        const diag = Math.min(dy, 58);
        const pts = dy < 2
          ? [[feederX, fy], [mergeX, trunkY]]
          : [[feederX, fy], [mergeX - diag - 14, fy], [mergeX - 14, trunkY], [mergeX, trunkY]];
        return (
          <path
            key={`ftrk_${node.id}`}
            d={roundedMetroPolyline(pts, 10)}
            className="dad-metro-track"
            data-role={node.role}
            data-state={node.visualState}
            data-dashed={String(Boolean(node.placeholder || (!node.isLive && node.kind === 'patrol')))}
            data-animated={String(Boolean(node.isLive))}
          />
        );
      })}

      {/* Sidechat Upper 45° Fork Tracks */}
      {sidechats.map((sc, idx) => {
        const sy = trunkY - 58 - idx * 46;
        const diag = Math.min(Math.abs(trunkY - sy), 52);
        const pts = [[304, trunkY], [316, trunkY], [316 + diag, sy], [492, sy]];
        return (
          <path
            key={`sctrk_${sc.id}`}
            d={roundedMetroPolyline(pts, 10)}
            className="dad-metro-track"
            data-role={sc.role}
            data-state={sc.visualState}
            data-dashed={String(!sc.isLive)}
            data-animated={String(Boolean(sc.isLive))}
          />
        );
      })}

      {/* Subagent Lower 45° Loop Tracks (Merge back into Main Trunk when completed!) */}
      {subagents.map((sub, idx) => {
        const subY = trunkY + 58 + idx * 46;
        const diag = Math.min(Math.abs(subY - trunkY), 52);
        const outPts = [[314, trunkY], [326, trunkY], [326 + diag, subY], [468, subY]];
        const retPts = sub.isCompleted
          ? [[468, subY], [492, subY], [492 + diag, trunkY], [562, trunkY]]
          : [[468, subY], [526, subY]];
        return (
          <g key={`subtrk_${sub.id}`}>
            <path
              d={roundedMetroPolyline(outPts, 10)}
              className="dad-metro-track"
              data-role={sub.role}
              data-state={sub.visualState}
              data-animated={String(Boolean(sub.isLive))}
            />
            <path
              d={roundedMetroPolyline(retPts, 10)}
              className="dad-metro-track"
              data-role={sub.role}
              data-state="muted"
              data-dashed={String(!sub.isCompleted)}
            />
          </g>
        );
      })}

      {/* Collaboration Upper-Right Branch Tracks */}
      {groups.map((grp, idx) => {
        const gy = trunkY - 58 - idx * 46;
        const diag = Math.min(Math.abs(trunkY - gy), 50);
        const pts = [[482, trunkY], [494, trunkY], [494 + diag, gy], [678, gy]];
        return (
          <g key={`grptrk_${grp.id}`}>
            <path
              d={roundedMetroPolyline(pts, 10)}
              className="dad-metro-track"
              data-role={grp.role}
              data-state={grp.visualState}
              data-animated={String(Boolean(grp.isLive))}
            />
            {grp.isContractSrc && (
              <path
                d={roundedMetroPolyline([[636, gy], [636, trunkY - 14]], 6)}
                className="dad-metro-track"
                data-role="collab"
                data-state="live"
                data-dashed="true"
              />
            )}
          </g>
        );
      })}

      {/* Central Main Trunk & Forward Supervisor Track */}
      <path
        d={`M ${mergeX} ${trunkY} L ${supX - 14} ${trunkY}`}
        className="dad-metro-track"
        data-trunk="true"
        data-role={mainNode.role}
        data-state={mainNode.visualState}
      />
      <path
        d={`M ${supX - 14} ${trunkY} L ${endX} ${trunkY}`}
        className="dad-metro-track"
        data-role={superviseNode.role}
        data-state={superviseNode.visualState}
        data-dashed={String(!superviseNode.isLive)}
        data-animated={String(Boolean(superviseNode.isLive && mainNode.isLive))}
      />

      {/* Feeder Stations */}
      {triggers.map((node, idx) => {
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
            {node.isLive && <circle cx={feederX} cy={fy} r="10.5" className="dad-metro-halo" />}
            <circle cx={feederX} cy={fy} r="6" className="dad-metro-ring" />
            <text
              x={feederX + 13}
              y={fy - 3}
              className="dad-metro-title"
              data-accent-text={String(Boolean(node.isLive))}
              data-muted={String(Boolean(node.isCompleted))}
            >
              {truncateChars(node.unitPrefix ? `${node.unitPrefix} · ${node.shortTitle}` : node.shortTitle, 14)}
            </text>
            <text x={feederX + 13} y={fy + 13} className="dad-metro-sub">
              {truncateChars(node.sub, 18)}
            </text>
          </g>
        );
      })}

      {/* Sidechat Stations */}
      {sidechats.map((sc, idx) => {
        const sy = trunkY - 58 - idx * 46;
        const sx = 398;
        return (
          <g
            key={sc.id}
            role="button"
            tabIndex={0}
            className="dad-metro-stop"
            data-role={sc.role}
            data-state={sc.visualState}
            data-active={String(activeId === sc.id)}
            {...bindItemEvents(sc, onOpenNode)}
          >
            {sc.isLive && <circle cx={sx} cy={sy} r="10" className="dad-metro-halo" />}
            <circle cx={sx} cy={sy} r="5.8" className="dad-metro-ring" />
            <text
              x={sx + 12}
              y={sy - 3}
              className="dad-metro-title"
              data-accent-text={String(Boolean(sc.isLive || sc.visualState === 'critical'))}
              data-muted={String(Boolean(sc.isCompleted))}
            >
              {truncateChars(`↖ ${sc.shortTitle}`, 16)}
            </text>
            <text x={sx + 12} y={sy + 12} className="dad-metro-sub">
              {truncateChars(sc.sub, 18)}
            </text>
          </g>
        );
      })}

      {/* Central Interchange Hub: Main Session */}
      <g
        role="button"
        tabIndex={0}
        className="dad-metro-stop"
        data-role={mainNode.role}
        data-state={mainNode.visualState}
        data-active={String(activeId === mainNode.id)}
        {...bindItemEvents(mainNode, onOpenNode)}
      >
        <rect
          x={Math.round(mainX - mainPillW / 2)}
          y={trunkY - 33}
          width={mainPillW}
          height="20"
          rx="10"
          className="dad-metro-hub-pill"
        />
        {mainNode.isLive && <circle cx={mainX} cy={trunkY} r="16" className="dad-metro-halo" />}
        <circle cx={mainX} cy={trunkY} r="10.5" className="dad-metro-ring" />
        <circle cx={mainX} cy={trunkY} r="4.2" className="dad-metro-core" />
        <text x={mainX} y={trunkY - 19} textAnchor="middle" className="dad-metro-title" data-accent-text="true">
          {mainTitleText}
        </text>
        <text x={mainX} y={trunkY + 25} textAnchor="middle" className="dad-metro-sub">
          {truncateChars(mainNode.sub, 26)}
        </text>
      </g>

      {/* Subagent Stations */}
      {subagents.map((sub, idx) => {
        const subY = trunkY + 58 + idx * 46;
        const subX = 432;
        const subCaption = sub.isCompleted
          ? `${t('orchMergedSub')} · #${sub.subagent?.turnCount || 1}`
          : sub.sub;
        return (
          <g
            key={sub.id}
            role="button"
            tabIndex={0}
            className="dad-metro-stop"
            data-role={sub.role}
            data-state={sub.visualState}
            data-active={String(activeId === sub.id)}
            {...bindItemEvents(sub, onOpenNode)}
          >
            {sub.isLive && <circle cx={subX} cy={subY} r="10.5" className="dad-metro-halo" />}
            <circle cx={subX} cy={subY} r="5.8" className="dad-metro-ring" />
            <text
              x={subX + 12}
              y={subY - 3}
              className="dad-metro-title"
              data-accent-text={String(Boolean(sub.isLive || sub.visualState === 'critical'))}
              data-muted={String(Boolean(sub.isCompleted))}
            >
              {truncateChars(`↳ ${sub.title}`, 18)}
            </text>
            <text x={subX + 12} y={subY + 12} className="dad-metro-sub">
              {truncateChars(subCaption, 20)}
            </text>
          </g>
        );
      })}

      {/* Group Stations */}
      {groups.map((grp, idx) => {
        const gy = trunkY - 58 - idx * 46;
        const gx = 578;
        return (
          <g
            key={grp.id}
            role="button"
            tabIndex={0}
            className="dad-metro-stop"
            data-role={grp.role}
            data-state={grp.visualState}
            data-active={String(activeId === grp.id)}
            {...bindItemEvents(grp, onOpenNode)}
          >
            {grp.isLive && <circle cx={gx} cy={gy} r="10.5" className="dad-metro-halo" />}
            <circle cx={gx} cy={gy} r="5.8" className="dad-metro-ring" />
            <text
              x={gx + 12}
              y={gy - 3}
              className="dad-metro-title"
              data-accent-text={String(Boolean(grp.isLive || grp.visualState === 'warn'))}
              data-muted={String(Boolean(grp.isCompleted))}
            >
              {truncateChars(`⇄ ${grp.shortTitle}`, 14)}
            </text>
            <text x={gx + 12} y={gy + 12} className="dad-metro-sub">
              {truncateChars(grp.sub, 16)}
            </text>
          </g>
        );
      })}

      {/* Supervisor Checkpoint Gate */}
      <g
        role="button"
        tabIndex={0}
        className="dad-metro-stop"
        data-role={superviseNode.role}
        data-state={superviseNode.visualState}
        data-active={String(activeId === superviseNode.id)}
        {...bindItemEvents(superviseNode, onOpenNode)}
      >
        <rect
          x={supX - 11}
          y={trunkY - 11}
          width="22"
          height="22"
          rx="5"
          transform={`rotate(45 ${supX} ${trunkY})`}
          className="dad-metro-gate-shape"
        />
        <circle cx={supX} cy={trunkY} r="3.6" className="dad-metro-core" />
        <text
          x={supX}
          y={trunkY - 20}
          textAnchor="middle"
          className="dad-metro-title"
          data-accent-text={String(Boolean(superviseNode.isLive))}
        >
          {superviseNode.title}
        </text>
        <text x={supX} y={trunkY + 27} textAnchor="middle" className="dad-metro-sub">
          {truncateChars(superviseNode.sub, 19)}
        </text>
      </g>
    </svg>
  );
}

function PlayheadSequencerStage({ t, model, selection, narrow, onOpenNode }) {
  const { activeId, bindItemEvents } = selection;
  const { mainNode, superviseNode, triggers, sidechats, subagents, groups } = model;

  const pastTriggers = triggers.filter(x => !x.placeholder && x.isCompleted);
  const armedTriggers = triggers.filter(x => x.placeholder || !x.isCompleted);
  const branchItems = [...sidechats, ...subagents];
  const liveBranchCount = branchItems.filter(x => x.isLive).length;
  const turnCount = mainNode.turnCount;

  const renderClip = (node, labelPrefix = '', customRight = null) => (
    <button
      key={node.id}
      type="button"
      className="dad-seq-clip"
      data-role={node.role}
      data-state={node.visualState}
      data-dashed={String(Boolean(node.placeholder || (node.kind === 'supervise' && !node.isLive) || (node.kind === 'patrol' && !node.isLive && !node.isCompleted)))}
      data-active={String(activeId === node.id)}
      {...bindItemEvents(node, onOpenNode)}
    >
      <span className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
        {!node.placeholder && <span className="dad-sdot" data-tone={node.dotTone} />}
        <span className="dad-truncate">
          {labelPrefix}{node.shortTitle}
        </span>
      </span>
      {customRight !== null ? (
        <span className="dad-subtle dad-code" style={{ flex: 'none' }}>{customRight}</span>
      ) : node.countdownAt ? (
        <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
          <CountdownBadge targetAt={node.countdownAt} />
        </span>
      ) : null}
    </button>
  );

  return (
    <div className="dad-seq-wrap" data-narrow={String(narrow)}>
      {/* Top Turn Ruler & NOW Playhead Header */}
      <div className="dad-seq-ruler">
        <div className="dad-seq-track-head">{t('orchTrackUnit')}</div>
        <div className="dad-seq-lane">
          <div className="dad-seq-past" style={{ justifyContent: 'space-between' }}>
            <span className="dad-code">
              {turnCount > 1 ? `#1 … #${turnCount}` : t('orchTurnCol').replace('{turn}', '1')}
            </span>
            <span className="dad-seq-now-pill">{t('orchNowBadge')}</span>
          </div>
          <div className="dad-seq-next">
            <span className="dad-truncate">{t('orchNextZone')}</span>
          </div>
        </div>
      </div>

      {/* Track 1: Main Session */}
      <div className="dad-seq-row">
        <div className="dad-seq-track-head" data-role="main" data-state={mainNode.visualState}>
          <span className="dad-sdot" data-tone={mainNode.dotTone} />
          <span className="dad-truncate">{t('orchUnitMain')}</span>
        </div>
        <div className="dad-seq-lane">
          <div className="dad-seq-past">
            {turnCount > 1 && !narrow && (
              <span className="dad-subtle dad-code" style={{ flex: 'none' }}>
                #1–#{turnCount - 1}
              </span>
            )}
            {renderClip(
              mainNode,
              '',
              mainNode.toolBadges.length > 0 ? mainNode.toolBadges[mainNode.toolBadges.length - 1] : `#${turnCount}`,
            )}
          </div>
          <div className="dad-seq-next">
            <span className="dad-subtle dad-truncate">
              {mainNode.isLive ? mainNode.sub : t('orchWaitWake')}
            </span>
          </div>
        </div>
      </div>

      {/* Track 2: Autonomous Drivers (Past Batons <- NOW -> Armed Queue) */}
      <div className="dad-seq-row">
        <div
          className="dad-seq-track-head"
          data-role="driver"
          data-state={armedTriggers.some(x => x.isLive) ? 'live' : 'muted'}
        >
          <span className="dad-sdot" data-tone={armedTriggers.some(x => x.isLive) ? 'pass' : 'idle'} />
          <span className="dad-truncate">{t('orchTrackDrivers')}</span>
        </div>
        <div className="dad-seq-lane">
          <div className="dad-seq-past">
            {pastTriggers.length === 0 ? (
              <span className="dad-subtle">—</span>
            ) : (
              pastTriggers.map(tr => renderClip(tr, '↑ ', tr.ratioText || t('orchDoneTag')))
            )}
          </div>
          <div className="dad-seq-next">
            {armedTriggers.length === 0 ? (
              <span className="dad-subtle dad-truncate">{t('orchEmptyActiveHint')}</span>
            ) : (
              armedTriggers.slice(0, 2).map(tr => renderClip(tr, '', tr.placeholder ? '' : (tr.countdownAt ? null : tr.ratioText)))
            )}
          </div>
        </div>
      </div>

      {/* Track 3: Context Forks (Sidechats & Subagents) */}
      <div className="dad-seq-row">
        <div
          className="dad-seq-track-head"
          data-role="subagent"
          data-state={liveBranchCount > 0 ? 'live' : 'muted'}
        >
          <span className="dad-sdot" data-tone={liveBranchCount > 0 ? 'pass' : 'idle'} />
          <span className="dad-truncate">{t('orchTrackBranches')}</span>
        </div>
        <div className="dad-seq-lane">
          <div className="dad-seq-past">
            {branchItems.length === 0 ? (
              <span className="dad-subtle">—</span>
            ) : (
              branchItems.slice(0, 3).map((b) => {
                const pfx = b.kind === 'sidechat' ? '↖ ' : b.kind === 'subagent' ? '↳ ' : '';
                return renderClip(b, pfx, b.isLive ? t('orchSubRunning') : t('orchDoneTag'));
              })
            )}
          </div>
          <div className="dad-seq-next">
            <span className="dad-subtle dad-truncate">
              {liveBranchCount > 0 ? `${t('orchSubRunning')} ×${liveBranchCount}` : t('orchNoActiveBranch')}
            </span>
          </div>
        </div>
      </div>

      {/* Track 4: Multi-Agent Collab & Supervisor Guardrail */}
      <div className="dad-seq-row">
        <div
          className="dad-seq-track-head"
          data-role="supervise"
          data-state={superviseNode.isLive ? superviseNode.visualState : (groups.some(g => g.isLive) ? 'live' : 'muted')}
        >
          <span className="dad-sdot" data-tone={superviseNode.dotTone} />
          <span className="dad-truncate">{t('orchTrackCollabSup')}</span>
        </div>
        <div className="dad-seq-lane">
          <div className="dad-seq-past">
            {groups.length === 0 ? (
              <span className="dad-subtle dad-truncate">{t('orchGroupsEmpty')}</span>
            ) : (
              groups.slice(0, 2).map(g => renderClip(g, '⇄ ', `${g.group?.turnCount ?? 0}/${g.group?.maxTurns ?? 6}`))
            )}
          </div>
          <div className="dad-seq-next">
            {renderClip(
              superviseNode,
              '',
              superviseNode.isLive ? (
                <span className="dad-row-nowrap" style={{ gap: 3 }}>
                  {GUARDRAIL_ORDER.map(dim => (
                    <span
                      key={dim}
                      title={t(GUARDRAIL_LABEL_KEYS[dim])}
                      className="dad-sdot"
                      data-tone={superviseNode.triggeredDims.has(dim) ? (superviseNode.dotTone === 'critical' ? 'critical' : 'warn') : 'pass'}
                    />
                  ))}
                </span>
              ) : 'OFF',
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SynapseConstellationStage({ model, selection, stageSize, onOpenNode }) {
  const rawId = useId();
  const gradPrefix = useMemo(() => `dad-syn-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const { activeId, bindItemEvents } = selection;
  const { mainNode, superviseNode, triggers, sidechats, subagents, groups } = model;

  const W = Math.max(320, stageSize.w || 580);
  const H = Math.max(244, stageSize.h || 256);
  const cx = Math.round(W * 0.5);
  const cy = Math.round(H * 0.5);
  const rx = Math.max(102, Math.min(248, Math.round(W * 0.35)));
  const ry = Math.max(76, Math.min(108, Math.round(H * 0.36)));

  const satellites = useMemo(() => {
    const raw = [];
    sidechats.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: -Math.PI / 2 + (i - (sidechats.length - 1) / 2) * 0.42 }));
    groups.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: -Math.PI / 5 + i * 0.38 }));
    raw.push({ node: superviseNode, dir: 'out', targetAngle: Math.PI / 10 });
    subagents.forEach((n, i) => raw.push({ node: n, dir: 'out', targetAngle: Math.PI / 2 + (i - (subagents.length - 1) / 2) * 0.42 }));
    triggers.forEach((n, i) => raw.push({ node: n, dir: 'in', targetAngle: Math.PI + (i - (triggers.length - 1) / 2) * 0.46 }));

    raw.sort((a, b) => a.targetAngle - b.targetAngle);

    const count = raw.length;
    const minGap = Math.min(0.46, (Math.PI * 2) / Math.max(4, count + 1));
    for (let pass = 0; pass < 3; pass += 1) {
      for (let i = 1; i < count; i += 1) {
        if (raw[i].targetAngle - raw[i - 1].targetAngle < minGap) {
          const mid = (raw[i].targetAngle + raw[i - 1].targetAngle) / 2;
          raw[i - 1].targetAngle = mid - minGap / 2;
          raw[i].targetAngle = mid + minGap / 2;
        }
      }
    }

    return raw.map((entry) => {
      const distFactor = entry.node.isLive ? 0.82 : 0.96;
      const x = Math.round(cx + rx * distFactor * Math.cos(entry.targetAngle));
      const y = Math.round(cy + ry * distFactor * Math.sin(entry.targetAngle));
      return { ...entry, x, y };
    });
  }, [sidechats, groups, superviseNode, subagents, triggers, cx, cy, rx, ry]);

  const focusedSatellite = activeId !== 'main:hub' && satellites.some(s => s.node.id === activeId);
  const supPos = satellites.find(s => s.node.id === 'supervise:hub');

  return (
    <div className="dad-syn-stage">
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
                      data-role={mainNode.role}
                      data-state={mainNode.visualState}
                      style={{ stopColor: 'var(--dad-item-color)' }}
                    />
                  </>
                ) : (
                  <>
                    <stop
                      offset="0%"
                      data-role={mainNode.role}
                      data-state={mainNode.visualState}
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

      {/* Central Breathing Hub: Main Session */}
      <button
        type="button"
        className="dad-syn-node"
        data-role={mainNode.role}
        data-state={mainNode.visualState}
        data-active={String(activeId === mainNode.id)}
        style={{ left: `${cx}px`, top: `${cy}px` }}
        {...bindItemEvents(mainNode, onOpenNode)}
      >
        <span className="dad-syn-orb" data-hub="true">
          <span className="dad-sdot" data-tone={mainNode.dotTone} />
        </span>
        <span className="dad-syn-caption">
          <span className="dad-label dad-truncate" style={{ maxInlineSize: 152 }}>{mainNode.shortTitle}</span>
          <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 152 }}>{mainNode.sub}</span>
        </span>
      </button>

      {/* Satellites */}
      {satellites.map(({ node, x, y }) => {
        const dim = focusedSatellite && activeId !== node.id;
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
            <span className="dad-syn-orb">
              {!node.placeholder && <span className="dad-sdot" data-tone={node.dotTone} />}
            </span>
            <span className="dad-syn-caption">
              <span className="dad-meta dad-truncate" style={{ maxInlineSize: 132 }}>{node.shortTitle}</span>
              <span className="dad-subtle dad-truncate" style={{ maxInlineSize: 132 }}>{node.sub}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function NovelOrchestrationSurface({
  mode,
  t,
  busy,
  model,
  superviseState,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onOpenNode,
}) {
  const stageRef = useRef(null);
  const stageSize = useContainerMetrics(stageRef, 620, 256);
  const narrow = stageSize.w < 520;
  const selection = useOrchSelection(model);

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
            narrow={narrow}
            onOpenNode={onOpenNode}
          />
        )}
        {mode === 'sequencer' && (
          <PlayheadSequencerStage
            t={t}
            model={model}
            selection={selection}
            narrow={narrow}
            onOpenNode={onOpenNode}
          />
        )}
        {mode === 'synapse' && (
          <SynapseConstellationStage
            model={model}
            selection={selection}
            stageSize={stageSize}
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
        onOpenNode={onOpenNode}
      />
    </div>
  );
}
