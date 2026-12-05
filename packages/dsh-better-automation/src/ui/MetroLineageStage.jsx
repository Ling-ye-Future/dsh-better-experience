import { memo, useCallback, useMemo } from 'react';
import { truncateChars } from './orch-stage-geometry.js';
import { PanZoomSvgFrame, renderNeonTrackPath } from './orch-stage-frame.jsx';
import { computeMetroLayout } from './orch-metro-layout.js';

const MetroLineageStage = memo(function MetroLineageStage({
  t,
  model,
  activeId,
  hoveredId = '',
  lockedId = '',
  bindItemEvents,
  setLockedId,
  onOpenNode,
}) {
  const onBlankClick = useCallback(() => setLockedId(''), [setLockedId]);

  const metroLayout = useMemo(() => computeMetroLayout(model, t), [model, t]);

  const {
    hasMultiSessionConvergence,
    hasDownstreamHub,
    hasAnyLocalGroups,
    laidCorridors,
    corridorGeometry,
    laidDownstreamHubs,
    worldW,
    svgH,
    feederDotX,
    stubStartX,
    mainX,
    subMidX,
    capW,
    capH,
    capX,
    yardIn,
    yardCx,
    yardOut,
    supX,
    supSafeRight,
    hubX,
  } = metroLayout;

  const explicitFocusId = lockedId || hoveredId || '';
  const focusedHub = hasDownstreamHub && explicitFocusId
    ? (laidDownstreamHubs.find(h => h.id === explicitFocusId) || null)
    : null;
  const focusedCorridor = hasMultiSessionConvergence && !focusedHub && explicitFocusId
    ? (laidCorridors.find(cor => cor.mainNode.id === explicitFocusId) || null)
    : null;
  const hasSpotlight = Boolean(focusedHub || focusedCorridor);

  const isCorridorLinked = (cor) => {
    if (focusedHub) return focusedHub.participantIdSet.has(cor.id);
    if (focusedCorridor) return focusedCorridor.id === cor.id;
    return false;
  };
  const isCorridorDim = (cor) => hasSpotlight && !isCorridorLinked(cor);
  const isHubLinked = (hub) => {
    if (focusedHub) return focusedHub.id === hub.id;
    if (focusedCorridor) return hub.participantIdSet.has(focusedCorridor.id);
    return false;
  };
  const isHubDim = (hub) => hasSpotlight && !isHubLinked(hub);
  const isConvEdgeSpotlight = (cor, hub) => {
    if (focusedHub) return focusedHub.id === hub.id && hub.participantIdSet.has(cor.id);
    if (focusedCorridor) return focusedCorridor.id === cor.id && hub.participantIdSet.has(cor.id);
    return false;
  };

  return (
    <PanZoomSvgFrame
      t={t}
      worldW={worldW}
      worldH={svgH}
      autoFitKey={`metro:${laidCorridors.length}:${Number(hasAnyLocalGroups)}:${laidDownstreamHubs.length}:${worldW}x${svgH}`}
      suspendAutoFit={Boolean(hoveredId)}
      onBlankClick={onBlankClick}
    >
      <svg
        className="dad-metro-svg"
        data-multi-trunk={String(hasMultiSessionConvergence)}
        data-spotlight-active={hasSpotlight ? 'true' : undefined}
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
          <text x={hubX + 86} y="22" textAnchor="middle" className="dad-metro-zone">{t('orchMetroZoneConverge')}</text>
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
              x2={supSafeRight - 4}
              y2={sepY}
              className="dad-metro-lane-sep"
            />
          );
        })}

        {/* Per-Corridor Tracks (Feeders -> Main Trunk -> Sidechat/Subagent Forks -> Local Group Council Island -> Supervisor Gate -> Direct 45° Convergence) */}
        {corridorGeometry.map(({
          cor,
          hasFeeders,
          trunkStartX,
          localCount,
          feederGeos,
          upperBranchGeos,
          subagentGeos,
          localGroupGeos,
          connectedHubGeos,
        }) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const corDim = isCorridorDim(cor);
          const corSpot = hasSpotlight && isCorridorLinked(cor);
          const isMainRunning = Boolean(cMain.peer ? cMain.peer.isTurnActive : cMain.isLive);
          const isMainEnergized = Boolean(cor.isCurrent || isMainRunning || corSpot);
          const isMainDashed = Boolean(!cMain.isLive && cMain.visualState === 'muted');
          const trunkExtraProps = cor.isCurrent ? { 'data-current-session': 'true' } : null;

          return (
            <g
              key={`cor_tracks_${cor.id}`}
              className="dad-metro-corridor-tracks"
              data-corridor-id={cor.id}
              data-current-session={cor.isCurrent ? 'true' : undefined}
              data-dim={corDim ? 'true' : undefined}
              data-spotlight={corSpot ? 'true' : undefined}
            >
              {/* Left Feeder Tracks starting from feederDotX (text sits cleanly on the left with zero line overlap) */}
              {feederGeos.map(({ node, d }) => renderNeonTrackPath({
                key: `ftrk_${node.id}`,
                d,
                role: node.role,
                state: node.visualState,
                dashed: Boolean(node.placeholder || (!node.isLive && (node.kind === 'patrol' || node.kind === 'peer-patrol'))),
                animated: Boolean(node.isLive),
                energized: Boolean(node.isLive),
                dim: corDim,
              }))}

              {/* Upper 45° Fork Tracks (Sidechats ONLY — terminates AT station dot so zero line crosses text!) */}
              {upperBranchGeos.map(({ ub, d }) => renderNeonTrackPath({
                key: `ubtrk_${ub.id}`,
                d,
                role: ub.role,
                state: ub.visualState,
                dashed: ub.kind === 'sidechat' && !ub.isLive,
                animated: Boolean(ub.isLive),
                energized: Boolean(ub.isLive),
                dim: corDim,
              }))}

              {/* Subagent Option B: Independent Parallel Nested Trapezoid Loops with Station Dot at Exact Center */}
              {subagentGeos.map(({ sub, leftCornerX, rightCornerX, outD, retD }) => {
                const isArch = sub.kind === 'archive';
                const isSubLive = Boolean(sub.isLive);
                const retState = isSubLive
                  ? sub.visualState
                  : (sub.isSubErr ? 'critical' : 'muted');
                const retDashed = Boolean(!isSubLive && (!sub.isCompleted || isArch));
                return (
                  <g
                    key={`subtrk_${sub.id}`}
                    data-sub-loop="trapezoid"
                    data-left-x={leftCornerX}
                    data-mid-x={subMidX}
                    data-right-x={rightCornerX}
                  >
                    {renderNeonTrackPath({
                      key: `subout_${sub.id}`,
                      d: outD,
                      role: sub.role,
                      state: sub.visualState,
                      dashed: isArch,
                      animated: isSubLive,
                      energized: isSubLive,
                      dim: corDim,
                      extraProps: { 'data-sub-segment': 'outbound' },
                    })}
                    {renderNeonTrackPath({
                      key: `subret_${sub.id}`,
                      d: retD,
                      role: sub.role,
                      state: retState,
                      dashed: retDashed,
                      animated: isSubLive,
                      energized: isSubLive,
                      dim: corDim,
                      extraProps: { 'data-sub-segment': 'return' },
                    })}
                  </g>
                );
              })}

              {/* Corridor Horizontal Main Trunk & Optional Inline Multi-Track Council Island */}
              {localCount > 0 ? (
                <>
                  {renderNeonTrackPath({
                    key: `trunk_in_${cor.id}`,
                    d: `M ${trunkStartX} ${trunkY} L ${yardIn} ${trunkY}`,
                    role: cMain.role,
                    state: cMain.visualState,
                    trunk: true,
                    dashed: isMainDashed,
                    animated: isMainRunning,
                    energized: isMainEnergized,
                    spotlight: corSpot,
                    dim: corDim,
                    extraProps: trunkExtraProps,
                  })}
                  {localGroupGeos.map(({ grp, inD, outD }) => {
                    const lgEnergized = Boolean(grp.isLive || grp.isContractSrc);
                    const lgDashed = Boolean(grp.isCompleted || grp.kind === 'archive');
                    return (
                      <g key={`lgtrk_${grp.id}`}>
                        {renderNeonTrackPath({
                          key: `lgin_${grp.id}`,
                          d: inD,
                          role: 'collab',
                          state: grp.visualState,
                          dashed: lgDashed,
                          animated: Boolean(grp.isLive),
                          energized: lgEnergized,
                          dim: corDim,
                        })}
                        {renderNeonTrackPath({
                          key: `lgout_${grp.id}`,
                          d: outD,
                          role: 'collab',
                          state: grp.visualState,
                          dashed: lgDashed,
                          animated: Boolean(grp.isLive),
                          energized: lgEnergized,
                          dim: corDim,
                        })}
                      </g>
                    );
                  })}
                  {renderNeonTrackPath({
                    key: `trunk_out_${cor.id}`,
                    d: `M ${yardOut} ${trunkY} L ${supX - 13} ${trunkY}`,
                    role: cMain.role,
                    state: cMain.visualState,
                    trunk: true,
                    dashed: isMainDashed,
                    animated: isMainRunning,
                    energized: isMainEnergized,
                    spotlight: corSpot,
                    dim: corDim,
                    extraProps: trunkExtraProps,
                  })}
                </>
              ) : (
                renderNeonTrackPath({
                  key: `trunk_full_${cor.id}`,
                  d: `M ${trunkStartX} ${trunkY} L ${supX - 13} ${trunkY}`,
                  role: cMain.role,
                  state: cMain.visualState,
                  trunk: true,
                  dashed: isMainDashed,
                  animated: isMainRunning,
                  energized: isMainEnergized,
                  spotlight: corSpot,
                  dim: corDim,
                  extraProps: trunkExtraProps,
                })
              )}

              {/* Direct 45° Diagonal Tracks into Real Participating Convergence Hubs (Zero vertical bus & zero text overlap!) */}
              {connectedHubGeos.length === 0 ? (
                renderNeonTrackPath({
                  key: `suptail_${cor.id}`,
                  d: `M ${supX + 13} ${trunkY} L ${supX + 64} ${trunkY}`,
                  role: cSup.role,
                  state: cSup.visualState,
                  dashed: !cSup.isLive,
                  animated: Boolean(cSup.isLive && isMainRunning),
                  energized: Boolean(cSup.isLive),
                  dim: corDim,
                })
              ) : (
                connectedHubGeos.map(({ grp, bendX, d }) => {
                  const edgeSpot = isConvEdgeSpotlight(cor, grp);
                  const edgeDim = hasSpotlight && !edgeSpot;
                  const isHubEnergized = Boolean(edgeSpot || (!grp.isArchivedHub && (grp.isLive || grp.isContractSrc)));
                  return renderNeonTrackPath({
                    key: `conv_${cor.id}_${grp.id}`,
                    d,
                    role: grp.isConvergedHub || grp.isArchivedHub ? 'collab' : cSup.role,
                    state: grp.isArchivedHub ? 'muted' : (grp.isConvergedHub ? grp.visualState : cMain.visualState),
                    trunk: Boolean(grp.isConvergedHub),
                    dashed: !isHubEnergized,
                    animated: Boolean(edgeSpot || (!grp.isArchivedHub && grp.isLive)),
                    energized: isHubEnergized,
                    spotlight: edgeSpot,
                    dim: edgeDim,
                    extraProps: {
                      'data-route': 'direct-45',
                      'data-source-corridor': cor.id,
                      'data-target-hub': grp.id,
                      'data-bend-x': bendX,
                    },
                  });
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
        {corridorGeometry.map(({
          cor,
          mainLabel,
          mainPillW,
          feederGeos,
          upperBranchGeos,
          subagentGeos,
          localGroupGeos,
        }) => {
          const { trunkY, mainNode: cMain, superviseNode: cSup } = cor;
          const corDim = isCorridorDim(cor);
          const corSpot = hasSpotlight && isCorridorLinked(cor);
          const isMainRunning = Boolean(cMain.peer ? cMain.peer.isTurnActive : cMain.isLive);
          const isMainEnergized = Boolean(cor.isCurrent || isMainRunning || corSpot);

          return (
            <g
              key={`cor_stops_${cor.id}`}
              className="dad-metro-corridor-stops"
              data-corridor-id={cor.id}
              data-current-session={cor.isCurrent ? 'true' : undefined}
              data-dim={corDim ? 'true' : undefined}
              data-spotlight={corSpot ? 'true' : undefined}
            >
              {/* Feeder Stations (Bot / Patrol): Text placed to LEFT of ring so track never passes through text */}
              {feederGeos.map(({ node, fy }) => (
                <g
                  key={node.id}
                  role="button"
                  tabIndex={0}
                  className="dad-metro-stop"
                  data-role={node.role}
                  data-state={node.visualState}
                  data-energized={node.isLive ? 'true' : undefined}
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
              ))}

              {/* Upper Branch Stations (Sidechats ONLY: `↖` circular terminal station, pure text on right) */}
              {upperBranchGeos.map(({ ub, sy, uStopX }) => (
                <g
                  key={ub.id}
                  role="button"
                  tabIndex={0}
                  className="dad-metro-stop"
                  data-kind="sidechat-fork"
                  data-role={ub.role}
                  data-state={ub.visualState}
                  data-energized={ub.isLive ? 'true' : undefined}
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
              ))}

              {/* Subagent Lower Stations (Option B: Centered at subMidX, title above dot, status below dot) */}
              {subagentGeos.map(({ sub, subY }) => {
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
                    data-energized={sub.isLive ? 'true' : undefined}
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
                data-session-id={cor.id}
                data-role={cMain.role}
                data-state={cMain.visualState}
                data-current-session={String(Boolean(cor.isCurrent))}
                data-energized={isMainEnergized ? 'true' : undefined}
                data-active={String(activeId === cMain.id)}
                data-spotlight={corSpot ? 'true' : undefined}
                data-dim={corDim ? 'true' : undefined}
                {...bindItemEvents(cMain, onOpenNode)}
              >
                {corSpot && (
                  <circle cx={mainX} cy={trunkY} r="16.5" className="dad-metro-spotlight-ring" />
                )}
                <rect
                  x={Math.round(mainX - mainPillW / 2)}
                  y={trunkY - 33}
                  width={mainPillW}
                  height="20"
                  rx="10"
                  className="dad-metro-hub-pill"
                />
                {(isMainRunning || cMain.visualState === 'live') && (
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
              {localGroupGeos.map(({ grp, gy }) => {
                const isDashed = Boolean(grp.isCompleted || grp.kind === 'archive');
                const tagLabel = grp.kind === 'archive' ? t('orchDoneTag') : t('orchUnitGroup');
                const lgEnergized = Boolean(grp.isLive || grp.isContractSrc);
                return (
                  <g
                    key={grp.id}
                    role="button"
                    tabIndex={0}
                    className="dad-metro-stop"
                    data-kind="local-group"
                    data-role="collab"
                    data-state={grp.visualState}
                    data-energized={lgEnergized ? 'true' : undefined}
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
                data-energized={cSup.isLive ? 'true' : undefined}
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

        {/* Downstream Group Convergence Hub(s) — Labels placed cleanly to RIGHT of ring for zero diagonal-track intersection */}
        {laidDownstreamHubs.map((grp) => {
          const { gy, grpTitle, subText, grpPillW, isArchivedHub } = grp;
          const pillX = hubX + 20;
          const hubSpot = hasSpotlight && isHubLinked(grp);
          const hubDim = isHubDim(grp);
          const hubEnergized = Boolean(!isArchivedHub && (grp.isLive || grp.isContractSrc || hubSpot));
          return (
            <g
              key={grp.id}
              role="button"
              tabIndex={0}
              className="dad-metro-stop"
              data-kind="converged-hub"
              data-archived={isArchivedHub ? 'true' : undefined}
              data-role={grp.role}
              data-state={grp.visualState}
              data-converged={String(Boolean(grp.isConvergedHub))}
              data-energized={hubEnergized ? 'true' : undefined}
              data-active={String(activeId === grp.id)}
              data-spotlight={hubSpot ? 'true' : undefined}
              data-dim={hubDim ? 'true' : undefined}
              {...bindItemEvents(grp, onOpenNode)}
            >
              {grp.isConvergedHub && !isArchivedHub && (
                <circle cx={hubX} cy={gy} r="14.5" className="dad-metro-interchange-outer" />
              )}
              {grp.isLive && !isArchivedHub && <circle cx={hubX} cy={gy} r="12" className="dad-metro-halo" />}
              <circle
                cx={hubX}
                cy={gy}
                r={isArchivedHub ? '7.2' : (grp.isConvergedHub ? '9' : '6.8')}
                className="dad-metro-ring"
                data-dashed={isArchivedHub ? 'true' : undefined}
              />
              <circle cx={hubX} cy={gy} r="3.6" className="dad-metro-core" />
              <rect
                x={pillX}
                y={gy - 17}
                width={grpPillW}
                height="20"
                rx="10"
                className="dad-metro-hub-pill"
              />
              <text
                x={pillX + 10}
                y={gy - 3.5}
                textAnchor="start"
                className="dad-metro-title"
                data-pill-text="true"
                data-accent-text={String(Boolean(!isArchivedHub && (grp.isLive || grp.isContractSrc || grp.visualState === 'warn')))}
                data-muted={String(Boolean(isArchivedHub || (grp.isCompleted && !grp.isContractSrc)))}
              >
                {grpTitle}
              </text>
              <text x={pillX + 10} y={gy + 15} textAnchor="start" className="dad-metro-sub">
                {subText}
              </text>
            </g>
          );
        })}
      </svg>
    </PanZoomSvgFrame>
  );
});

export { MetroLineageStage };
