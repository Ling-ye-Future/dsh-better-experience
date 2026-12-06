import { getDebatePhaseLabel, isDebatePhaseRunning } from './shared.jsx';
import { cleanDisplayTitle, summarizeToolTrail, isNodeActionable } from './orch-node-actions.js';
import { normalizeTriggerEntry, resolveGroupParticipantSessionIds, resolveParticipantSessionBriefs, resolveCanonicalSessionUnits } from './orch-session-units.jsx';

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
