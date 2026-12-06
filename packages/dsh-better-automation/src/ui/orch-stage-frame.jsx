import { Fragment, useRef } from 'react';
import { CanvasViewportToolbar, formatViewportTransform, HUD_OVERLAY_SAFE_INSET, useCanvasViewport } from './orch-viewport.jsx';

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

export { PanZoomSvgFrame, renderNeonTrackPath };
