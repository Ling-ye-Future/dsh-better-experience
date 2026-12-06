import { cleanDisplayTitle, resolveCanonicalSessionUnits, resolveGroupParticipantSessionIds, resolveParticipantSessionBriefs, summarizeToolTrail } from './orch-views.jsx';
import { getDebatePhaseLabel, isDebatePhaseRunning } from './shared.jsx';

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

export { buildWorkflowGraph };
