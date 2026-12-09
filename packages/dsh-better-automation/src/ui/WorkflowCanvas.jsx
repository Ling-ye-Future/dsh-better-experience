import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import { CANVAS_MAX_SCALE, CANVAS_MIN_SCALE, CanvasViewportToolbar, LinkedSessionChips, OrchNodeActions, isNodeActionable, openOrchestrationNode } from './orch-views.jsx';
import { CountdownBadge } from './shared.jsx';
import { buildWorkflowGraph } from './workflow-graph.js';
import { computeEdgePath } from './workflow-edge-path.js';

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
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [hoveredNodeId, setHoveredNodeId] = useState('');
  const hoveredNodeIdRef = useRef(hoveredNodeId);
  hoveredNodeIdRef.current = hoveredNodeId;
  const pendingResizeFitRef = useRef(false);

  const shellRef = useRef(null);
  const stageRef = useRef(null);
  const nodeElMapRef = useRef(new Map());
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
      const drag = localDragPosRef.current;
      if (!drag) return;
      const el = nodeElMapRef.current.get(drag.nodeId);
      if (el) {
        el.style.transform = `translate3d(${drag.dx}px, ${drag.dy}px, 0)`;
      }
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
      const override = customNodePos[posKey];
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
  }, [graph.nodes, graph.clusterPods, graph.orbitGuide, customNodePos, orientPrefix]);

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
        const deltaX = Math.round(dx / sc);
        const deltaY = Math.round(dy / sc);
        const nextX = d.origX + deltaX;
        const nextY = d.origY + deltaY;
        localDragPosRef.current = { nodeId: d.nodeId, key: d.posKey, x: nextX, y: nextY, dx: deltaX, dy: deltaY };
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
      const draggedEl = nodeElMapRef.current.get(d.nodeId);
      if (draggedEl) draggedEl.style.transform = '';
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
          const needsHoverState = Boolean(graph.orbitGuide || (node.isConvergedHub && node.participantSessions?.length > 0));
          return (
            <div
              key={node.id}
              ref={(el) => {
                if (el) nodeElMapRef.current.set(node.id, el);
                else nodeElMapRef.current.delete(node.id);
              }}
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
              onMouseEnter={needsHoverState ? () => { if (!draggingNodeId) setHoveredNodeId(node.id); } : undefined}
              onMouseLeave={needsHoverState ? () => setHoveredNodeId(prev => (prev === node.id ? '' : prev)) : undefined}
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

export { WorkflowCanvas };
