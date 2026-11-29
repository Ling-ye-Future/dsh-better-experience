import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatCountdown, formatShortTime, useDismissiblePopover } from './shared.jsx';

function buildWorkflowGraph({
  t,
  nowMs,
  vertical,
  containerWidth,
  activeCollabId,
  activeAutoId,
  triggerItems,
  groupItems,
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  subagents,
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
}) {
  const triggerNodes = [];
  if (triggerItems.length === 0) {
    triggerNodes.push({
      id: 'trigger:empty',
      kind: 'placeholder',
      tone: 'idle',
      dotTone: 'idle',
      placeholder: true,
      title: t('orchEmptyTriggerNode'),
      sub: t('orchEmptyTriggerSub'),
      detail: t('orchEmptyTriggerSub'),
      hasIn: false,
      hasOut: true,
    });
  } else {
    for (const item of triggerItems) {
      const isLive = Boolean(item.running || item.patrolEnabled);
      const subText = item.running
        ? t(item.isBot ? 'phaseBotRunning' : 'phasePatrolRunning')
        : item.lastVerdict === 'DONE'
          ? `${t('orchDoneTag')} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
          : item.isBot
            ? `${t('orchUnitBot')} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
            : item.patrolEnabled
              ? `${formatCountdown(item.nextRunAt, nowMs)} · ${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 15}`
              : t('phasePatrolIdle');

      triggerNodes.push({
        id: `trigger:${item.id}`,
        kind: item.isBot ? 'bot' : 'patrol',
        tone: isLive ? 'live' : 'idle',
        dotTone: isLive ? 'pass' : 'idle',
        current: item.id === activeAutoId,
        title: item.topic || t(item.isBot ? 'botAgentName' : 'patrolAgentName'),
        sub: subText,
        detail: `${item.isBot ? t('modeBot') : t('modePatrol')} · ${subText}`,
        hasIn: Boolean(item.isBot),
        hasOut: true,
        item,
      });
    }
  }

  const toolsSummary = mainInfo?.recentTools?.length > 0
    ? ` · ${mainInfo.recentTools.slice(-3).join(', ')}`
    : '';
  const mainNode = {
    id: 'main:hub',
    kind: 'main',
    tone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'live' : 'idle',
    dotTone: mainVerdict === 'WARN' ? 'warn' : mainVerdict === 'PASS' ? 'pass' : 'idle',
    title: mainInfo?.title ? `${t('orchMainLabel')} · ${mainInfo.title}` : t('orchMainLabel'),
    sub: `${mainStatusLabel}${toolsSummary}`,
    detail: `${mainStatusLabel}${mainInfo?.recentTools?.length ? ` · ${mainInfo.recentTools.join(', ')}` : ''}`,
    hasIn: true,
    hasOut: true,
    mainInfo,
  };

  const downstreamNodes = [];
  const subIdSet = new Set(subagents.map(s => s.id));
  for (const sub of subagents.slice(0, 6)) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    const subStatus = sub.isTurnActive
      ? t('orchSubRunning')
      : isSubErr
        ? t('orchSubError').replace('{reason}', sub.lastEndReason)
        : t('orchSubDone');
    downstreamNodes.push({
      id: `sub:${sub.id}`,
      kind: 'subagent',
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      dotTone: sub.isTurnActive ? 'pass' : isSubErr ? 'critical' : 'idle',
      title: `${sub.agentPreset || 'subagent'} · ${sub.title || sub.id.slice(0, 8)}`,
      sub: `${subStatus}${sub.turnCount > 0 ? ` · #${sub.turnCount}` : ''}`,
      detail: `${t('orchUnitSub')} ${sub.title || sub.id} · ${subStatus}`,
      hasIn: true,
      hasOut: subagents.some(c => c.parentSession === sub.id),
      subagent: sub,
      isSubErr,
    });
  }

  const visibleGroups = groupItems.slice(0, 5);
  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
    const gPaused = g.phase === 'paused';
    const phaseShort = g.phase === 'blind_round'
      ? t('phaseBlind')
      : g.phase === 'free_debate'
        ? t('phaseFree')
        : g.phase === 'synthesizing'
          ? t('phaseSynth')
          : gPaused
            ? t('phasePaused')
            : g.phase === 'completed'
              ? t('phaseCompleted')
              : g.phase;
    downstreamNodes.push({
      id: `group:${g.id}`,
      kind: 'group',
      tone: gLive ? 'live' : gPaused ? 'warn' : 'idle',
      dotTone: gLive ? 'pass' : gPaused ? 'warn' : 'accent',
      current: g.id === activeCollabId,
      title: g.topic,
      sub: `${g.turnCount ?? 0}/${g.maxTurns ?? 6} · ${phaseShort}`,
      detail: `${g.topic} (${g.membersCount || 2}) · ${phaseShort}`,
      hasIn: true,
      hasOut: Boolean(contractSourceId === g.id || mainInfo?.lastHandoff?.debateId === g.id),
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
  downstreamNodes.push({
    id: 'supervise:hub',
    kind: 'supervise',
    tone: supTone,
    dotTone: supDot,
    title: t('orchSuperviseTitle'),
    sub: superviseState.active
      ? `${activeVerdict} · ${contractObjective || t('guardEval')}`
      : t('supStatusOff'),
    detail: contractObjective || t('defaultRuleSummary'),
    hasIn: true,
    hasOut: false,
  });

  const nodes = [];
  if (vertical) {
    const padX = 14;
    const gapX = 10;
    const rowGapY = 38;
    const usableW = Math.max(296, (containerWidth || 368) - padX * 2);
    const NODE_H = 54;
    let cursorY = 16;

    const placeGridTier = (items) => {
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
    nodes.push({ ...mainNode, x: padX, y: cursorY, w: usableW, h: 58 });
    cursorY += 58 + rowGapY;
    placeGridTier(downstreamNodes);
  } else {
    const COL_X = [22, 248, 486];
    const NODE_W = 192;
    const NODE_H = 54;
    const GAP_Y = 14;
    const PAD_TOP = 24;

    const stackH = list => (list.length === 0 ? 0 : list.length * NODE_H + (list.length - 1) * GAP_Y);
    const h0 = stackH(triggerNodes);
    const h1 = 58;
    const h2 = stackH(downstreamNodes);
    const maxH = Math.max(180, h0, h1, h2);

    const placeCol = (list, colIdx, totalH, cardW = NODE_W, cardH = NODE_H) => {
      let y = PAD_TOP + Math.round((maxH - totalH) / 2);
      for (const item of list) {
        nodes.push({ ...item, x: COL_X[colIdx], y, w: cardW, h: cardH });
        y += cardH + GAP_Y;
      }
    };

    placeCol(triggerNodes, 0, h0);
    placeCol([mainNode], 1, h1, 202, 58);
    placeCol(downstreamNodes, 2, h2);
  }

  const groupNodeIdSet = new Set(visibleGroups.map(g => `group:${g.id}`));
  const edges = [];

  if (triggerItems.length === 0) {
    edges.push({
      id: 'e_empty_main',
      from: 'trigger:empty',
      to: 'main:hub',
      dashed: true,
      tone: 'idle',
      animated: false,
    });
  } else {
    for (const item of triggerItems) {
      const srcId = `trigger:${item.id}`;
      const isLive = Boolean(item.running || item.patrolEnabled);
      if (item.isBot) {
        if (item.targetChannel !== 'group') {
          edges.push({
            id: `e_bot_main_${item.id}`,
            from: srcId,
            to: 'main:hub',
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
          dashed: !item.running,
          tone: isLive ? 'live' : 'idle',
          animated: Boolean(item.running),
        });
      }
    }
  }

  for (const sub of subagents.slice(0, 6)) {
    const isSubErr = !sub.isTurnActive && ['error', 'blocked', 'max-tokens', 'aborted'].includes(sub.lastEndReason);
    const fromId = sub.parentSession && subIdSet.has(sub.parentSession)
      ? `sub:${sub.parentSession}`
      : 'main:hub';
    edges.push({
      id: `e_sub_${sub.id}`,
      from: fromId,
      to: `sub:${sub.id}`,
      tone: sub.isTurnActive ? 'live' : isSubErr ? 'critical' : 'idle',
      animated: Boolean(sub.isTurnActive),
    });
  }

  for (const g of visibleGroups) {
    const gLive = Boolean(g.running || ['blind_round', 'free_debate', 'synthesizing'].includes(g.phase));
    edges.push({
      id: `e_main_grp_${g.id}`,
      from: 'main:hub',
      to: `group:${g.id}`,
      tone: gLive ? 'live' : 'idle',
      animated: gLive,
    });
    if (contractSourceId === g.id) {
      edges.push({
        id: `e_contract_${g.id}`,
        from: `group:${g.id}`,
        to: 'supervise:hub',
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
    dashed: !superviseState.active,
    tone: supTone,
    animated: Boolean(superviseState.active && (superviseState.auditing || mainInfo?.isTurnActive)),
  });

  return { nodes, edges };
}

function computeEdgePath(edge, rectMap, vertical) {
  const src = rectMap.get(edge.from);
  const dst = rectMap.get(edge.to);
  if (!src || !dst) return '';

  if (vertical) {
    if (edge.sameTier && Math.abs(src.y - dst.y) < 28) {
      const sy = src.y + src.h;
      const sx = src.x + src.w / 2;
      const ty = dst.y + dst.h;
      const tx = dst.x + dst.w / 2;
      const loopY = Math.max(sy, ty) + 22;
      return `M ${sx} ${sy} C ${sx} ${loopY}, ${tx} ${loopY}, ${tx} ${ty}`;
    }
    const sx = src.x + src.w / 2;
    const sy = src.y + src.h;
    const tx = dst.x + dst.w / 2;
    const ty = dst.y;
    const dy = Math.max(18, Math.abs(ty - sy) * 0.5);
    return `M ${sx} ${sy} C ${sx} ${sy + dy}, ${tx} ${ty - dy}, ${tx} ${ty}`;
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

function WorkflowCanvas({
  t,
  nowMs,
  busy,
  customNodePos = {},
  setCustomNodePos,
  activeCollabId,
  activeAutoId,
  triggerItems,
  groupItems,
  mainInfo,
  mainVerdict,
  mainStatusLabel,
  subagents,
  superviseState,
  activeVerdict,
  contractObjective,
  contractSourceId,
  onOpenCollab,
  onOpenAuto,
  onOpenQuickSetup,
  onOpenSupervise,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
}) {
  const [shellWidth, setShellWidth] = useState(368);
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [isPanning, setIsPanning] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState('');

  const shellRef = useRef(null);
  const dragRef = useRef(null);
  const userAdjustedRef = useRef(false);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const vertical = shellWidth < 600;
  const orientPrefix = vertical ? 'v:' : 'h:';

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
    nowMs,
    vertical,
    containerWidth: shellWidth,
    activeCollabId,
    activeAutoId,
    triggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
  }), [
    t,
    nowMs,
    vertical,
    shellWidth,
    activeCollabId,
    activeAutoId,
    triggerItems,
    groupItems,
    mainInfo,
    mainVerdict,
    mainStatusLabel,
    subagents,
    superviseState,
    activeVerdict,
    contractObjective,
    contractSourceId,
  ]);

  const nodesRef = useRef(graph.nodes);
  nodesRef.current = graph.nodes;

  const resolvedRects = useMemo(() => {
    const map = new Map();
    let maxX = 360;
    let maxY = 260;
    for (const n of graph.nodes) {
      const override = customNodePos[`${orientPrefix}${n.id}`];
      const x = override ? override.x : n.x;
      const y = override ? override.y : n.y;
      map.set(n.id, { x, y, w: n.w, h: n.h });
      if (x + n.w > maxX) maxX = x + n.w;
      if (y + n.h > maxY) maxY = y + n.h;
    }
    return { map, maxX: maxX + 36, maxY: maxY + 36 };
  }, [graph.nodes, customNodePos, orientPrefix]);

  // Decoupled from customNodePos and timer ticks so dragging a node NEVER triggers auto-reset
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
    const scale = Math.min(1, Math.max(0.55, Math.min((cw - pad * 2) / gw, (ch - pad * 2) / gh)));
    const x = Math.round((cw - gw * scale) / 2 - minX * scale);
    const y = Math.max(8, Math.round((ch - gh * scale) / 2 - minY * scale));
    setViewport({ x, y, scale: Number(scale.toFixed(3)) });
  }, [orientPrefix]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return undefined;
    if (el.clientWidth > 120) setShellWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width || el.clientWidth;
      if (w > 120) setShellWidth(Math.round(w));
      if (!userAdjustedRef.current && !hasCustomRef.current) fitView();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitView]);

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
      setViewport((prev) => {
        const factor = ev.deltaY < 0 ? 1.1 : 0.91;
        const nextScale = Math.min(1.5, Math.max(0.45, Number((prev.scale * factor).toFixed(3))));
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
  }, []);

  const startCanvasPan = (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (ev.target.closest('.dad-wf-toolbar') || ev.target.closest('.dad-wf-inspector')) return;
    dragRef.current = {
      mode: 'pan',
      startX: ev.clientX,
      startY: ev.clientY,
      origX: viewport.x,
      origY: viewport.y,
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
        setViewport(prev => ({ ...prev, x: Math.round(d.origX + dx), y: Math.round(d.origY + dy) }));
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
        setCustomNodePos(prev => ({
          ...prev,
          [d.posKey]: { x: nextX, y: nextY },
        }));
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
    if (d.mode === 'pan' && !d.moved) {
      setSelectedNodeId('');
    } else if (d.mode === 'node' && !d.moved) {
      if (d.nodeKind === 'placeholder') {
        onOpenQuickSetup('bot');
      } else {
        setSelectedNodeId(prev => (prev === d.nodeId ? '' : d.nodeId));
      }
    }
  };

  const handleResetLayout = () => {
    userAdjustedRef.current = false;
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
    setViewport((prev) => {
      const nextScale = Math.min(1.5, Math.max(0.45, Number((prev.scale * factor).toFixed(3))));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: Math.round(cw - (cw - prev.x) * ratio),
        y: Math.round(ch - (ch - prev.y) * ratio),
      };
    });
  };

  const selectedNode = useMemo(
    () => graph.nodes.find(n => n.id === selectedNodeId) || null,
    [graph.nodes, selectedNodeId],
  );

  const openNodeTarget = (node) => {
    if (!node) return;
    if (node.kind === 'bot' || node.kind === 'patrol') onOpenAuto(node.item.id);
    else if (node.kind === 'group') onOpenCollab(node.group.id);
    else if (node.kind === 'supervise') onOpenSupervise();
    else if (node.kind === 'placeholder') onOpenQuickSetup('bot');
  };

  const inPortClass = vertical ? 'dad-wf-port dad-wf-port-top' : 'dad-wf-port dad-wf-port-in';
  const outPortClass = vertical ? 'dad-wf-port dad-wf-port-bottom' : 'dad-wf-port dad-wf-port-out';

  return (
    <div
      ref={shellRef}
      className="dad-wf-shell"
      data-panning={String(isPanning)}
      onPointerDown={startCanvasPan}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
    >
      <div className="dad-wf-toolbar" onPointerDown={e => e.stopPropagation()}>
        <button type="button" className="dad-btn-ghost dad-btn-xs" onClick={() => zoomBy(0.9)} aria-label="zoom out">−</button>
        <span className="dad-wf-zoom-readout">{Math.round(viewport.scale * 100)}%</span>
        <button type="button" className="dad-btn-ghost dad-btn-xs" onClick={() => zoomBy(1.12)} aria-label="zoom in">+</button>
        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          onClick={() => {
            userAdjustedRef.current = false;
            fitView();
          }}
        >
          {t('orchFitView')}
        </button>
        {hasCustomInOrient && (
          <button
            type="button"
            className="dad-btn-ghost dad-btn-xs"
            onClick={handleResetLayout}
          >
            {t('orchResetLayout')}
          </button>
        )}
      </div>

      <div
        className="dad-wf-stage"
        style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})` }}
      >
        <svg className="dad-wf-edges" width={resolvedRects.maxX} height={resolvedRects.maxY}>
          {graph.edges.map((edge) => {
            const d = computeEdgePath(edge, resolvedRects.map, vertical);
            if (!d) return null;
            return (
              <path
                key={edge.id}
                d={d}
                className="dad-wf-edge-path"
                data-tone={edge.tone || 'idle'}
                data-dashed={String(Boolean(edge.dashed))}
                data-animated={String(Boolean(edge.animated))}
              />
            );
          })}
        </svg>

        {graph.nodes.map((node) => {
          const rect = resolvedRects.map.get(node.id) || node;
          return (
            <div
              key={node.id}
              className="dad-wf-node"
              data-kind={node.kind}
              data-tone={node.tone}
              data-placeholder={node.placeholder ? 'true' : undefined}
              data-current={String(Boolean(node.current))}
              data-selected={String(selectedNodeId === node.id)}
              data-dragging={String(draggingNodeId === node.id)}
              style={{ left: rect.x, top: rect.y, width: node.w, height: node.h }}
              onPointerDown={ev => startNodeInteraction(ev, node, rect)}
              onDoubleClick={() => openNodeTarget(node)}
            >
              {node.hasIn && <span className={inPortClass} />}
              {node.hasOut && <span className={outPortClass} />}

              <div className="dad-wf-node-head">
                {!node.placeholder && <span className="dad-sdot" data-tone={node.dotTone} />}
                <span className="dad-wf-node-title" title={node.title}>{node.title}</span>
              </div>
              <div className="dad-wf-node-sub" title={node.sub}>{node.sub}</div>
            </div>
          );
        })}
      </div>

      {selectedNode && (
        <div className="dad-wf-inspector" onPointerDown={e => e.stopPropagation()}>
          <div className="dad-space-between">
            <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
              <span className="dad-sdot" data-tone={selectedNode.dotTone} />
              <span className="dad-label dad-truncate">{selectedNode.title}</span>
            </div>

            <div className="dad-row-nowrap">
              {(selectedNode.kind === 'bot' || selectedNode.kind === 'patrol') && (
                <>
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    disabled={busy}
                    onClick={() => void onPatchPatrol({ enabled: !selectedNode.item.patrolEnabled }, selectedNode.item.id)}
                  >
                    {selectedNode.item.patrolEnabled ? t('botPauseBtn') : t('botEnableBtn')}
                  </button>
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    disabled={busy || selectedNode.item.running}
                    onClick={() => void onContinueDebate(1, true, selectedNode.item.id)}
                  >
                    {t(selectedNode.item.isBot ? 'botNowBtn' : 'patrolNowBtn')}
                  </button>
                </>
              )}
              {selectedNode.kind === 'supervise' && (
                <>
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    disabled={busy}
                    onClick={() => void onToggleSupervise()}
                  >
                    {superviseState.active ? t('superviseToggleOn') : t('superviseToggleOff')}
                  </button>
                  <button
                    type="button"
                    className="dad-btn-ghost dad-btn-xs"
                    disabled={busy || superviseState.auditing}
                    onClick={() => void onAuditNow()}
                  >
                    {t('auditNowBtn')}
                  </button>
                </>
              )}
              {['bot', 'patrol', 'group', 'supervise'].includes(selectedNode.kind) && (
                <button
                  type="button"
                  className="dad-btn-link"
                  onClick={() => openNodeTarget(selectedNode)}
                >
                  {t('orchOpenDetail')}
                </button>
              )}
              <button
                type="button"
                className="dad-btn-ghost dad-btn-xs"
                onClick={() => setSelectedNodeId('')}
                aria-label="close"
              >
                ×
              </button>
            </div>
          </div>
          <div className="dad-subtle">{selectedNode.detail}</div>
        </div>
      )}
    </div>
  );
}

export function OrchestrationView({
  t,
  nowMs,
  busy,
  defaultOrchMode = 'graph',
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
  onOpenQuickSetup,
  onOpenSupervise,
  onPatchPatrol,
  onContinueDebate,
  onToggleSupervise,
  onAuditNow,
}) {
  const [viewMode, setViewMode] = useState(defaultOrchMode);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const subbarRef = useRef(null);
  useDismissiblePopover(quickAddOpen, setQuickAddOpen, subbarRef);

  const triggerItems = useMemo(() => recentDebates.filter(d => d.isPatrol), [recentDebates]);
  const groupItems = useMemo(() => recentDebates.filter(d => !d.isPatrol), [recentDebates]);
  const contractSourceId = activeContractMeta?.sourceDebateId || '';

  const mainInfo = sessionOrch?.main || null;
  const subagents = sessionOrch?.subagents || [];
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
        unit: ev.unit === 'subagent' ? 'subagent' : 'main',
        text: ev.text,
        createdAt: ev.createdAt || '',
        debateId: ev.debateId || '',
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

  const unitLabelOf = (unit) => {
    if (unit === 'bot') return t('orchUnitBot');
    if (unit === 'patrol') return t('orchUnitPatrol');
    if (unit === 'subagent') return t('orchUnitSub');
    if (unit === 'group') return t('orchUnitGroup');
    if (unit === 'supervise') return t('orchUnitSupervise');
    return t('orchUnitMain');
  };

  const latestEvent = timelineEvents[0] || null;

  return (
    <div className="dad-orch-shell">
      <div ref={subbarRef} className="dad-subbar">
        <div className="dad-text-switch" role="tablist">
          <button
            type="button"
            className="dad-switch-btn"
            data-active={String(viewMode === 'graph')}
            onClick={() => setViewMode('graph')}
          >
            {t('orchViewGraph')}
          </button>
          <button
            type="button"
            className="dad-switch-btn"
            data-active={String(viewMode === 'list')}
            onClick={() => setViewMode('list')}
          >
            {t('orchViewList')}
          </button>
        </div>

        <button
          type="button"
          className="dad-btn-ghost dad-btn-xs"
          data-active={String(quickAddOpen)}
          onClick={() => setQuickAddOpen(v => !v)}
        >
          {t('newQuickMenu')}
        </button>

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
          </div>
        )}
      </div>

      {viewMode === 'graph' ? (
        <WorkflowCanvas
          t={t}
          nowMs={nowMs}
          busy={busy}
          customNodePos={customNodePos}
          setCustomNodePos={setCustomNodePos}
          activeCollabId={activeCollabId}
          activeAutoId={activeAutoId}
          triggerItems={triggerItems}
          groupItems={groupItems}
          mainInfo={mainInfo}
          mainVerdict={mainVerdict}
          mainStatusLabel={mainStatusLabel}
          subagents={subagents}
          superviseState={superviseState}
          activeVerdict={activeVerdict}
          contractObjective={contractObjective}
          contractSourceId={contractSourceId}
          onOpenCollab={onOpenCollab}
          onOpenAuto={onOpenAuto}
          onOpenQuickSetup={onOpenQuickSetup}
          onOpenSupervise={onOpenSupervise}
          onPatchPatrol={onPatchPatrol}
          onContinueDebate={onContinueDebate}
          onToggleSupervise={onToggleSupervise}
          onAuditNow={onAuditNow}
        />
      ) : (
        <div className="dad-body">
          <div>
            <div className="dad-section-head">
              <span>{t('orchTriggersTitle')}</span>
              <span>{triggerItems.length}</span>
            </div>
            {triggerItems.length === 0 ? (
              <div className="dad-subtle" style={{ paddingTop: 8 }}>{t('orchTriggersEmpty')}</div>
            ) : (
              triggerItems.map((item) => {
                const isLive = Boolean(item.running || item.patrolEnabled);
                return (
                  <div
                    key={item.id}
                    className="dad-flat-row dad-flat-row-interactive"
                    onClick={() => onOpenAuto(item.id)}
                  >
                    <div className="dad-space-between">
                      <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                        <span className="dad-sdot" data-tone={isLive ? 'pass' : 'idle'} />
                        <span className="dad-truncate">{item.topic}</span>
                      </div>
                      <span className="dad-subtle dad-code">
                        {item.isBot
                          ? `${item.patrolRunCount ?? 0}/${item.patrolMaxRuns || 10}`
                          : formatCountdown(item.nextRunAt, nowMs)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div>
            <div className="dad-section-head">
              <span>{t('orchMainHubTitle')}</span>
              <span>{t('orchSubagentsTitle').replace('{count}', String(subagents.length))}</span>
            </div>
            <div className="dad-flat-row">
              <div className="dad-space-between">
                <div className="dad-row-nowrap" style={{ flex: '1 1 auto' }}>
                  <span className="dad-sdot" data-verdict={mainVerdict} />
                  <span className="dad-label dad-truncate">
                    {t('orchMainLabel')}{mainInfo?.title ? ` · ${mainInfo.title}` : ''}
                  </span>
                </div>
                <span className="dad-subtle">{mainStatusLabel}</span>
              </div>
              {mainInfo?.recentTools?.length > 0 && (
                <div className="dad-subtle dad-code">{mainInfo.recentTools.join(', ')}</div>
              )}
              {subagents.map(sub => (
                <div key={sub.id} className="dad-space-between dad-subtle" style={{ paddingInlineStart: 11 }}>
                  <span className="dad-truncate">↳ {sub.agentPreset || 'subagent'} · {sub.title || sub.id.slice(0, 8)}</span>
                  <span>{sub.isTurnActive ? t('orchSubRunning') : t('orchSubDone')}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="dad-section-head">
              <span>{t('orchGroupsTitle')}</span>
            </div>
            {groupItems.slice(0, 6).map(g => (
              <div
                key={g.id}
                className="dad-flat-row dad-flat-row-interactive"
                onClick={() => onOpenCollab(g.id)}
              >
                <div className="dad-space-between">
                  <span className="dad-truncate">{g.topic}</span>
                  <span className="dad-subtle dad-code">{g.turnCount ?? 0}/{g.maxTurns ?? 6}</span>
                </div>
              </div>
            ))}
            <div className="dad-flat-row dad-flat-row-interactive" onClick={onOpenSupervise}>
              <div className="dad-space-between">
                <div className="dad-row-nowrap">
                  <span className="dad-sdot" data-verdict={activeVerdict} />
                  <span>{t('orchSuperviseTitle')}</span>
                </div>
                <span className="dad-subtle dad-code">{superviseState.active ? activeVerdict : 'OFF'}</span>
              </div>
            </div>
          </div>
        </div>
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
                      <span className="dad-subtle">{unitLabelOf(ev.unit)}</span>
                      <span className="dad-meta dad-truncate">{ev.text}</span>
                    </div>
                    {(ev.debateId || ev.isSupervise) && (
                      <button
                        type="button"
                        className="dad-btn-link"
                        onClick={() => {
                          if (ev.isSupervise) onOpenSupervise();
                          else if (ev.isAuto) onOpenAuto(ev.debateId);
                          else if (ev.debateId) onOpenCollab(ev.debateId);
                        }}
                      >
                        {t('orchJumpBtn')}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
