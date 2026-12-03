import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { computeFlowLayoutRoutes, parseFlowDiagramSpec } from './flow-diagram-router.js';
import {
  useCopyFeedback,
  useDocumentVisible,
  useElementInView,
  useHostDarkTheme,
  useModalFocusRestore,
  useModalInteractions,
} from './stage-modal.js';
import { resolveWorkspaceLink } from './workspace-path.js';
import flowDiagramCss from './flow-diagram.css';

export { computeFlowLayoutRoutes, flowDiagramCss, parseFlowDiagramSpec };

const TONE_VARS = {
  primary: 'var(--dbf-primary)',
  success: 'var(--dbf-success)',
  warning: 'var(--dbf-warning)',
  error: 'var(--dbf-error)',
  muted: 'var(--dbf-muted)',
  foreground: 'var(--dbf-fg)',
};

function formatFileBadgeLabel(resolved) {
  const base = resolved.path.split('/').pop() || resolved.path;
  if (resolved.line === undefined) return base;
  if (resolved.lineEnd === undefined) return `${base}#L${resolved.line}`;
  return `${base}#L${resolved.line}-L${resolved.lineEnd}`;
}

function formatFileLinkTitle(resolved) {
  if (resolved.line === undefined) return resolved.path;
  if (resolved.lineEnd === undefined) return `${resolved.path}#L${resolved.line}`;
  return `${resolved.path}#L${resolved.line}-L${resolved.lineEnd}`;
}

function resolveNodeFileLink(rawFile, workspaceCwd, filePath) {
  if (!rawFile || !workspaceCwd) return undefined;
  const trimmed = rawFile.trim();
  const explicitRel = trimmed.startsWith('./') || trimmed.startsWith('../');
  const resolved = resolveWorkspaceLink(trimmed, {
    cwd: workspaceCwd,
    ...(explicitRel && filePath ? { filePath } : {}),
  });
  return resolved?.kind === 'file' ? resolved : undefined;
}

function FlowNodeFileButton({ resolvedLink, openFile, errorLabel, onStatusMessage }) {
  const handleClick = (event) => {
    event.stopPropagation();
    try {
      openFile(resolvedLink);
      onStatusMessage?.('');
    } catch {
      onStatusMessage?.(errorLabel || 'Unable to open file');
    }
  };
  return (
    <button
      type="button"
      className="dbf-node-file"
      data-no-stage-drag=""
      title={formatFileLinkTitle(resolvedLink)}
      onClick={handleClick}
    >
      <span>↗</span>
      <span>{formatFileBadgeLabel(resolvedLink)}</span>
    </button>
  );
}

function createCaptionStore() {
  let hoverTip = '';
  let fileError = '';
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    getOverride: () => fileError || hoverTip,
    setHoverTip(next) {
      const value = next || '';
      if (hoverTip === value) return;
      hoverTip = value;
      notify();
    },
    setFileError(next) {
      const value = next || '';
      if (fileError === value) return;
      fileError = value;
      notify();
    },
    reset() {
      if (!hoverTip && !fileError) return;
      hoverTip = '';
      fileError = '';
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const FlowBottomBar = memo(function FlowBottomBar({ store, fallbackDesc, tag }) {
  const override = useSyncExternalStore(store.subscribe, store.getOverride, store.getOverride);
  const captionText = override || fallbackDesc || '';
  if (!captionText && !tag) return null;
  return (
    <div className="dbf-bottom-bar">
      <span className="dbf-caption">{captionText}</span>
      {tag && <span className="dbf-tag">{tag}</span>}
    </div>
  );
});

const FlowDiagramSurface = memo(function FlowDiagramSurface({
  graph,
  activeView,
  setActiveView,
  scale = 1,
  zoomScaleRef,
  density = 'balanced',
  workspaceCwd,
  filePath,
  openFile,
  fileErrorLabel,
  dark,
}) {
  const rawId = useId();
  const markerPrefix = useMemo(() => `dbf-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const stageRef = useRef(null);
  const nodeRefs = useRef(new Map());
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const captionStore = useMemo(() => createCaptionStore(), []);
  const docVisible = useDocumentVisible();
  const inView = useElementInView(stageRef);
  const animPaused = !docVisible || !inView;
  const isSpacious = density === 'spacious';
  const basePadRight = isSpacious ? 34 : 30;
  const basePadBottom = isSpacious ? 26 : 22;
  const [routeState, setRouteState] = useState({
    paths: [],
    stageW: 0,
    stageH: 0,
    padBottom: basePadBottom,
  });

  const numCols = graph.columns.length;
  const views = graph.views;
  const currentView = views.find(v => v.id === activeView) || views[0];
  const isAllView = activeView === 'all';

  const nodeColLookup = useMemo(() => {
    const map = new Map();
    graph.columns.forEach((col, colIdx) => {
      col.nodes.forEach((node) => {
        map.set(node.id, colIdx);
      });
    });
    return map;
  }, [graph.columns]);

  const measureAndRoute = useCallback(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const stageRect = stageEl.getBoundingClientRect();
    if (stageRect.width < 10) return;

    const fallbackScale = zoomScaleRef?.current?.scale ?? scaleRef.current ?? 1;
    const liveScale = stageEl.offsetWidth > 0 ? stageRect.width / stageEl.offsetWidth : (fallbackScale || 1);
    const invScale = liveScale > 0 ? 1 / liveScale : 1;
    const rects = new Map();
    let maxNodeBottom = 0;
    for (const [nodeId, el] of nodeRefs.current.entries()) {
      const col = nodeColLookup.get(nodeId);
      if (!el || col === undefined) continue;
      const r = el.getBoundingClientRect();
      const left = (r.left - stageRect.left) * invScale;
      const right = (r.right - stageRect.left) * invScale;
      const top = (r.top - stageRect.top) * invScale;
      const bottom = (r.bottom - stageRect.top) * invScale;
      const w = right - left;
      const h = bottom - top;
      if (w <= 0 || h <= 0) continue;
      maxNodeBottom = Math.max(maxNodeBottom, bottom);
      rects.set(nodeId, {
        left,
        right,
        top,
        bottom,
        w,
        h,
        cx: left + w / 2,
        cy: top + h / 2,
        col,
      });
    }

    if (rects.size === 0) return;
    const computed = computeFlowLayoutRoutes({ rects, numCols, edges: graph.edges, density });
    const nextPadBottom = Math.min(
      84,
      Math.max(basePadBottom, Math.ceil(computed.requiredHeight - maxNodeBottom)),
    );
    const rawW = Math.max(stageEl.offsetWidth, computed.requiredWidth);
    const rawH = Math.max(Math.ceil(maxNodeBottom + nextPadBottom), computed.requiredHeight);

    setRouteState((prev) => {
      const samePaths = prev.paths.length === computed.paths.length
        && prev.paths.every((item, i) => item.d === computed.paths[i]?.d && item.mode === computed.paths[i]?.mode);
      if (
        samePaths
        && Math.abs(prev.stageW - rawW) <= 1
        && Math.abs(prev.stageH - rawH) <= 1
        && Math.abs(prev.padBottom - nextPadBottom) <= 1
      ) {
        return prev;
      }
      return {
        paths: computed.paths,
        stageW: rawW,
        stageH: rawH,
        padBottom: nextPadBottom,
      };
    });
  }, [basePadBottom, density, graph.edges, nodeColLookup, numCols, zoomScaleRef]);

  useEffect(() => {
    captionStore.reset();
  }, [captionStore, graph]);

  useEffect(() => {
    const stageEl = stageRef.current;
    const win = typeof window !== 'undefined' ? window : undefined;
    if (!stageEl || !win) return undefined;
    const hasRaf = typeof win.requestAnimationFrame === 'function' && typeof win.cancelAnimationFrame === 'function';
    const scheduleFrame = hasRaf
      ? cb => win.requestAnimationFrame(cb)
      : cb => setTimeout(cb, 0);
    const cancelFrame = hasRaf
      ? id => win.cancelAnimationFrame(id)
      : id => clearTimeout(id);

    let active = true;
    const safeMeasure = () => {
      if (active) measureAndRoute();
    };

    let rafId = scheduleFrame(safeMeasure);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (active) rafId = scheduleFrame(safeMeasure);
      }).catch(() => { /* Initial layout does not depend on font readiness. */ });
    }
    const ro = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
        if (!active) return;
        cancelFrame(rafId);
        rafId = scheduleFrame(safeMeasure);
      })
      : null;
    ro?.observe(stageEl);
    return () => {
      active = false;
      cancelFrame(rafId);
      ro?.disconnect();
    };
  }, [measureAndRoute, dark]);

  const orderedEdgePaths = useMemo(() => {
    const items = routeState.paths.map((edgePath) => {
      const hit = isAllView || edgePath.paths.length === 0 || edgePath.paths.includes(activeView);
      return { edgePath, hit };
    });
    // Render dimmed edges first and active edges last so active lines always cross cleanly on top
    return items.sort((a, b) => Number(a.hit) - Number(b.hit) || a.edgePath.idx - b.edgePath.idx);
  }, [activeView, isAllView, routeState.paths]);

  const showViewBar = views.length > 1 || Boolean(currentView?.badge);
  const colGapPx = isSpacious ? 52 : 36;
  const minColPx = isSpacious ? 192 : 168;
  const minStageWidth = numCols >= 3
    ? `${numCols * minColPx + (numCols - 1) * colGapPx + basePadRight}px`
    : undefined;
  const gridTemplate = `repeat(${numCols}, minmax(0, 1fr))`;

  return (
    <div className="dbf-body" data-density={density}>
      {showViewBar && (
        <div className="dbf-view-bar" data-no-stage-drag="">
          <div className="dbf-view-tabs" role={views.length > 1 ? 'tablist' : undefined}>
            {views.length > 1 ? views.map(v => (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={v.id === activeView}
                className={v.id === activeView ? 'dbf-view-btn is-active' : 'dbf-view-btn'}
                onClick={() => setActiveView(v.id)}
              >
                {v.label}
              </button>
            )) : (
              <span className="dbf-node-title">{views[0]?.label}</span>
            )}
          </div>
          {currentView?.badge && (
            <div className="dbf-metric-badge">{currentView.badge}</div>
          )}
        </div>
      )}

      <div className="dbf-viewport">
        <div
          ref={stageRef}
          className="dbf-stage"
          data-density={density}
          data-anim-paused={animPaused ? 'true' : undefined}
          style={{
            minInlineSize: minStageWidth,
            paddingInlineEnd: `${basePadRight}px`,
            paddingBlockEnd: `${routeState.padBottom}px`,
          }}
        >
          <div className="dbf-col-headers" style={{ gridTemplateColumns: gridTemplate }}>
            {graph.columns.map(col => (
              <div key={col.id} className="dbf-col-title" title={col.title}>{col.title}</div>
            ))}
          </div>

          <div className="dbf-nodes-grid" style={{ gridTemplateColumns: gridTemplate }}>
            {graph.columns.map((col, colIdx) => col.nodes.map((node) => {
              const hit = isAllView || node.paths.length === 0 || node.paths.includes(activeView);
              const cls = [
                'dbf-node',
                !hit ? 'is-dimmed' : '',
                !isAllView && hit ? 'is-active' : '',
              ].filter(Boolean).join(' ');
              const resolvedLink = openFile ? resolveNodeFileLink(node.file, workspaceCwd, filePath) : undefined;

              return (
                <div
                  key={node.id}
                  ref={(el) => {
                    if (el) nodeRefs.current.set(node.id, el);
                    else nodeRefs.current.delete(node.id);
                  }}
                  className={cls}
                  data-node-id={node.id}
                  data-surface={node.surface}
                  data-dashed={node.dashed ? 'true' : undefined}
                  data-span={node.rowSpan > 1 ? 'true' : undefined}
                  style={{
                    gridColumn: `${colIdx + 1}`,
                    gridRow: node.rowSpan > 1 ? `${node.row} / span ${node.rowSpan}` : `${node.row}`,
                  }}
                  onMouseEnter={() => { if (node.tip) captionStore.setHoverTip(node.tip); }}
                  onMouseLeave={() => { if (node.tip) captionStore.setHoverTip(''); }}
                >
                  <div className="dbf-node-head">
                    <span className="dbf-node-title">{node.title}</span>
                    {node.metric && (
                      <span className="dbf-node-metric" data-tone={node.metricTone}>{node.metric}</span>
                    )}
                  </div>
                  {node.lines.length > 0 && (
                    <div className="dbf-node-lines">
                      {node.lines.map((line, i) => <div key={i}>{line}</div>)}
                    </div>
                  )}
                  {resolvedLink && openFile && (
                    <div className="dbf-node-foot">
                      <FlowNodeFileButton
                        resolvedLink={resolvedLink}
                        openFile={openFile}
                        errorLabel={fileErrorLabel}
                        onStatusMessage={captionStore.setFileError}
                      />
                    </div>
                  )}
                </div>
              );
            }))}
          </div>

          {routeState.stageW > 0 && routeState.stageH > 0 && (
            <svg
              className="dbf-edges-svg"
              width={routeState.stageW}
              height={routeState.stageH}
              viewBox={`0 0 ${routeState.stageW} ${routeState.stageH}`}
              aria-hidden="true"
            >
              <defs>
                {Object.entries(TONE_VARS).map(([tone, cssVar]) => (
                  <marker
                    key={tone}
                    id={`${markerPrefix}-arrow-${tone}`}
                    viewBox="0 0 12 10"
                    refX="9.8"
                    refY="5"
                    markerWidth="6.8"
                    markerHeight="6"
                    orient="auto"
                  >
                    <path d="M 1 1.3 L 10.5 5 L 1 8.7 L 3.1 5 Z" fill={cssVar} />
                  </marker>
                ))}
              </defs>
              {orderedEdgePaths.map(({ edgePath, hit }) => {
                const groupCls = hit ? 'dbf-edge-group' : 'dbf-edge-group is-dimmed';
                const edgeCls = !isAllView && hit ? 'dbf-edge is-anim' : 'dbf-edge';
                const stroke = TONE_VARS[edgePath.tone] || TONE_VARS.primary;
                return (
                  <g key={edgePath.idx} className={groupCls}>
                    <path
                      className="dbf-edge-halo"
                      d={edgePath.d}
                      fill="none"
                      stroke="var(--dbf-surface)"
                      strokeWidth="5"
                      strokeLinecap="butt"
                      strokeLinejoin="round"
                    />
                    <path
                      className={edgeCls}
                      data-from={edgePath.from}
                      data-to={edgePath.to}
                      data-mode={edgePath.mode}
                      d={edgePath.d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth="1.65"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={!(!isAllView && hit) && edgePath.dashed ? '4.5 3.5' : undefined}
                      markerEnd={`url(#${markerPrefix}-arrow-${edgePath.tone})`}
                    />
                    {edgePath.pStart && (
                      <circle
                        className="dbf-edge-dot"
                        cx={edgePath.pStart.x}
                        cy={edgePath.pStart.y}
                        r="2.35"
                        fill={stroke}
                        stroke="var(--dbf-surface)"
                        strokeWidth="1"
                      />
                    )}
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>

      <FlowBottomBar
        store={captionStore}
        fallbackDesc={currentView?.desc || ''}
        tag={currentView?.tag}
      />
    </div>
  );
});

function FlowZoomModal({
  graph,
  activeView,
  setActiveView,
  labels,
  onClose,
  workspaceCwd,
  filePath,
  openFile,
  fileErrorLabel,
  dark,
}) {
  const modalRef = useRef(null);
  const viewportRef = useRef(null);
  const canvasRef = useRef(null);
  const closeButtonRef = useRef(null);
  const dragRef = useRef({ active: false, pointerId: null, moved: false, originX: 0, originY: 0, startX: 0, startY: 0 });
  const zoomRef = useRef({ scale: 1, tx: 0, ty: 0 });
  const [scaleReadout, setScaleReadout] = useState(100);

  const applyTransform = useCallback(() => {
    const node = canvasRef.current;
    if (!node) return;
    const { scale, tx, ty } = zoomRef.current;
    node.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    setScaleReadout(Math.round(scale * 100));
  }, []);

  const zoom = useCallback((factor, cx, cy) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    const px = cx ?? rect.width / 2;
    const py = cy ?? rect.height / 2;
    const cur = zoomRef.current;
    const next = Math.min(3, Math.max(0.45, +(cur.scale * factor).toFixed(3)));
    const sx = rect.width / 2;
    const ratio = next / cur.scale;
    cur.tx = px - sx - (px - sx - cur.tx) * ratio;
    cur.ty = py - (py - cur.ty) * ratio;
    cur.scale = next;
    applyTransform();
  }, [applyTransform]);

  const reset = useCallback(() => {
    zoomRef.current = { scale: 1, tx: 0, ty: 0 };
    applyTransform();
  }, [applyTransform]);

  useModalFocusRestore(closeButtonRef);
  useModalInteractions({ viewportRef, modalRef, dragRef, zoomRef, zoom, reset, onClose, applyTransform });

  const onBackdropClick = (event) => {
    if (dragRef.current.moved) {
      dragRef.current.moved = false;
      return;
    }
    if (event.target === event.currentTarget) onClose();
  };

  if (typeof document === 'undefined' || !document.body) return null;
  const modalTitle = graph.title || labels.flowDiagram || 'Flow Diagram';

  return createPortal(
    <div
      ref={modalRef}
      className="dbf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={onBackdropClick}
    >
      <div className="dbf-modal-card">
        <div className="dbf-modal-header">
          <span className="dbf-node-title">{modalTitle}</span>
          <div className="dbf-modal-actions">
            <button type="button" className="dbf-modal-btn" onClick={() => zoom(1 / 1.18)} aria-label={labels.mermaidZoomOut} title={labels.mermaidZoomOut}>−</button>
            <span className="dbf-modal-zoom-readout">{scaleReadout}%</span>
            <button type="button" className="dbf-modal-btn" onClick={() => zoom(1.18)} aria-label={labels.mermaidZoomIn} title={labels.mermaidZoomIn}>+</button>
            <button type="button" className="dbf-modal-btn" onClick={reset} aria-label={labels.mermaidZoomReset} title={labels.mermaidZoomReset}>⟲</button>
            <button type="button" ref={closeButtonRef} className="dbf-modal-btn" onClick={onClose} aria-label={labels.mermaidClose} title={labels.mermaidClose}>✕</button>
          </div>
        </div>
        <div ref={viewportRef} className="dbf-modal-viewport" onClick={onBackdropClick}>
          <div ref={canvasRef} className="dbf-modal-canvas">
            <FlowDiagramSurface
              graph={graph}
              activeView={activeView}
              setActiveView={setActiveView}
              zoomScaleRef={zoomRef}
              density="spacious"
              workspaceCwd={workspaceCwd}
              filePath={filePath}
              openFile={openFile}
              fileErrorLabel={fileErrorLabel}
              dark={dark}
            />
          </div>
        </div>
        <div className="dbf-modal-footer">
          <span>{labels.mermaidZoomHint}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function FlowDiagramBlock({
  code,
  labels = {},
  anchorProps,
  workspaceCwd,
  filePath,
  openFile,
  fileErrorLabel,
}) {
  const dark = useHostDarkTheme();
  const [mode, setMode] = useState('diagram');
  const [zoomOpen, setZoomOpen] = useState(false);
  const [copied, onCopy] = useCopyFeedback(code);

  const parsed = useMemo(() => parseFlowDiagramSpec(code), [code]);
  const initialViewId = parsed.ok ? parsed.graph.views[0]?.id ?? 'all' : 'all';
  const [activeView, setActiveView] = useState(initialViewId);

  useEffect(() => {
    if (parsed.ok) {
      const validIds = new Set(parsed.graph.views.map(v => v.id));
      if (!validIds.has(activeView)) {
        setActiveView(parsed.graph.views[0]?.id ?? 'all');
      }
    }
  }, [parsed, activeView]);

  const headerTitle = (parsed.ok && parsed.graph.title) || labels.flowDiagram || 'Flow Diagram';
  const showDiagram = mode === 'diagram' && parsed.ok;
  const inlineDensity = parsed.ok && parsed.graph.mode === 'standalone' ? 'spacious' : 'balanced';

  return (
    <div className="dbf-card" data-flow-diagram-block="" {...anchorProps}>
      <div className="dbp-code-header dbf-toolbar" data-no-stage-drag="">
        <span className="dbp-code-lang">{headerTitle}</span>
        <div className="dbp-code-actions">
          <div className="dbp-seg" role="tablist" aria-label={headerTitle}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'diagram'}
              className={mode === 'diagram' ? 'is-active' : ''}
              onClick={() => setMode('diagram')}
            >
              {labels.mermaidDiagram || 'Diagram'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'source'}
              className={mode === 'source' ? 'is-active' : ''}
              onClick={() => setMode('source')}
            >
              {labels.mermaidSource || 'Source'}
            </button>
          </div>
          {showDiagram && (
            <button type="button" className="dbp-code-btn" onClick={() => setZoomOpen(true)}>
              {labels.mermaidZoom || 'Zoom'}
            </button>
          )}
          <button type="button" className="dbp-code-btn" onClick={onCopy}>
            {copied ? (labels.copied || 'Copied') : (labels.copy || 'Copy')}
          </button>
        </div>
      </div>

      {mode === 'source' && (
        <div className="dbp-mermaid-source">
          <pre tabIndex={0} aria-label={labels.code || 'Code'}><code>{code}</code></pre>
        </div>
      )}

      {mode === 'diagram' && !parsed.ok && (
        <div className="dbp-mermaid-fallback">
          <div className="dbp-mermaid-error" role="status">
            <strong>{labels.flowDiagramError || labels.mermaidError || 'Flow diagram render error'}</strong>
            <span>{parsed.error}</span>
          </div>
          <pre tabIndex={0} aria-label={labels.code || 'Code'}><code>{code}</code></pre>
        </div>
      )}

      {showDiagram && (
        <FlowDiagramSurface
          graph={parsed.graph}
          activeView={activeView}
          setActiveView={setActiveView}
          scale={1}
          density={inlineDensity}
          workspaceCwd={workspaceCwd}
          filePath={filePath}
          openFile={openFile}
          fileErrorLabel={fileErrorLabel}
          dark={dark}
        />
      )}

      {zoomOpen && parsed.ok && (
        <FlowZoomModal
          graph={parsed.graph}
          activeView={activeView}
          setActiveView={setActiveView}
          labels={labels}
          onClose={() => setZoomOpen(false)}
          workspaceCwd={workspaceCwd}
          filePath={filePath}
          openFile={openFile}
          fileErrorLabel={fileErrorLabel}
          dark={dark}
        />
      )}
    </div>
  );
}
