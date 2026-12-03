import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import { useDocumentVisible, useElementInView } from '@local/dsh-better-shared/stage-modal';
import {
  CANVAS_MAX_SCALE,
  CANVAS_MIN_SCALE,
  CanvasViewportToolbar,
  LinkedSessionChips,
  NovelOrchestrationSurface,
  OrchNodeActions,
  buildOrchestrationModel,
  cleanDisplayTitle,
  isNodeActionable,
  openOrchestrationNode,
  resolveCanonicalSessionUnits,
  resolveGroupParticipantSessionIds,
  resolveParticipantSessionBriefs,
  summarizeToolTrail,
} from './orch-views.jsx';
import {
  CountdownBadge,
  formatShortTime,
  getDebatePhaseLabel,
  isDebatePhaseRunning,
  useDismissiblePopover,
} from './shared.jsx';

const EMPTY_ORCH_LIST = Object.freeze([]);
const ORCH_MODE_STORAGE_KEY = 'dsh-automation:v1:orch-view-mode';
const ORCH_COLOR_STORAGE_KEY = 'dsh-automation:v1:orch-color-mode';
const VALID_ORCH_MODES = new Set(['metro', 'synapse', 'graph']);

function readInitialOrchMode(explicitMode) {
  if (explicitMode && VALID_ORCH_MODES.has(explicitMode)) return explicitMode;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(ORCH_MODE_STORAGE_KEY);
      if (saved && VALID_ORCH_MODES.has(saved)) return saved;
    }
  } catch {
    // Ignore storage read restrictions.
  }
  return 'metro';
}

function persistOrchMode(mode) {
  try {
    if (typeof window !== 'undefined' && window.localStorage && VALID_ORCH_MODES.has(mode)) {
      window.localStorage.setItem(ORCH_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write restrictions.
  }
}

function readInitialColorful(explicitColorful) {
  if (typeof explicitColorful === 'boolean') return explicitColorful;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(ORCH_COLOR_STORAGE_KEY);
      if (saved === 'mono') return false;
      if (saved === 'color') return true;
    }
  } catch {
    // Ignore storage read restrictions.
  }
  return true;
}

function persistColorful(colorful) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ORCH_COLOR_STORAGE_KEY, colorful ? 'color' : 'mono');
    }
  } catch {
    // Ignore storage write restrictions.
  }
}

function buildWorkflowGraph({
  t,
  sessionId = '',
  vertical,
  activeOnly = false,
  containerWidth,
  activeCollabId,
  activeAutoId,
  triggerItems,
  allTriggerItems = null,
  groupItems,
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  sidechats = [],
  subagents = [],
  peerMains = [],
  canonicalMainSessions = [],
  canOpenSidechat = false,
  canOpenSubagent = false,
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
  recentAudits = [],
}) {
  const triggerNodes = [];
  const filteredTriggers = activeOnly
    ? triggerItems.filter((it) => {
      const isLive = Boolean(it.running || it.patrolEnabled);
      const isDone = !isLive && (it.lastVerdict === 'DONE' || (it.patrolMaxRuns > 0 && (it.patrolRunCount ?? 0) >= it.patrolMaxRuns));
      return !isDone;
    })
    : triggerItems;

  if (filteredTriggers.length === 0) {
    triggerNodes.push({
      id: 'trigger:empty',
      kind: 'placeholder',
      role: 'driver',
      visualState: 'off',
      tone: 'idle',
      dotTone: 'idle',
      placeholder: true,
      title: t('orchEmptyTriggerNode'),
      sub: t('orchEmptyTriggerSub'),
      detail: t('orchEmptyTriggerSub'),
    });
  } else {
    for (const item of filteredTriggers) {
      const isLive = Boolean(item.running || item.patrolEnabled);
      const isDone = !isLive && (item.lastVerdict === 'DONE' || (item.patrolMaxRuns > 0 && (item.patrolRunCount ?? 0) >= item.patrolMaxRuns));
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

      triggerNodes.push({
        id: `trigger:${item.id}`,
        kind: item.isBot ? 'bot' : 'patrol',
        role: 'driver',
        visualState: isLive ? 'live' : 'muted',
        tone: isLive ? 'live' : 'idle',
        dotTone: isLive ? 'pass' : 'idle',
        current: item.id === activeAutoId,
        title: cleanTopic,
        sub: subText,
        countdownAt: hasCountdown ? (item.nextRunAt || null) : null,
        countdownSuffix: hasCountdown ? ` · ${runRatio}` : '',
        detail: `${item.isBot ? t('modeBot') : t('modePatrol')} · ${subText}`,
        item,
      });
    }
  }

  const sidechatNodes = [];
  for (const sc of sidechats.slice(0, 6)) {
    const isSideErr = !sc.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sc.lastEndReason);
    if (activeOnly && !sc.isTurnActive && !isSideErr) continue;
    const scStatus = sc.isTurnActive
      ? t('orchSubRunning')
      : isSideErr
        ? t('orchSubError').replace('{reason}', sc.lastEndReason)
        : t('orchSubDone');
    const displayTitle = cleanDisplayTitle(sc.title) || t('orchSidechatUntitled');
    sidechatNodes.push({
      id: `side:${sc.id}`,
      kind: 'sidechat',
      role: 'sidechat',
      visualState: sc.isTurnActive ? 'live' : isSideErr ? 'critical' : 'muted',
      tone: sc.isTurnActive ? 'live' : isSideErr ? 'critical' : 'idle',
      dotTone: sc.isTurnActive ? 'pass' : isSideErr ? 'critical' : 'idle',
      title: `${t('orchUnitSidechat')} · ${displayTitle}`,
      sub: `${scStatus}${sc.turnCount > 0 ? ` · #${sc.turnCount}` : ''}`,
      detail: `${t('orchUnitSidechat')} ${displayTitle} · ${scStatus}`,
      sidechat: sc,
      isSideErr,
      actionable: Boolean(canOpenSidechat),
    });
  }

  const dedupTools = summarizeToolTrail(mainInfo?.recentTools, 3);
  const fullDedupTools = summarizeToolTrail(mainInfo?.recentTools, 6);
  const toolsSummary = dedupTools.length > 0 ? ` · ${dedupTools.join(', ')}` : '';
  const cleanMainTitle = cleanDisplayTitle(mainInfo?.title);
  const mainNode = {
    id: 'main:hub',
    kind: 'main',
    role: 'main',
    visualState: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'main-idle',
    tone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'idle',
    dotTone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'pass' : 'idle',
    title: cleanMainTitle ? `${t('orchMainLabel')} · ${cleanMainTitle}` : t('orchMainLabel'),
    sub: `${mainStatusLabel}${toolsSummary}`,
    detail: `${mainStatusLabel}${fullDedupTools.length > 0 ? ` · ${fullDedupTools.join(', ')}` : ''}`,
    mainInfo,
  };

  const subagentNodes = [];
  const visibleSubs = subagents.slice(0, 6).filter((sub) => {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    return !activeOnly || sub.isTurnActive || isSubErr;
  });
  const subIdSet = new Set(visibleSubs.map(s => s.id));
  for (const sub of visibleSubs) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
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
    subagentNodes.push({
      id: `sub:${sub.id}`,
      kind: 'subagent',
      role: 'subagent',
      visualState: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'muted',
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      dotTone: sub.isTurnActive ? 'pass' : isSubErr ? 'critical' : 'idle',
      title: combinedTitle,
      sub: `${subStatus}${sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}`,
      detail: `${t('orchUnitSub')} ${combinedTitle} · ${subStatus}`,
      subagent: sub,
      isSubErr,
      actionable: Boolean(canOpenSubagent),
    });
  }

  const collabSuperviseNodes = [];
  const visibleGroups = groupItems.slice(0, 5).filter((g) => {
    const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
    const gPaused = g.phase === 'paused';
    const isDone = !gLive && !gPaused && ['completed', 'aborted'].includes(g.phase);
    return !activeOnly || !isDone;
  });
  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
    const gPaused = g.phase === 'paused';
    const phaseShort = getDebatePhaseLabel(g.phase, t);
    const cleanGroupTopic = cleanDisplayTitle(g.topic) || t('orchUnitGroup');
    const isContractSrc = Boolean(contractSourceId && contractSourceId === g.id);
    const isConverged = (Array.isArray(g.linkedSessionIds) && g.linkedSessionIds.length >= 2)
      || peerMains.some(pm => pm?.linkedDebateIds?.includes(g.id));
    collabSuperviseNodes.push({
      id: `group:${g.id}`,
      kind: 'group',
      role: 'collab',
      visualState: gPaused ? 'warn' : (gLive || isContractSrc || isConverged ? 'live' : 'muted'),
      tone: gLive ? 'live' : gPaused ? 'warn' : (isContractSrc || isConverged) ? 'accent' : 'idle',
      dotTone: gLive ? 'pass' : gPaused ? 'warn' : (isContractSrc || isConverged) ? 'accent' : 'idle',
      current: g.id === activeCollabId,
      title: isConverged ? cleanGroupTopic : `${t('orchUnitGroup')} · ${cleanGroupTopic}`,
      sub: `${g.turnCount ?? 0}/${g.maxTurns ?? 6} · ${phaseShort}`,
      detail: `${t('orchUnitGroup')} · ${cleanGroupTopic} (${g.membersCount || 2}) · ${phaseShort}`,
      group: g,
      gLive,
      gPaused,
    });
  }

  const supTone = activeVerdict === 'CRITICAL'
    ? 'critical'
    : activeVerdict === 'WARN'
      ? 'warn'
      : superviseState.active
        ? 'live'
        : 'idle';
  const supDot = activeVerdict === 'CRITICAL'
    ? 'critical'
    : activeVerdict === 'WARN'
      ? 'warn'
      : superviseState.active
        ? 'pass'
        : 'idle';
  const supVisualState = !superviseState.active
    ? 'off'
    : activeVerdict === 'CRITICAL'
      ? 'critical'
      : activeVerdict === 'WARN'
        ? 'warn'
        : 'pass';
  const superviseNode = {
    id: 'supervise:hub',
    kind: 'supervise',
    role: 'supervise',
    visualState: supVisualState,
    tone: supTone,
    dotTone: supDot,
    title: t('orchSuperviseTitle'),
    sub: superviseState.active
      ? `${activeVerdict} · ${contractObjective || t('guardEval')}`
      : t('supStatusOff'),
    detail: contractObjective || t('defaultRuleSummary'),
  };
  collabSuperviseNodes.push(superviseNode);

  // Check if Sun-Earth-Moon Orbital Cluster layout applies (canonical fixed order across all participating sessions)
  const canonical = resolveCanonicalSessionUnits({
    sessionId,
    mainInfo,
    triggerItems,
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

  const convergedGrpNode = canonical.hasConvergence
    ? (collabSuperviseNodes.find(n => n.kind === 'group' && n.group?.id === canonical.convergedGroup?.id)
      || collabSuperviseNodes.find(n => n.kind === 'group'))
    : null;

  if (canonical.hasConvergence && convergedGrpNode && canonical.units.length >= 2) {
    const cx = 480;
    const cy = 330;
    const sunW = 228;
    const sunH = 62;
    const planetW = 212;
    const planetH = 56;
    const moonW = 178;
    const moonH = 48;
    const gap = 10;

    const sunParticipantIds = resolveGroupParticipantSessionIds(convergedGrpNode, canonical.units);
    const sunParticipantSessions = resolveParticipantSessionBriefs(sunParticipantIds, canonical.units);
    const totalMainCount = Math.max(
      Array.isArray(convergedGrpNode.group?.linkedSessionIds) ? convergedGrpNode.group.linkedSessionIds.length : 0,
      sunParticipantIds.length,
      canonical.units.length,
    );
    const sunNode = {
      ...convergedGrpNode,
      orbitalTier: 'sun',
      isConvergedHub: true,
      participantSessionIds: sunParticipantIds,
      participantSessions: sunParticipantSessions,
      sub: `${convergedGrpNode.sub} · ${t('orchConvergedHubBadge').replace('{count}', String(totalMainCount))}`,
      x: Math.round(cx - sunW / 2),
      y: Math.round(cy - sunH / 2),
      w: sunW,
      h: sunH,
    };

    const allSubsystems = canonical.units.map((unit) => {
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
      const linkedDebateId = unit.linkedDebateIds?.[0] || convergedGrpNode.group?.id || '';
      const curSuffix = unit.isCurrent ? ` · ${t('sessionPickerCurrentTag')}` : '';

      const pNode = {
        id: unit.isCurrent ? 'main:hub' : `peer:${unit.id}`,
        sessionId: unit.id,
        isCurrentSession: Boolean(unit.isCurrent),
        kind: unit.isCurrent ? 'main' : 'peer-main',
        role: 'main',
        orbitalTier: 'planet',
        visualState: unit.isTurnActive
          ? 'live'
          : (isQueued || isGateWarn)
            ? 'warn'
            : (unit.isLive !== false ? 'main-idle' : 'muted'),
        tone: unit.isTurnActive ? 'live' : (isQueued || isGateWarn) ? 'warn' : 'idle',
        dotTone: unit.isTurnActive
          ? 'pass'
          : (isQueued || isGateWarn)
            ? 'warn'
            : (unit.isLive !== false ? 'accent' : 'idle'),
        title: `${wsTag}${cleanUnitTitle}${curSuffix}`,
        sub: `${stateLabel}${unit.turnCount > 0 ? ` · #${unit.turnCount}` : ''}${receiptSuffix}`,
        detail: `${unit.isCurrent ? t('orchMainLabel') : t('orchPeerMainLabel')} · ${wsTag}${cleanUnitTitle} · ${stateLabel}${receiptSuffix}`,
        peer: unit,
        mainInfo: unit.isCurrent ? mainInfo : null,
        linkedDebateId,
        actionable: !unit.isCurrent && Boolean(linkedDebateId),
      };

      const pMoons = [];
      for (const tr of (unit.triggers || []).slice(0, 3)) {
        const isLive = Boolean(tr.running || tr.patrolEnabled);
        const isDone = !isLive && (tr.lastVerdict === 'DONE' || (tr.patrolMaxRuns > 0 && (tr.patrolRunCount ?? 0) >= tr.patrolMaxRuns));
        if (activeOnly && isDone) continue;
        const isBot = Boolean(tr.isBot);
        pMoons.push({
          id: unit.isCurrent ? `trigger:${tr.id}` : `peer-trig:${unit.id}:${tr.id}`,
          kind: unit.isCurrent ? (isBot ? 'bot' : 'patrol') : (isBot ? 'peer-bot' : 'peer-patrol'),
          role: 'driver',
          visualState: isLive ? 'live' : 'muted',
          tone: isLive ? 'live' : 'idle',
          dotTone: isLive ? 'pass' : 'idle',
          current: unit.isCurrent && tr.id === activeAutoId,
          title: cleanDisplayTitle(tr.topic) || t(isBot ? 'botAgentName' : 'patrolAgentName'),
          sub: `${t(isBot ? 'orchUnitBot' : 'orchUnitPatrol')} · ${tr.patrolRunCount ?? 0}/${tr.patrolMaxRuns || 10}`,
          detail: `${wsTag}${t(isBot ? 'modeBot' : 'modePatrol')} · ${tr.patrolRunCount ?? 0}/${tr.patrolMaxRuns || 10}`,
          item: tr,
          linkedDebateId,
          actionable: unit.isCurrent ? true : Boolean(linkedDebateId),
        });
      }
      for (const sc of (unit.sidechats || []).slice(0, 3)) {
        const isErr = !sc.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sc.lastEndReason);
        if (activeOnly && !sc.isTurnActive && !isErr) continue;
        const scTitle = cleanDisplayTitle(sc.title) || t('orchSidechatUntitled');
        pMoons.push({
          id: unit.isCurrent ? `side:${sc.id}` : `peer-side:${sc.id}`,
          kind: 'sidechat',
          role: 'sidechat',
          visualState: sc.isTurnActive ? 'live' : isErr ? 'critical' : 'muted',
          tone: sc.isTurnActive ? 'live' : isErr ? 'critical' : 'idle',
          dotTone: sc.isTurnActive ? 'pass' : isErr ? 'critical' : 'idle',
          title: `${t('orchUnitSidechat')} · ${scTitle}`,
          sub: sc.isTurnActive ? t('orchSubRunning') : t('orchSubDone'),
          detail: `${wsTag}${t('orchUnitSidechat')} · ${scTitle}`,
          sidechat: sc,
          actionable: Boolean(canOpenSidechat),
        });
      }
      for (const sub of (unit.subagents || []).slice(0, 3)) {
        const isErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
        if (activeOnly && !sub.isTurnActive && !isErr) continue;
        const subTitle = cleanDisplayTitle(sub.title) || sub.agentPreset || sub.id.slice(0, 8);
        pMoons.push({
          id: unit.isCurrent ? `sub:${sub.id}` : `peer-sub:${sub.id}`,
          kind: 'subagent',
          role: 'subagent',
          visualState: sub.isTurnActive ? 'live' : isErr ? 'critical' : 'muted',
          tone: sub.isTurnActive ? 'live' : isErr ? 'critical' : 'idle',
          dotTone: sub.isTurnActive ? 'pass' : isErr ? 'critical' : 'idle',
          title: subTitle,
          sub: sub.isTurnActive ? t('orchSubRunning') : t('orchSubDone'),
          detail: `${wsTag}${t('orchUnitSub')} · ${subTitle}`,
          subagent: sub,
          actionable: Boolean(canOpenSubagent),
        });
      }
      if (unit.supervise?.active) {
        const rawSv = unit.supervise.lastVerdict || 'PASS';
        const sv = rawSv === 'IDLE' ? 'PASS' : rawSv;
        pMoons.push({
          id: unit.isCurrent ? 'supervise:hub' : `peer-sup:${unit.id}`,
          kind: unit.isCurrent ? 'supervise' : 'peer-supervise',
          role: 'supervise',
          visualState: sv === 'CRITICAL' ? 'critical' : sv === 'WARN' ? 'warn' : 'pass',
          tone: sv === 'CRITICAL' ? 'critical' : sv === 'WARN' ? 'warn' : 'live',
          dotTone: sv === 'CRITICAL' ? 'critical' : sv === 'WARN' ? 'warn' : 'pass',
          title: t('orchSuperviseTitle'),
          sub: sv,
          detail: `${wsTag}${t('orchSuperviseTitle')} · ${sv}`,
          linkedDebateId,
          actionable: unit.isCurrent ? true : Boolean(linkedDebateId),
        });
      }
      const pGroupMoons = [];
      for (const g of (unit.groups || []).slice(0, 4)) {
        if (!g || g.id === sunNode.group?.id) continue;
        const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
        const gPaused = g.phase === 'paused';
        const isDone = !gLive && !gPaused && ['completed', 'aborted'].includes(g.phase);
        if (activeOnly && isDone) continue;
        const phaseShort = getDebatePhaseLabel(g.phase, t);
        const cleanGroupTopic = cleanDisplayTitle(g.topic) || t('orchUnitGroup');
        const isContractSrc = Boolean(
          (unit.supervise?.sourceDebateId && unit.supervise.sourceDebateId === g.id)
          || (unit.isCurrent && contractSourceId && contractSourceId === g.id),
        );
        pGroupMoons.push({
          id: unit.isCurrent ? `group:${g.id}` : `peer-grp:${unit.id}:${g.id}`,
          kind: 'group',
          role: 'collab',
          visualState: gPaused ? 'warn' : (gLive || isContractSrc ? 'live' : 'muted'),
          tone: gLive ? 'live' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
          dotTone: gLive ? 'pass' : gPaused ? 'warn' : isContractSrc ? 'accent' : 'idle',
          current: unit.isCurrent && g.id === activeCollabId,
          title: `${t('orchUnitGroup')} · ${cleanGroupTopic}`,
          sub: `${g.turnCount ?? 0}/${g.maxTurns ?? 6} · ${phaseShort}`,
          detail: `${wsTag}${t('orchUnitGroup')} · ${cleanGroupTopic} (${g.membersCount || 2}) · ${phaseShort}`,
          group: g,
          gLive,
          gPaused,
          actionable: true,
        });
      }

      return {
        planet: pNode,
        companionMoons: pMoons,
        groupMoons: pGroupMoons,
        label: `${unit.workspaceLabel || (unit.isCurrent ? t('orchUnitMain') : t('orchPeerMainLabel'))} · ${cleanUnitTitle}${curSuffix}`,
        isCurrent: Boolean(unit.isCurrent),
      };
    });

    const K = allSubsystems.length;
    const Rx = Math.min(390, 260 + K * 28);
    const Ry = Math.min(255, 168 + K * 22);
    const orbitalNodes = [sunNode];
    const orbitalEdges = [];
    const clusterPods = [];

    allSubsystems.forEach((sys, idx) => {
      const theta = Math.PI / 2 + (idx * Math.PI * 2) / K;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const px = Math.round(cx + Rx * cosT - planetW / 2);
      const py = Math.round(cy + Ry * sinT - planetH / 2);

      const placedPlanet = { ...sys.planet, x: px, y: py, w: planetW, h: planetH };
      orbitalNodes.push(placedPlanet);

      orbitalEdges.push({
        id: `e_orb_sun_${placedPlanet.id}`,
        from: placedPlanet.id,
        to: sunNode.id,
        ownerSessionId: placedPlanet.sessionId,
        targetSunId: sunNode.id,
        role: 'collab',
        visualState: sunNode.visualState,
        tone: sunNode.gLive ? 'live' : 'accent',
        animated: Boolean(sunNode.gLive || sys.planet.visualState === 'live'),
        radialEdge: true,
        trunk: true,
      });

      const memberIds = [placedPlanet.id];
      const compMoons = sys.companionMoons.slice(0, 6);
      const grpMoons = sys.groupMoons.slice(0, 4);
      const totalItems = compMoons.length + grpMoons.length;

      if (totalItems > 0) {
        const compCols = compMoons.length >= 2 ? 2 : (compMoons.length === 1 ? 1 : 0);
        const grpCols = grpMoons.length >= 2 ? 2 : (grpMoons.length === 1 ? 1 : 0);
        const maxCols = Math.max(compCols, grpCols, 1);
        const gridW = maxCols * moonW + (maxCols - 1) * gap;
        const compRows = compCols > 0 ? Math.ceil(compMoons.length / compCols) : 0;
        const grpRows = grpCols > 0 ? Math.ceil(grpMoons.length / grpCols) : 0;
        const compH = compRows > 0 ? compRows * moonH + (compRows - 1) * gap : 0;
        const grpH = grpRows > 0 ? grpRows * moonH + (grpRows - 1) * gap : 0;
        const sectionSep = (compRows > 0 && grpRows > 0) ? 16 : 0;
        const gridH = compH + sectionSep + grpH;

        let startX;
        let startY;
        if (Math.abs(sinT) >= 0.45) {
          startX = Math.round(px + planetW / 2 - gridW / 2);
          startY = sinT >= 0 ? (py + planetH + 20) : (py - 20 - gridH);
        } else {
          startX = cosT >= 0 ? (px + planetW + 22) : (px - 22 - gridW);
          startY = Math.round(py + planetH / 2 - gridH / 2);
        }

        const placeSubBlock = (items, cols, topY) => {
          if (items.length === 0) return;
          const blockW = cols * moonW + (cols - 1) * gap;
          const blockX = startX + Math.round((gridW - blockW) / 2);
          items.forEach((m, mIdx) => {
            const col = mIdx % cols;
            const row = Math.floor(mIdx / cols);
            const mx = blockX + col * (moonW + gap);
            const my = topY + row * (moonH + gap);
            orbitalNodes.push({ ...m, orbitalTier: 'moon', ownerSessionId: placedPlanet.sessionId, x: mx, y: my, w: moonW, h: moonH });
            memberIds.push(m.id);
            orbitalEdges.push({
              id: `e_orb_moon_${m.id}`,
              from: placedPlanet.id,
              to: m.id,
              ownerSessionId: placedPlanet.sessionId,
              role: m.role || 'subagent',
              visualState: m.visualState || 'muted',
              tone: m.tone || 'idle',
              dashed: m.visualState !== 'live' && m.visualState !== 'pass',
              animated: m.visualState === 'live',
              radialEdge: true,
            });
          });
        };

        placeSubBlock(compMoons, Math.max(1, compCols), startY);
        placeSubBlock(grpMoons, Math.max(1, grpCols), startY + compH + sectionSep);
      }

      clusterPods.push({
        id: `pod_${placedPlanet.id}`,
        ownerId: placedPlanet.id,
        sessionId: placedPlanet.sessionId,
        label: sys.label,
        isCurrent: sys.isCurrent,
        memberIds,
      });
    });

    const nodeRectLookup = new Map(orbitalNodes.map(n => [n.id, n]));
    const podPorts = new Map(orbitalNodes.map(n => [n.id, { top: false, bottom: false, left: false, right: false }]));
    for (const edge of orbitalEdges) {
      const s = nodeRectLookup.get(edge.from);
      const d = nodeRectLookup.get(edge.to);
      const sp = podPorts.get(edge.from);
      const dp = podPorts.get(edge.to);
      if (!s || !d || !sp || !dp) continue;
      const dx = (d.x + d.w / 2) - (s.x + s.w / 2);
      const dy = (d.y + d.h / 2) - (s.y + s.h / 2);
      if (Math.abs(dy) >= Math.abs(dx) * 0.72) {
        if (dy >= 0) { sp.bottom = true; dp.top = true; }
        else { sp.top = true; dp.bottom = true; }
      } else if (dx >= 0) {
        sp.right = true; dp.left = true;
      } else {
        sp.left = true; dp.right = true;
      }
    }
    for (const n of orbitalNodes) {
      n.ports = podPorts.get(n.id) || { top: false, bottom: false, left: false, right: false };
    }

    return {
      nodes: orbitalNodes,
      edges: orbitalEdges,
      clusterPods,
      orbitGuide: { cx, cy, rx: Rx, ry: Ry },
    };
  }

  const nodes = [];
  if (vertical) {
    const padX = 14;
    const gapX = 10;
    const rowGapY = 36;
    const usableW = Math.max(296, (containerWidth || 368) - padX * 2);
    const NODE_H = 54;
    let cursorY = 16;

    const placeGridTier = (items) => {
      if (items.length === 0) return;
      if (items.length === 1) {
        const single = { ...items[0], x: padX, y: cursorY, w: usableW, h: NODE_H };
        nodes.push(single);
        cursorY += NODE_H + rowGapY;
        return;
      }
      const cellW = Math.floor((usableW - gapX) / 2);
      items.forEach((it, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const isOddLast = idx === items.length - 1 && col === 0;
        nodes.push({
          ...it,
          x: padX + col * (cellW + gapX),
          y: cursorY + row * (NODE_H + 10),
          w: isOddLast ? usableW : cellW,
          h: NODE_H,
        });
      });
      const rows = Math.ceil(items.length / 2);
      cursorY += rows * NODE_H + (rows - 1) * 10 + rowGapY;
    };

    placeGridTier(triggerNodes);
    placeGridTier(sidechatNodes);
    nodes.push({ ...mainNode, x: padX, y: cursorY, w: usableW, h: 58 });
    cursorY += 58 + rowGapY;
    placeGridTier(subagentNodes);
    placeGridTier(collabSuperviseNodes);
  } else {
    const COL_X = [22, 248, 486];
    const NODE_W = 192;
    const CENTER_W = 202;
    const NODE_H = 54;
    const MAIN_H = 58;
    const GAP_Y = 14;
    const TIER_GAP_Y = 28;
    const PAD_TOP = 24;

    const stackH = list => (list.length === 0 ? 0 : list.length * NODE_H + (list.length - 1) * GAP_Y);
    const h0 = stackH(triggerNodes);
    const sideH = stackH(sidechatNodes);
    const subH = stackH(subagentNodes);
    const h2 = stackH(collabSuperviseNodes);

    const aboveMainH = sidechatNodes.length > 0 ? sideH + TIER_GAP_Y : 0;
    const belowMainH = subagentNodes.length > 0 ? subH + TIER_GAP_Y : 0;
    const halfMain = MAIN_H / 2;
    const topHalf = Math.max(90, Math.ceil(h0 / 2), Math.ceil(h2 / 2), aboveMainH + halfMain);
    const mainMidY = PAD_TOP + topHalf;
    const mainY = Math.round(mainMidY - halfMain);

    const placeStackAt = (list, x, startY, cardW = NODE_W, cardH = NODE_H) => {
      let y = startY;
      for (const item of list) {
        nodes.push({ ...item, x, y, w: cardW, h: cardH });
        y += cardH + GAP_Y;
      }
    };

    placeStackAt(triggerNodes, COL_X[0], Math.max(PAD_TOP, Math.round(mainMidY - h0 / 2)));
    if (sidechatNodes.length > 0) {
      placeStackAt(sidechatNodes, COL_X[1], mainY - TIER_GAP_Y - sideH, CENTER_W);
    }
    nodes.push({ ...mainNode, x: COL_X[1], y: mainY, w: CENTER_W, h: MAIN_H });
    if (subagentNodes.length > 0) {
      placeStackAt(subagentNodes, COL_X[1], mainY + MAIN_H + TIER_GAP_Y, CENTER_W);
    }
    placeStackAt(collabSuperviseNodes, COL_X[2], Math.max(PAD_TOP, Math.round(mainMidY - h2 / 2)));
    void belowMainH;
  }

  const groupNodeIdSet = new Set(visibleGroups.map(g => `group:${g.id}`));
  const edges = [];

  if (filteredTriggers.length === 0) {
    edges.push({
      id: 'e_empty_main',
      from: 'trigger:empty',
      to: 'main:hub',
      role: 'driver',
      visualState: 'off',
      dashed: true,
      tone: 'idle',
      animated: false,
    });
  } else {
    for (const item of filteredTriggers) {
      const srcId = `trigger:${item.id}`;
      const isLive = Boolean(item.running || item.patrolEnabled);
      if (item.isBot) {
        if (item.targetChannel !== 'group') {
          edges.push({
            id: `e_bot_main_${item.id}`,
            from: srcId,
            to: 'main:hub',
            role: 'driver',
            visualState: isLive ? 'live' : 'muted',
            tone: isLive ? 'live' : 'idle',
            animated: Boolean(item.running || mainInfo?.botPending),
          });
        }
        const linkedGroups = new Set([
          ...(item.targetDebateId ? [item.targetDebateId] : []),
          ...(item.linkedDebateIds || []),
        ]);
        if (item.targetChannel === 'group' && linkedGroups.size === 0 && visibleGroups[0]?.id) {
          linkedGroups.add(visibleGroups[0].id);
        }
        for (const gid of linkedGroups) {
          if (groupNodeIdSet.has(`group:${gid}`)) {
            edges.push({
              id: `e_bot_grp_${item.id}_${gid}`,
              from: srcId,
              to: `group:${gid}`,
              role: 'collab',
              visualState: isLive ? 'live' : 'muted',
              tone: isLive ? 'accent' : 'idle',
              animated: Boolean(item.running),
            });
          }
        }
      } else {
        edges.push({
          id: `e_patrol_main_${item.id}`,
          from: srcId,
          to: 'main:hub',
          role: 'driver',
          visualState: isLive ? 'live' : 'muted',
          dashed: !item.running,
          tone: isLive ? 'live' : 'idle',
          animated: Boolean(item.running),
        });
      }
    }
  }

  for (const sc of sidechats.slice(0, 6)) {
    const isSideErr = !sc.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sc.lastEndReason);
    if (activeOnly && !sc.isTurnActive && !isSideErr) continue;
    edges.push({
      id: `e_side_${sc.id}`,
      from: `side:${sc.id}`,
      to: 'main:hub',
      role: 'sidechat',
      visualState: sc.isTurnActive ? 'live' : isSideErr ? 'critical' : 'muted',
      verticalFlow: true,
      dashed: !sc.isTurnActive,
      tone: sc.isTurnActive ? 'accent' : isSideErr ? 'critical' : 'idle',
      animated: Boolean(sc.isTurnActive),
    });
  }

  for (const sub of visibleSubs) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    const fromId = sub.parentSession && subIdSet.has(sub.parentSession)
      ? `sub:${sub.parentSession}`
      : 'main:hub';
    edges.push({
      id: `e_sub_${sub.id}`,
      from: fromId,
      to: `sub:${sub.id}`,
      role: 'subagent',
      visualState: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'muted',
      verticalFlow: true,
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      animated: Boolean(sub.isTurnActive),
    });
  }

  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || isDebatePhaseRunning(g.phase));
    const gPaused = g.phase === 'paused';
    edges.push({
      id: `e_main_grp_${g.id}`,
      from: 'main:hub',
      to: `group:${g.id}`,
      role: 'collab',
      visualState: gPaused ? 'warn' : (gLive ? 'live' : 'muted'),
      tone: gLive ? 'live' : 'idle',
      animated: gLive,
    });
    if (contractSourceId === g.id) {
      edges.push({
        id: `e_contract_${g.id}`,
        from: `group:${g.id}`,
        to: 'supervise:hub',
        role: 'collab',
        visualState: 'live',
        sameTier: true,
        dashed: true,
        tone: 'accent',
        animated: false,
      });
    }
  }

  edges.push({
    id: 'e_main_sup',
    from: 'main:hub',
    to: 'supervise:hub',
    role: 'supervise',
    visualState: supVisualState,
    dashed: !superviseState.active,
    tone: supTone,
    animated: Boolean(superviseState.active && (superviseState.auditing || mainInfo?.isTurnActive)),
  });

  const portsByNode = new Map(nodes.map(n => [n.id, { top: false, bottom: false, left: false, right: false }]));
  for (const edge of edges) {
    const srcPorts = portsByNode.get(edge.from);
    const dstPorts = portsByNode.get(edge.to);
    if (!srcPorts || !dstPorts) continue;
    if (vertical || edge.verticalFlow) {
      if (vertical && edge.sameTier) {
        srcPorts.bottom = true;
        dstPorts.bottom = true;
      } else {
        srcPorts.bottom = true;
        dstPorts.top = true;
      }
    } else if (edge.sameTier) {
      srcPorts.right = true;
      dstPorts.right = true;
    } else {
      srcPorts.right = true;
      dstPorts.left = true;
    }
  }
  for (const n of nodes) {
    n.ports = portsByNode.get(n.id) || { top: false, bottom: false, left: false, right: false };
  }

  return { nodes, edges, clusterPods: [], orbitGuide: null };
}

function roundedOrthogonalPath(points, radius = 6) {
  const clean = [];
  for (const pt of points) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.5) {
      clean.push(pt);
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
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 1) {
      d += ` L ${p1[0]} ${p1[1]}`;
      continue;
    }
    const inX = Number((p1[0] - (v1x / len1) * r).toFixed(1));
    const inY = Number((p1[1] - (v1y / len1) * r).toFixed(1));
    const outX = Number((p1[0] + (v2x / len2) * r).toFixed(1));
    const outY = Number((p1[1] + (v2y / len2) * r).toFixed(1));
    d += ` L ${inX} ${inY} Q ${p1[0]} ${p1[1]} ${outX} ${outY}`;
  }
  const last = clean[clean.length - 1];
  d += ` L ${last[0]} ${last[1]}`;
  return d;
}

function hasVerticalObstacleBetween(edge, sx, sy, tx, ty, rectMap) {
  if (ty <= sy) return true;
  const minSegX = Math.min(sx, tx) - 10;
  const maxSegX = Math.max(sx, tx) + 10;
  for (const [id, r] of rectMap.entries()) {
    if (id === edge.from || id === edge.to) continue;
    if (r.x + r.w < minSegX || r.x > maxSegX) continue;
    if (r.y >= sy - 2 && r.y + r.h <= ty + 2) {
      return true;
    }
  }
  return false;
}

function computeEdgePath(edge, resolvedRects, vertical) {
  const { map: rectMap, railLeft, railRight, centerX } = resolvedRects;
  const src = rectMap.get(edge.from);
  const dst = rectMap.get(edge.to);
  if (!src || !dst) return '';

  if (edge.radialEdge) {
    const scx = src.x + src.w / 2;
    const scy = src.y + src.h / 2;
    const dcx = dst.x + dst.w / 2;
    const dcy = dst.y + dst.h / 2;
    const dx = dcx - scx;
    const dy = dcy - scy;
    if (Math.abs(dy) >= Math.abs(dx) * 0.72) {
      const sy = dy >= 0 ? src.y + src.h : src.y;
      const ty = dy >= 0 ? dst.y : dst.y + dst.h;
      const sx = Math.round(scx);
      const tx = Math.round(dcx);
      const ctrl = Math.max(24, Math.abs(ty - sy) * 0.45);
      const dir = dy >= 0 ? 1 : -1;
      return `M ${sx} ${sy} C ${sx} ${Math.round(sy + dir * ctrl)}, ${tx} ${Math.round(ty - dir * ctrl)}, ${tx} ${ty}`;
    }
    const sx = dx >= 0 ? src.x + src.w : src.x;
    const tx = dx >= 0 ? dst.x : dst.x + dst.w;
    const sy = Math.round(scy);
    const ty = Math.round(dcy);
    const ctrl = Math.max(28, Math.abs(tx - sx) * 0.45);
    const dir = dx >= 0 ? 1 : -1;
    return `M ${sx} ${sy} C ${Math.round(sx + dir * ctrl)} ${sy}, ${Math.round(tx - dir * ctrl)} ${ty}, ${tx} ${ty}`;
  }

  const sameColumnVertical = Boolean(
    edge.verticalFlow
    || (!vertical && !edge.sameTier && Math.abs((src.x + src.w / 2) - (dst.x + dst.w / 2)) < 48),
  );

  if (vertical || sameColumnVertical) {
    if (vertical && edge.sameTier && Math.abs(src.y - dst.y) < 28) {
      const sy = src.y + src.h;
      const sx = Math.round(src.x + src.w / 2);
      const ty = dst.y + dst.h;
      const tx = Math.round(dst.x + dst.w / 2);
      const loopY = Math.max(sy, ty) + 14;
      return roundedOrthogonalPath([[sx, sy], [sx, loopY], [tx, loopY], [tx, ty]], 6);
    }

    const sx = Math.round(src.x + src.w / 2);
    const sy = src.y + src.h;
    const tx = Math.round(dst.x + dst.w / 2);
    const ty = dst.y;

    if (hasVerticalObstacleBetween(edge, sx, sy, tx, ty, rectMap)) {
      const useLeftGutter = (sx + tx) / 2 <= centerX;
      const gutterX = vertical
        ? (useLeftGutter
          ? Math.min(railLeft, src.x, dst.x) - 8
          : Math.max(railRight, src.x + src.w, dst.x + dst.w) + 8)
        : (useLeftGutter
          ? Math.min(src.x, dst.x) - 10
          : Math.max(src.x + src.w, dst.x + dst.w) + 10);
      const exitY = sy + 10;
      const enterY = ty - 10;
      return roundedOrthogonalPath([
        [sx, sy],
        [sx, exitY],
        [gutterX, exitY],
        [gutterX, enterY],
        [tx, enterY],
        [tx, ty],
      ], 6);
    }

    if (Math.abs(sx - tx) < 1.5) {
      return `M ${sx} ${sy} L ${tx} ${ty}`;
    }
    const midY = Math.round((sy + ty) / 2);
    return roundedOrthogonalPath([[sx, sy], [sx, midY], [tx, midY], [tx, ty]], 6);
  }

  if (edge.sameTier && Math.abs(src.x - dst.x) < 40) {
    const sx = src.x + src.w;
    const sy = src.y + src.h * 0.65;
    const tx = dst.x + dst.w;
    const ty = dst.y + dst.h * 0.35;
    const loopX = Math.max(sx, tx) + 34;
    return `M ${sx} ${sy} C ${loopX} ${sy}, ${loopX} ${ty}, ${tx} ${ty}`;
  }

  const sx = src.x + src.w;
  const sy = src.y + src.h / 2;
  const tx = dst.x;
  const ty = dst.y + dst.h / 2;
  const dx = Math.max(40, Math.abs(tx - sx) * 0.45);
  return `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
}

const WorkflowCanvas = memo(function WorkflowCanvas({
  t,
  sessionId = '',
  busy,
  activeOnly = false,
  customNodePos = {},
  setCustomNodePos,
  activeCollabId,
  activeAutoId,
  triggerItems,
  allTriggerItems = null,
  groupItems,
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  sidechats,
  subagents,
  peerMains = [],
  canonicalMainSessions = [],
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
  recentAudits = [],
  onOpenCollab,
  onOpenAuto,
  onOpenSidechat,
  onOpenSubagent,
  onOpenQuickSetup,
  onOpenSupervise,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
}) {
  const [shellWidth, setShellWidth] = useState(368);
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState('');
  const [localDragPos, setLocalDragPos] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [hoveredNodeId, setHoveredNodeId] = useState('');
  const hoveredNodeIdRef = useRef(hoveredNodeId);
  hoveredNodeIdRef.current = hoveredNodeId;
  const pendingResizeFitRef = useRef(false);

  const shellRef = useRef(null);
  const stageRef = useRef(null);
  const dragRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const viewportRef = useRef(viewport);
  const localDragPosRef = useRef(null);
  const wheelCommitTimerRef = useRef(null);

  const applyStageTransform = useCallback((vp) => {
    const el = stageRef.current;
    if (el) {
      el.style.transform = `translate3d(${Math.round(vp.x)}px, ${Math.round(vp.y)}px, 0) scale(${vp.scale})`;
    }
  }, []);

  const commitViewport = useCallback((next) => {
    viewportRef.current = next;
    applyStageTransform(next);
    setViewport(next);
  }, [applyStageTransform]);

  const viewportCoalescerRef = useRef(null);
  if (!viewportCoalescerRef.current) {
    viewportCoalescerRef.current = createRafCoalescer(() => {
      applyStageTransform(viewportRef.current);
    });
  }

  const nodeDragCoalescerRef = useRef(null);
  if (!nodeDragCoalescerRef.current) {
    nodeDragCoalescerRef.current = createRafCoalescer(() => {
      setLocalDragPos(localDragPosRef.current);
    });
  }

  useEffect(() => () => {
    viewportCoalescerRef.current?.cancel();
    nodeDragCoalescerRef.current?.cancel();
    if (wheelCommitTimerRef.current !== null) {
      clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = null;
    }
  }, []);

  const vertical = shellWidth < 600;
  const orientPrefix = vertical ? 'v:' : 'h:';
  const canOpenSidechat = typeof onOpenSidechat === 'function';
  const canOpenSubagent = typeof onOpenSubagent === 'function';

  const hasCustomInOrient = useMemo(
    () => Object.keys(customNodePos).some(k => k.startsWith(orientPrefix)),
    [customNodePos, orientPrefix],
  );
  const hasCustomRef = useRef(hasCustomInOrient);
  hasCustomRef.current = hasCustomInOrient;

  const customPosRef = useRef(customNodePos);
  customPosRef.current = customNodePos;

  const graph = useMemo(() => buildWorkflowGraph({
    t,
    sessionId,
    vertical,
    activeOnly,
    containerWidth: shellWidth,
    activeCollabId,
    activeAutoId,
    triggerItems,
    allTriggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    sidechats,
    subagents,
    peerMains,
    canonicalMainSessions,
    canOpenSidechat,
    canOpenSubagent,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    recentAudits,
  }), [
    t,
    sessionId,
    vertical,
    activeOnly,
    shellWidth,
    activeCollabId,
    activeAutoId,
    triggerItems,
    allTriggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    sidechats,
    subagents,
    peerMains,
    canonicalMainSessions,
    canOpenSidechat,
    canOpenSubagent,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    recentAudits,
  ]);

  const nodesRef = useRef(graph.nodes);
  nodesRef.current = graph.nodes;

  const resolvedRects = useMemo(() => {
    const map = new Map();
    let minX = 0;
    let minY = 0;
    let maxX = 360;
    let maxY = 260;
    let railLeft = Infinity;
    let railRight = -Infinity;

    for (const n of graph.nodes) {
      const posKey = `${orientPrefix}${n.id}`;
      const override = (localDragPos && localDragPos.key === posKey)
        ? localDragPos
        : customNodePos[posKey];
      const x = override ? override.x : n.x;
      const y = override ? override.y : n.y;
      map.set(n.id, { x, y, w: n.w, h: n.h });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + n.w > maxX) maxX = x + n.w;
      if (y + n.h > maxY) maxY = y + n.h;
      if (x < railLeft) railLeft = x;
      if (x + n.w > railRight) railRight = x + n.w;
    }

    if (!Number.isFinite(railLeft)) {
      railLeft = 14;
      railRight = 354;
    }

    if (graph.orbitGuide) {
      const { cx, cy, rx, ry } = graph.orbitGuide;
      if (cx - rx < minX) minX = cx - rx;
      if (cy - ry < minY) minY = cy - ry;
      if (cx + rx > maxX) maxX = cx + rx;
      if (cy + ry > maxY) maxY = cy + ry;
    }

    const resolvedPods = (graph.clusterPods || []).map((pod) => {
      let pMinX = Infinity;
      let pMinY = Infinity;
      let pMaxX = -Infinity;
      let pMaxY = -Infinity;
      for (const mid of pod.memberIds || []) {
        const r = map.get(mid);
        if (!r) continue;
        if (r.x < pMinX) pMinX = r.x;
        if (r.y < pMinY) pMinY = r.y;
        if (r.x + r.w > pMaxX) pMaxX = r.x + r.w;
        if (r.y + r.h > pMaxY) pMaxY = r.y + r.h;
      }
      if (!Number.isFinite(pMinX)) return null;
      const podPadX = 12;
      const podPadTop = 16;
      const podPadBottom = 11;
      const px = pMinX - podPadX;
      const py = pMinY - podPadTop;
      const pw = (pMaxX - pMinX) + podPadX * 2;
      const ph = (pMaxY - pMinY) + podPadTop + podPadBottom;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px + pw > maxX) maxX = px + pw;
      if (py + ph > maxY) maxY = py + ph;
      return { ...pod, x: px, y: py, w: pw, h: ph };
    }).filter(Boolean);

    const pad = 42;
    const svgMinX = Math.min(0, minX - pad);
    const svgMinY = Math.min(0, minY - pad);
    const svgMaxX = maxX + pad;
    const svgMaxY = maxY + pad;
    const svgW = Math.max(1, svgMaxX - svgMinX);
    const svgH = Math.max(1, svgMaxY - svgMinY);

    return {
      map,
      pods: resolvedPods,
      railLeft,
      railRight,
      centerX: (railLeft + railRight) / 2,
      svgMinX,
      svgMinY,
      svgW,
      svgH,
    };
  }, [graph.nodes, graph.clusterPods, graph.orbitGuide, customNodePos, localDragPos, orientPrefix]);

  const fitView = useCallback((overridePos = null) => {
    const el = shellRef.current;
    if (!el) return;
    const cw = el.clientWidth || 368;
    const ch = el.clientHeight || 360;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const lookup = overridePos !== null ? overridePos : (customPosRef.current || {});
    for (const n of nodesRef.current) {
      const p = lookup[`${orientPrefix}${n.id}`] || n;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + n.w > maxX) maxX = p.x + n.w;
      if (p.y + n.h > maxY) maxY = p.y + n.h;
    }
    if (!Number.isFinite(minX)) return;
    const gw = Math.max(240, maxX - minX);
    const gh = Math.max(160, maxY - minY);
    const pad = 16;
    const scale = Math.min(1, Math.max(CANVAS_MIN_SCALE, Math.min((cw - pad * 2) / gw, (ch - pad * 2) / gh)));
    const x = Math.round((cw - gw * scale) / 2 - minX * scale);
    const y = Math.max(8, Math.round((ch - gh * scale) / 2 - minY * scale));
    commitViewport({ x, y, scale: Number(scale.toFixed(3)) });
  }, [orientPrefix, commitViewport]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    if (el.clientWidth > 120) setShellWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width || el.clientWidth;
      if (w > 120) setShellWidth(Math.round(w));
      if (userAdjustedRef.current || hasCustomRef.current) return;
      if (hoveredNodeIdRef.current) {
        pendingResizeFitRef.current = true;
        return;
      }
      fitView();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitView]);

  useEffect(() => {
    if (!hoveredNodeId && pendingResizeFitRef.current && !userAdjustedRef.current && !hasCustomRef.current) {
      pendingResizeFitRef.current = false;
      fitView();
    }
  }, [hoveredNodeId, fitView]);

  const nodeSignature = `${orientPrefix}${graph.nodes.map(n => n.id).join('|')}`;
  useEffect(() => {
    if (!userAdjustedRef.current && !hasCustomRef.current) {
      fitView();
    }
  }, [nodeSignature, fitView]);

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
      const nextScale = Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      viewportRef.current = {
        scale: nextScale,
        x: Math.round(cx - (cx - prev.x) * ratio),
        y: Math.round(cy - (cy - prev.y) * ratio),
      };
      viewportCoalescerRef.current.schedule();
      if (wheelCommitTimerRef.current !== null) {
        clearTimeout(wheelCommitTimerRef.current);
      }
      wheelCommitTimerRef.current = setTimeout(() => {
        wheelCommitTimerRef.current = null;
        viewportCoalescerRef.current.flush();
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
  }, []);

  const startCanvasPan = (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target.closest('.dad-wf-toolbar') || ev.target.closest('.dad-wf-inspector')) return;
    dragRef.current = {
      mode: 'pan',
      startX: ev.clientX,
      startY: ev.clientY,
      origX: viewportRef.current.x,
      origY: viewportRef.current.y,
      moved: false,
    };
    setIsPanning(true);
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
  };

  const startNodeInteraction = (ev, node, rect) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragRef.current = {
      mode: 'node',
      posKey: `${orientPrefix}${node.id}`,
      nodeId: node.id,
      nodeKind: node.kind,
      startX: ev.clientX,
      startY: ev.clientY,
      origX: rect.x,
      origY: rect.y,
      moved: false,
    };
    localDragPosRef.current = null;
    setDraggingNodeId(node.id);
    shellRef.current?.setPointerCapture?.(ev.pointerId);
  };

  const handlePointerMove = (ev) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = ev.clientX - d.startX;
    const dy = ev.clientY - d.startY;
    if (d.mode === 'pan') {
      if (Math.hypot(dx, dy) >= 3) {
        d.moved = true;
        userAdjustedRef.current = true;
      }
      if (d.moved) {
        viewportRef.current = {
          ...viewportRef.current,
          x: Math.round(d.origX + dx),
          y: Math.round(d.origY + dy),
        };
        viewportCoalescerRef.current.schedule();
      }
    } else if (d.mode === 'node') {
      if (!d.moved && Math.hypot(dx, dy) >= 3) {
        d.moved = true;
        userAdjustedRef.current = true;
      }
      if (d.moved && typeof setCustomNodePos === 'function') {
        const sc = viewportRef.current.scale || 1;
        const nextX = Math.round(d.origX + dx / sc);
        const nextY = Math.round(d.origY + dy / sc);
        localDragPosRef.current = { key: d.posKey, x: nextX, y: nextY };
        nodeDragCoalescerRef.current.schedule();
      }
    }
  };

  const finishDrag = (ev) => {
    const d = dragRef.current;
    dragRef.current = null;
    setIsPanning(false);
    setDraggingNodeId('');
    try {
      if (ev?.pointerId !== undefined) shellRef.current?.releasePointerCapture?.(ev.pointerId);
    } catch {
      // Ignore if pointer was not captured.
    }
    if (!d) return;
    if (d.mode === 'pan') {
      if (d.moved) {
        viewportCoalescerRef.current.flush();
        setViewport({ ...viewportRef.current });
      } else {
        setSelectedNodeId('');
      }
    } else if (d.mode === 'node') {
      nodeDragCoalescerRef.current.cancel();
      const finalPos = localDragPosRef.current;
      localDragPosRef.current = null;
      setLocalDragPos(null);
      if (d.moved && finalPos && typeof setCustomNodePos === 'function') {
        setCustomNodePos(prev => ({
          ...prev,
          [finalPos.key]: { x: finalPos.x, y: finalPos.y },
        }));
      } else if (!d.moved) {
        if (d.nodeKind === 'placeholder') {
          onOpenQuickSetup('bot');
        } else {
          setSelectedNodeId(prev => (prev === d.nodeId ? '' : d.nodeId));
        }
      }
    }
  };

  const handleResetLayout = () => {
    userAdjustedRef.current = false;
    localDragPosRef.current = null;
    setLocalDragPos(null);
    if (typeof setCustomNodePos === 'function') {
      setCustomNodePos((prev) => {
        const next = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!k.startsWith(orientPrefix)) next[k] = v;
        }
        return next;
      });
    }
    fitView({});
  };

  const zoomBy = (factor) => {
    const el = shellRef.current;
    const cw = (el?.clientWidth || 368) / 2;
    const ch = (el?.clientHeight || 320) / 2;
    userAdjustedRef.current = true;
    const prev = viewportRef.current;
    const nextScale = Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, Number((prev.scale * factor).toFixed(3))));
    const ratio = nextScale / prev.scale;
    commitViewport({
      scale: nextScale,
      x: Math.round(cw - (cw - prev.x) * ratio),
      y: Math.round(ch - (ch - prev.y) * ratio),
    });
  };

  const selectedNode = useMemo(
    () => graph.nodes.find(n => n.id === selectedNodeId) || null,
    [graph.nodes, selectedNodeId],
  );
  const hoveredNode = useMemo(
    () => (hoveredNodeId ? graph.nodes.find(n => n.id === hoveredNodeId) || null : null),
    [graph.nodes, hoveredNodeId],
  );
  const inspectedNode = selectedNode
    || (hoveredNode?.isConvergedHub && hoveredNode.participantSessions?.length > 0 ? hoveredNode : null);
  const isHoverPreviewOnly = Boolean(!selectedNode && inspectedNode);

  const explicitFocusNode = selectedNode || hoveredNode;
  const focusedSun = Boolean(graph.orbitGuide && explicitFocusNode?.orbitalTier === 'sun')
    ? explicitFocusNode
    : null;
  const focusedPlanet = Boolean(graph.orbitGuide && !focusedSun && explicitFocusNode?.orbitalTier === 'planet')
    ? explicitFocusNode
    : null;
  const hasOrbitalSpotlight = Boolean(focusedSun || focusedPlanet);
  const focusedSunParticipantSet = useMemo(
    () => (focusedSun ? new Set(focusedSun.participantSessionIds || []) : null),
    [focusedSun],
  );

  const isOrbitalSessionSpotlight = (sid) => {
    if (!hasOrbitalSpotlight || !sid) return false;
    if (focusedSun) return !focusedSunParticipantSet || focusedSunParticipantSet.size === 0 || focusedSunParticipantSet.has(sid);
    if (focusedPlanet) return focusedPlanet.sessionId === sid;
    return false;
  };
  const isOrbitalNodeSpotlight = (node) => {
    if (!hasOrbitalSpotlight) return false;
    if (node.orbitalTier === 'sun') {
      if (focusedSun) return focusedSun.id === node.id;
      if (focusedPlanet) {
        const pIds = Array.isArray(node.participantSessionIds) ? node.participantSessionIds : [];
        return pIds.length === 0 || pIds.includes(focusedPlanet.sessionId);
      }
      return false;
    }
    const sid = node.sessionId || node.ownerSessionId || '';
    return isOrbitalSessionSpotlight(sid);
  };
  const isOrbitalNodeDim = node => hasOrbitalSpotlight && !isOrbitalNodeSpotlight(node);
  const isOrbitalEdgeSpotlight = (edge) => {
    if (!hasOrbitalSpotlight) return false;
    if (focusedSun) {
      if (edge.targetSunId) return edge.targetSunId === focusedSun.id && isOrbitalSessionSpotlight(edge.ownerSessionId);
      return isOrbitalSessionSpotlight(edge.ownerSessionId);
    }
    if (focusedPlanet) {
      return edge.ownerSessionId === focusedPlanet.sessionId;
    }
    return false;
  };
  const isOrbitalEdgeDim = edge => hasOrbitalSpotlight && !isOrbitalEdgeSpotlight(edge);

  const openNodeTarget = node => openOrchestrationNode(node, {
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
  });

  return (
    <div
      ref={shellRef}
      className="dad-wf-shell"
      data-orbital={String(Boolean(graph.orbitGuide))}
      data-panning={String(isPanning)}
      onPointerDown={startCanvasPan}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
    >
      <CanvasViewportToolbar
        t={t}
        scale={viewport.scale}
        onZoomOut={() => zoomBy(0.88)}
        onZoomIn={() => zoomBy(1.14)}
        onReset={() => {
          userAdjustedRef.current = false;
          fitView();
        }}
        extraButtons={hasCustomInOrient ? (
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={handleResetLayout}
          >
            {t('orchResetLayout')}
          </button>
        ) : null}
      />

      <div
        ref={stageRef}
        className="dad-wf-stage"
        style={{ transform: `translate3d(${Math.round(viewport.x)}px, ${Math.round(viewport.y)}px, 0) scale(${viewport.scale})` }}
      >
        <svg
          className="dad-wf-edges"
          style={{ left: resolvedRects.svgMinX, top: resolvedRects.svgMinY }}
          width={resolvedRects.svgW}
          height={resolvedRects.svgH}
          viewBox={`${resolvedRects.svgMinX} ${resolvedRects.svgMinY} ${resolvedRects.svgW} ${resolvedRects.svgH}`}
        >
          {graph.orbitGuide && (
            <ellipse
              cx={graph.orbitGuide.cx}
              cy={graph.orbitGuide.cy}
              rx={graph.orbitGuide.rx}
              ry={graph.orbitGuide.ry}
              className="dad-wf-orbit-guide"
            />
          )}
          {graph.edges.map((edge) => {
            const d = computeEdgePath(edge, resolvedRects, vertical);
            if (!d) return null;
            const edgeSpot = isOrbitalEdgeSpotlight(edge);
            const edgeDim = isOrbitalEdgeDim(edge);
            return (
              <path
                key={edge.id}
                d={d}
                className="dad-wf-edge-path"
                data-trunk={edge.trunk ? 'true' : undefined}
                data-role={edge.role || 'main'}
                data-state={edge.visualState || 'muted'}
                data-tone={edge.tone || 'idle'}
                data-dashed={String(Boolean(!edgeSpot && edge.dashed))}
                data-animated={String(Boolean(edgeSpot || edge.animated))}
                data-spotlight={edgeSpot ? 'true' : undefined}
                data-dim={edgeDim ? 'true' : undefined}
              />
            );
          })}
        </svg>

        {(resolvedRects.pods || []).map((pod) => {
          const podSpot = hasOrbitalSpotlight && isOrbitalSessionSpotlight(pod.sessionId);
          const podDim = hasOrbitalSpotlight && !podSpot;
          return (
            <div
              key={pod.id}
              className="dad-wf-cluster-pod"
              data-current={String(Boolean(pod.isCurrent))}
              data-spotlight={podSpot ? 'true' : undefined}
              data-dim={podDim ? 'true' : undefined}
              style={{ left: pod.x, top: pod.y, width: pod.w, height: pod.h }}
            >
              <span className="dad-wf-cluster-label">{pod.label}</span>
            </div>
          );
        })}

        {graph.nodes.map((node) => {
          const rect = resolvedRects.map.get(node.id) || node;
          const actionable = isNodeActionable(node);
          const ports = node.ports || {};
          const nodeSpot = isOrbitalNodeSpotlight(node);
          const nodeDim = isOrbitalNodeDim(node);
          return (
            <div
              key={node.id}
              className="dad-wf-node"
              data-kind={node.kind}
              data-orbital-tier={node.orbitalTier || undefined}
              data-role={node.role || 'main'}
              data-state={node.visualState || 'muted'}
              data-tone={node.tone}
              data-placeholder={node.placeholder ? 'true' : undefined}
              data-current={String(Boolean(node.current))}
              data-selected={String(selectedNodeId === node.id)}
              data-spotlight={nodeSpot ? 'true' : undefined}
              data-dim={nodeDim ? 'true' : undefined}
              data-dragging={String(draggingNodeId === node.id)}
              style={{ left: rect.x, top: rect.y, width: node.w, height: node.h }}
              onMouseEnter={() => { if (!draggingNodeId) setHoveredNodeId(node.id); }}
              onMouseLeave={() => setHoveredNodeId(prev => (prev === node.id ? '' : prev))}
              onPointerDown={ev => startNodeInteraction(ev, node, rect)}
              onDoubleClick={() => openNodeTarget(node)}
            >
              {ports.top && <span className="dad-wf-port dad-wf-port-top" />}
              {ports.bottom && <span className="dad-wf-port dad-wf-port-bottom" />}
              {ports.left && <span className="dad-wf-port dad-wf-port-in" />}
              {ports.right && <span className="dad-wf-port dad-wf-port-out" />}

              <div className="dad-wf-node-head">
                {!node.placeholder && <span className="dad-sdot" data-tone={node.dotTone} />}
                <span className="dad-wf-node-title" title={node.title}>{node.title}</span>
                {actionable && (
                  <button
                    type="button"
                    className="dad-wf-node-open"
                    title={t('orchOpenDetail')}
                    aria-label={`${t('orchJumpBtn')} ${node.title}`}
                    onPointerDown={ev => ev.stopPropagation()}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      openNodeTarget(node);
                    }}
                  >
                    →
                  </button>
                )}
              </div>
              <div className="dad-wf-node-sub" title={node.detail || node.sub}>
                {node.countdownAt ? (
                  <>
                    <CountdownBadge targetAt={node.countdownAt} />
                    {node.countdownSuffix}
                  </>
                ) : (
                  node.sub
                )}
              </div>
            </div>
          );
        })}
      </div>

      {inspectedNode && (
        <div
          className="dad-wf-inspector"
          data-role={inspectedNode.role || 'main'}
          data-state={inspectedNode.visualState || 'muted'}
          data-hover-preview={isHoverPreviewOnly ? 'true' : undefined}
          onPointerDown={e => e.stopPropagation()}
        >
          <div className="dad-space-between">
            <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
              <span className="dad-sdot" data-tone={inspectedNode.dotTone} />
              <span className="dad-label dad-truncate">{inspectedNode.title}</span>
            </div>

            {!isHoverPreviewOnly && (
              <OrchNodeActions
                t={t}
                busy={busy}
                node={inspectedNode}
                superviseState={superviseState}
                onPatchPatrol={onPatchPatrol}
                onContinueDebate={onContinueDebate}
                onToggleSupervise={onToggleSupervise}
                onAuditNow={onAuditNow}
                onCancelPendingHandoff={onCancelPendingHandoff}
                onCopyActionText={onCopyActionText}
                onOpenNode={openNodeTarget}
                onClose={() => setSelectedNodeId('')}
              />
            )}
          </div>
          <div className="dad-subtle">
            {inspectedNode.countdownAt ? (
              <>
                <CountdownBadge targetAt={inspectedNode.countdownAt} />
                {inspectedNode.countdownSuffix}
              </>
            ) : (
              inspectedNode.detail
            )}
          </div>
          {Array.isArray(inspectedNode.participantSessions) && inspectedNode.participantSessions.length > 0 && (
            <LinkedSessionChips t={t} sessions={inspectedNode.participantSessions} />
          )}
        </div>
      )}
    </div>
  );
});

export const OrchestrationView = memo(function OrchestrationView({
  t,
  sessionId = '',
  busy,
  defaultOrchMode,
  defaultColorful,
  initialFocusedDomainId = '',
  customNodePos = {},
  setCustomNodePos,
  activeCollabId,
  activeAutoId,
  recentDebates,
  sessionOrch,
  superviseState,
  activeVerdict,
  contractObjective,
  activeContractMeta,
  recentAudits,
  onOpenCollab,
  onOpenAuto,
  onOpenSidechat,
  onOpenSubagent,
  onLocateMainCheckpoint,
  onOpenQuickSetup,
  onOpenSupervise,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
  onCancelPendingHandoff,
  onCopyActionText,
}) {
  const [viewMode, setViewMode] = useState(() => readInitialOrchMode(defaultOrchMode));
  const [colorful, setColorful] = useState(() => readInitialColorful(defaultColorful));
  const [activeOnly, setActiveOnly] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const subbarRef = useRef(null);
  const orchShellRef = useRef(null);
  const docVisible = useDocumentVisible();
  const shellInView = useElementInView(orchShellRef);
  const animPaused = !docVisible || !shellInView;
  useDismissiblePopover(quickAddOpen, setQuickAddOpen, subbarRef);

  const selectViewMode = useCallback((nextMode) => {
    setViewMode(nextMode);
    persistOrchMode(nextMode);
  }, []);

  const toggleColorful = useCallback(() => {
    setColorful((prev) => {
      const next = !prev;
      persistColorful(next);
      return next;
    });
  }, []);

  const mainInfo = sessionOrch?.main || null;
  const effectiveSessionId = sessionId || mainInfo?.id || '';
  const allTriggerItems = useMemo(
    () => recentDebates.filter(d => d.isPatrol),
    [recentDebates],
  );
  const triggerItems = useMemo(
    () => allTriggerItems.filter(d => (!d.sessionId || !effectiveSessionId || d.sessionId === effectiveSessionId)),
    [allTriggerItems, effectiveSessionId],
  );
  const clusterSessionIds = useMemo(() => {
    const ids = new Set();
    if (effectiveSessionId) ids.add(effectiveSessionId);
    for (const p of (sessionOrch?.peerMains || [])) {
      if (p?.id) ids.add(p.id);
    }
    for (const c of (sessionOrch?.canonicalMainSessions || [])) {
      if (c?.id) ids.add(c.id);
    }
    return ids;
  }, [effectiveSessionId, sessionOrch?.peerMains, sessionOrch?.canonicalMainSessions]);

  const groupItems = useMemo(
    () => recentDebates.filter(d => !d.isPatrol && (
      !d.sessionId
      || !effectiveSessionId
      || d.sessionId === effectiveSessionId
      || (Array.isArray(d.linkedSessionIds) && d.linkedSessionIds.includes(effectiveSessionId))
      || (
        Array.isArray(d.linkedSessionIds)
        && d.linkedSessionIds.length >= 2
        && d.linkedSessionIds.some(sid => clusterSessionIds.has(sid))
      )
    )),
    [recentDebates, effectiveSessionId, clusterSessionIds],
  );
  const contractSourceId = activeContractMeta?.sourceDebateId || '';

  const sidechats = sessionOrch?.sidechats || EMPTY_ORCH_LIST;
  const subagents = sessionOrch?.subagents || EMPTY_ORCH_LIST;
  const peerMains = sessionOrch?.peerMains || EMPTY_ORCH_LIST;
  const canonicalMainSessions = sessionOrch?.canonicalMainSessions || EMPTY_ORCH_LIST;
  const mainVerdict = mainInfo?.isTurnActive
    ? 'PASS'
    : (mainInfo?.askedUser || mainInfo?.planActive || mainInfo?.exitedPlan)
      ? 'WARN'
      : 'IDLE';
  const mainStatusLabel = mainInfo?.isTurnActive
    ? t('orchMainRunning').replace('{turn}', String(mainInfo.turnCount || 1))
    : mainInfo?.askedUser
      ? t('orchMainYieldAsk')
      : (mainInfo?.planActive || mainInfo?.exitedPlan)
        ? t('orchMainYieldPlan')
        : mainInfo?.botPending
          ? t('orchMainBotPending')
          : t('orchMainIdle');

  const timelineEvents = useMemo(() => {
    const merged = [];
    for (const ev of sessionOrch?.events || []) {
      merged.push({
        id: ev.id,
        unit: ev.unit === 'sidechat' ? 'sidechat' : ev.unit === 'subagent' ? 'subagent' : 'main',
        text: ev.text,
        createdAt: ev.createdAt || '',
        debateId: ev.debateId || '',
        sidechatId: ev.sidechatId || '',
        subagentId: ev.subagentId || '',
        parentSession: ev.parentSession || '',
        isAuto: false,
      });
    }
    for (const d of recentDebates) {
      for (const m of d.milestones || []) {
        merged.push({
          id: m.id,
          unit: d.isBot ? 'bot' : d.isPatrol ? 'patrol' : 'group',
          text: m.text,
          createdAt: m.createdAt || d.updatedAt || '',
          debateId: m.linkedDebateId || m.debateId || d.id,
          mainCheckpoint: m.mainCheckpoint || null,
          isAuto: Boolean(d.isPatrol && !m.linkedDebateId),
        });
      }
    }
    for (const a of (recentAudits || []).slice(0, 10)) {
      merged.push({
        id: `audit_${a.id}`,
        unit: 'supervise',
        text: `[${a.verdict}] ${a.summary || ''}`,
        createdAt: a.timestamp || '',
        isSupervise: true,
      });
    }
    return merged
      .sort((x, y) => (Date.parse(y.createdAt || '') || 0) - (Date.parse(x.createdAt || '') || 0))
      .slice(0, 24);
  }, [sessionOrch?.events, recentDebates, recentAudits]);

  const latestMainCheckpoint = useMemo(
    () => timelineEvents.find(ev => ev.mainCheckpoint)?.mainCheckpoint || null,
    [timelineEvents],
  );

  const isNovelMode = viewMode === 'metro' || viewMode === 'synapse';

  const orchModel = useMemo(() => {
    if (!isNovelMode) return null;
    return buildOrchestrationModel({
      t,
      sessionId: effectiveSessionId,
      activeOnly,
      maxDonePerKind: 2,
      activeCollabId,
      activeAutoId,
      triggerItems,
      allTriggerItems,
      groupItems,
      mainInfo,
      mainVerdict,
      mainStatusLabel,
      sidechats,
      subagents,
      peerMains,
      canonicalMainSessions,
      canOpenSidechat: typeof onOpenSidechat === 'function',
      canOpenSubagent: typeof onOpenSubagent === 'function',
      canLocateCheckpoint: typeof onLocateMainCheckpoint === 'function',
      latestMainCheckpoint,
      superviseState,
      activeVerdict,
      contractObjective,
      contractSourceId,
      recentAudits,
    });
  }, [
    isNovelMode,
    t,
    effectiveSessionId,
    activeOnly,
    activeCollabId,
    activeAutoId,
    triggerItems,
    allTriggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    sidechats,
    subagents,
    peerMains,
    canonicalMainSessions,
    onOpenSidechat,
    onOpenSubagent,
    onLocateMainCheckpoint,
    latestMainCheckpoint,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
    recentAudits,
  ]);

  const hasAnyCompletedInGraph = useMemo(() => {
    if (isNovelMode) return false;
    const isTrigDone = (it) => {
      const isLive = Boolean(it.running || it.patrolEnabled || it.enabled);
      const runCount = it.patrolRunCount ?? it.runCount ?? 0;
      const maxRuns = it.patrolMaxRuns ?? it.maxRuns ?? 0;
      return !isLive && (it.lastVerdict === 'DONE' || (maxRuns > 0 && runCount >= maxRuns));
    };
    const isChildDone = item => !item.isTurnActive && !['error', 'blocked', 'max-tokens', 'aborted'].includes(item.lastEndReason);
    const isGroupDone = g => !g.running && !isDebatePhaseRunning(g.phase) && g.phase !== 'paused' && ['completed', 'aborted'].includes(g.phase);
    return triggerItems.some(isTrigDone)
      || sidechats.some(isChildDone)
      || subagents.some(isChildDone)
      || groupItems.some(isGroupDone)
      || canonicalMainSessions.some(u => (
        (u.companions?.triggers || []).some(isTrigDone)
        || (u.companions?.sidechats || []).some(isChildDone)
        || (u.companions?.subagents || []).some(isChildDone)
        || (u.companions?.groups || []).some(isGroupDone)
      ));
  }, [isNovelMode, triggerItems, sidechats, subagents, groupItems, canonicalMainSessions]);

  const hasAnyCompleted = isNovelMode ? Boolean(orchModel?.hasAnyCompleted) : hasAnyCompletedInGraph;

  const handleOpenOrchNode = useCallback(node => openOrchestrationNode(node, {
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  }), [
    onOpenAuto,
    onOpenCollab,
    onOpenSupervise,
    onOpenSidechat,
    onOpenSubagent,
    onOpenQuickSetup,
    onLocateMainCheckpoint,
  ]);

  const unitLabelOf = (unit) => {
    if (unit === 'bot') return t('orchUnitBot');
    if (unit === 'patrol') return t('orchUnitPatrol');
    if (unit === 'sidechat') return t('orchUnitSidechat');
    if (unit === 'subagent') return t('orchUnitSub');
    if (unit === 'group') return t('orchUnitGroup');
    if (unit === 'supervise') return t('orchUnitSupervise');
    return t('orchUnitMain');
  };

  const unitRoleOf = (unit) => {
    if (unit === 'bot' || unit === 'patrol') return 'driver';
    if (unit === 'sidechat') return 'sidechat';
    if (unit === 'subagent') return 'subagent';
    if (unit === 'group') return 'collab';
    if (unit === 'supervise') return 'supervise';
    return 'main';
  };

  const latestEvent = timelineEvents[0] || null;

  return (
    <div
      ref={orchShellRef}
      className="dad-orch-shell"
      data-colorful={String(colorful)}
      data-anim-paused={animPaused ? 'true' : undefined}
    >
      <div ref={subbarRef} className="dad-subbar">
        <div className="dad-text-switch" role="tablist">
          {[
            ['metro', 'orchViewMetro'],
            ['synapse', 'orchViewSynapse'],
            ['graph', 'orchViewGraph'],
          ].map(([modeId, labelKey]) => (
            <button
              key={modeId}
              type="button"
              role="tab"
              aria-selected={viewMode === modeId}
              className="dad-switch-btn"
              data-active={String(viewMode === modeId)}
              onClick={() => selectViewMode(modeId)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="dad-row-nowrap" style={{ flex: 'none' }}>
          {(hasAnyCompleted || activeOnly) && (
            <button
              type="button"
              className="dad-filter-chip"
              title={t('orchActiveOnlyTitle')}
              data-active={String(activeOnly)}
              onClick={() => setActiveOnly(v => !v)}
            >
              {t('orchActiveOnlyBtn')}
            </button>
          )}

          <button
            type="button"
            className="dad-filter-chip"
            title={t('orchColorTitle')}
            aria-pressed={colorful}
            data-active={String(colorful)}
            onClick={toggleColorful}
          >
            {t('orchColorBtn')}
          </button>

          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            data-active={String(quickAddOpen)}
            onClick={() => setQuickAddOpen(v => !v)}
          >
            {t('newQuickMenu')}
          </button>
        </div>

        {quickAddOpen && (
          <div className="dad-popover dad-popover-right" role="menu">
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('bot'); }}
            >
              <span>{t('orchQuickAddBot')}</span>
            </button>
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('patrol'); }}
            >
              <span>{t('orchQuickAddPatrol')}</span>
            </button>
            <div className="dad-popover-sep" />
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('tasks'); }}
            >
              <span>{t('orchQuickAddGroup')}</span>
            </button>
            <button
              type="button"
              className="dad-popover-item"
              onClick={() => { setQuickAddOpen(false); onOpenQuickSetup('multi-session'); }}
            >
              <span>{t('orchQuickAddMultiSession')}</span>
            </button>
          </div>
        )}
      </div>

      {isNovelMode ? (
        <NovelOrchestrationSurface
          mode={viewMode}
          t={t}
          busy={busy}
          model={orchModel}
          superviseState={superviseState}
          initialFocusedDomainId={initialFocusedDomainId}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
          onOpenNode={handleOpenOrchNode}
        />
      ) : (
        <WorkflowCanvas
          t={t}
          sessionId={effectiveSessionId}
          busy={busy}
          activeOnly={activeOnly}
          customNodePos={customNodePos}
          setCustomNodePos={setCustomNodePos}
          activeCollabId={activeCollabId}
          activeAutoId={activeAutoId}
          triggerItems={triggerItems}
          allTriggerItems={allTriggerItems}
          groupItems={groupItems}
          mainInfo={mainInfo}
          mainVerdict={mainVerdict}
          mainStatusLabel={mainStatusLabel}
          sidechats={sidechats}
          subagents={subagents}
          peerMains={peerMains}
          canonicalMainSessions={canonicalMainSessions}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractObjective}
          contractSourceId={contractSourceId}
          recentAudits={recentAudits}
          onOpenCollab={onOpenCollab}
          onOpenAuto={onOpenAuto}
          onOpenSidechat={onOpenSidechat}
          onOpenSubagent={onOpenSubagent}
          onOpenQuickSetup={onOpenQuickSetup}
          onOpenSupervise={onOpenSupervise}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
          onCancelPendingHandoff={onCancelPendingHandoff}
          onCopyActionText={onCopyActionText}
        />
      )}

      <div className="dad-orch-drawer">
        <button
          type="button"
          className="dad-orch-drawer-toggle"
          onClick={() => setDrawerOpen(v => !v)}
        >
          <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
            <span className="dad-label">{t('orchTimelineTitle')}</span>
            {timelineEvents.length > 0 && <span className="dad-subtle">({timelineEvents.length})</span>}
            <span className="dad-subtle dad-truncate">
              {latestEvent ? `${formatShortTime(latestEvent.createdAt)} · ${latestEvent.text}` : t('orchTimelineEmpty')}
            </span>
          </div>
          <span className="dad-subtle">{drawerOpen ? '▾' : '▴'}</span>
        </button>

        {drawerOpen && (
          <div className="dad-orch-drawer-body">
            {timelineEvents.length === 0 ? (
              <div className="dad-subtle" style={{ paddingTop: 6 }}>{t('orchTimelineEmpty')}</div>
            ) : (
              timelineEvents.map(ev => (
                <div key={ev.id} className="dad-flat-row">
                  <div className="dad-space-between">
                    <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                      {ev.createdAt && <span className="dad-subtle dad-code">{formatShortTime(ev.createdAt)}</span>}
                      <span
                        className="dad-role-badge"
                        data-role={unitRoleOf(ev.unit)}
                        data-state="muted"
                      >
                        {unitLabelOf(ev.unit)}
                      </span>
                      <span className="dad-meta dad-truncate">{ev.text}</span>
                    </div>
                    <div className="dad-row-nowrap" style={{ flex: 'none' }}>
                      {ev.mainCheckpoint && typeof onLocateMainCheckpoint === 'function' && (
                        <button
                          type="button"
                          className="dad-btn-link dad-checkpoint-locate-btn"
                          title={t('locateInMainTitle')}
                          onClick={() => onLocateMainCheckpoint(ev.mainCheckpoint)}
                        >
                          {t('orchLocateMainBtn')}
                        </button>
                      )}
                      {(ev.debateId || ev.isSupervise || (ev.sidechatId && onOpenSidechat) || (ev.subagentId && onOpenSubagent)) && (
                        <button
                          type="button"
                          className="dad-btn-link"
                          onClick={() => {
                            if (ev.isSupervise) onOpenSupervise();
                            else if (ev.sidechatId && onOpenSidechat) onOpenSidechat(ev.sidechatId, '', ev.parentSession);
                            else if (ev.subagentId && onOpenSubagent) onOpenSubagent(ev.subagentId, ev.parentSession);
                            else if (ev.isAuto) onOpenAuto(ev.debateId);
                            else if (ev.debateId) onOpenCollab(ev.debateId);
                          }}
                        >
                          {t('orchJumpBtn')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
});
