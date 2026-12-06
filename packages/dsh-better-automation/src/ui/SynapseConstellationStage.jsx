import { memo, useCallback, useEffect, useId, useMemo, useRef } from 'react';
import { CanvasViewportToolbar, formatViewportTransform, HUD_OVERLAY_SAFE_INSET, useCanvasViewport } from './orch-viewport.jsx';
import { renderNeonTrackPath } from './orch-stage-frame.jsx';
import { computeMultiStarOrbitalLayout } from './orch-orbital-layout.js';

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

export { SynapseConstellationStage };
