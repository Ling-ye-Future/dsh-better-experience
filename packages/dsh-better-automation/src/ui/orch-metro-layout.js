import { resolveGroupParticipantSessionIds } from './orch-session-units.jsx';
import { roundedMetroPolyline, truncateChars, estimateSvgTextWidth, buildDirect45HubPath } from './orch-stage-geometry.js';

export function computeMetroLayout(model, t) {
    const {
      mainNode,
      superviseNode,
      orderedSubsystems = [],
      metroConvergedGroups = [],
      convergedGroups = [],
      localSingleGroups = [],
      hasMultiSessionConvergence,
      triggers,
      sidechats,
      subagents,
    } = model;

    // Build unified corridor list:
    // - Sidechats stay strictly on the upper-right 45° dead-end fork (`upperBranches`)
    // - Single-session Group Chats (`localGroups`) sit on an Inline Multi-Track Parallel Council Island
    //   AFTER the fork zone and BEFORE `◆ 独立执行督导` (Option A)
    // - Converged Multi-Session Group Chats (`metroConvergedGroups`, up to 4 completed + archive) sit AFTER `◆ 独立执行督导`
    const corridors = hasMultiSessionConvergence
      ? orderedSubsystems.map(sys => ({
        id: sys.id,
        isCurrent: sys.isCurrent,
        unit: sys.unit,
        mainNode: sys.mainNode,
        triggers: sys.triggers,
        upperBranches: sys.sidechats,
        subagents: sys.subagents,
        localGroups: sys.localGroups,
        superviseNode: sys.superviseNode,
      }))
      : [{
        id: mainNode.sessionId || 'single',
        isCurrent: true,
        unit: null,
        mainNode,
        triggers,
        upperBranches: sidechats,
        subagents,
        localGroups: localSingleGroups,
        superviseNode,
      }];

    const rawDownstreamGroups = hasMultiSessionConvergence
      ? (metroConvergedGroups.length > 0 ? metroConvergedGroups : convergedGroups)
      : [];
    const hasDownstreamHub = rawDownstreamGroups.length > 0;
    const hasAnyLocalGroups = corridors.some(cor => cor.localGroups.length > 0);

    const feederPitch = 50;
    const branchPitch = 50;
    const subPitch = 54;
    const localGroupPitch = 38;
    const corridorGap = 32;
    let cursorY = 46;

    const laidCorridors = corridors.map((cor) => {
      const feederHalf = cor.triggers.length > 0
        ? Math.ceil(((cor.triggers.length - 1) * feederPitch) / 2) + 32
        : 32;
      const localGroupHalf = cor.localGroups.length > 0
        ? Math.ceil(((cor.localGroups.length - 1) * localGroupPitch) / 2) + 28
        : 0;
      const upperHalf = Math.max(
        feederHalf,
        localGroupHalf,
        cor.upperBranches.length > 0 ? cor.upperBranches.length * branchPitch + 36 : 46,
      );
      const lowerHalf = Math.max(
        feederHalf,
        localGroupHalf,
        cor.subagents.length > 0 ? cor.subagents.length * subPitch + 34 : 44,
      );
      const trunkY = cursorY + upperHalf;
      const bottomY = trunkY + lowerHalf;
      cursorY = bottomY + corridorGap;
      return {
        ...cor,
        trunkY,
        topY: trunkY - upperHalf,
        bottomY,
      };
    });

    const corridorById = new Map(laidCorridors.map(cor => [cor.id, cor]));
    const firstTrunkY = laidCorridors[0]?.trunkY || 110;
    const lastTrunkY = laidCorridors[laidCorridors.length - 1]?.trunkY || firstTrunkY;
    const midHubY = Math.round((firstTrunkY + lastTrunkY) / 2);

    // Order downstream convergence hubs by barycenter of their participating corridors (keep archive at bottom)
    const sortedDownstream = rawDownstreamGroups
      .map((grp, origIdx) => {
        const pIds = (Array.isArray(grp.participantSessionIds) && grp.participantSessionIds.length > 0)
          ? grp.participantSessionIds.filter(id => corridorById.has(id))
          : resolveGroupParticipantSessionIds(grp, laidCorridors);
        const validIds = pIds.length > 0 ? pIds : laidCorridors.map(c => c.id);
        const avgY = validIds.reduce((acc, sid) => acc + (corridorById.get(sid)?.trunkY ?? midHubY), 0) / validIds.length;
        return {
          ...grp,
          origIdx,
          isArchivedHub: grp.kind === 'archive' || Boolean(grp.isConvergedArchive),
          participantIds: validIds,
          participantIdSet: new Set(validIds),
          barycenterY: avgY,
        };
      })
      .sort((a, b) => {
        if (a.isArchivedHub !== b.isArchivedHub) return a.isArchivedHub ? 1 : -1;
        if (Math.abs(a.barycenterY - b.barycenterY) > 1) return a.barycenterY - b.barycenterY;
        return a.origIdx - b.origIdx;
      });

    const groupPitch = 68;
    const groupStartTop = Math.max(
      62,
      Math.round(midHubY - ((Math.max(1, sortedDownstream.length) - 1) * groupPitch) / 2),
    );
    const laidDownstreamHubs = sortedDownstream.map((grp, gIdx) => {
      const gy = Math.round(groupStartTop + gIdx * groupPitch);
      const grpTitle = grp.isArchivedHub
        ? truncateChars(grp.shortTitle, 18)
        : truncateChars(`⇄ ${grp.shortTitle}`, 18);
      const titleW = estimateSvgTextWidth(grpTitle, 12);
      const subText = truncateChars(grp.sub, 22);
      const subW = estimateSvgTextWidth(subText, 11);
      const grpPillW = Math.min(224, Math.max(110, titleW + 22));
      return {
        ...grp,
        gy,
        grpTitle,
        subText,
        grpPillW,
        rightExtent: Math.max(grpPillW, subW + 12),
      };
    });

    const groupMaxBottom = hasDownstreamHub
      ? Math.round(groupStartTop + (laidDownstreamHubs.length - 1) * groupPitch + 40)
      : 0;
    const svgH = Math.max(244, cursorY - corridorGap + 30, groupMaxBottom + 18);

    const feederDotX = 180;
    const stubStartX = 208;
    const mergeX = 238;
    const mainX = 356;
    const forkStartX = 472;
    const upperBaseX = 532;
    const subMidX = 580;
    const subZoneEndX = 720;

    let maxSideTextRight = subZoneEndX;
    let maxSupLabelHalfW = 54;
    for (const cor of laidCorridors) {
      cor.upperBranches.forEach((ub, idx) => {
        const uStopX = upperBaseX + idx * 14;
        const tW = estimateSvgTextWidth(truncateChars(`↖ ${ub.shortTitle}`, 15), 12);
        const sW = estimateSvgTextWidth(truncateChars(ub.sub, 17), 11);
        maxSideTextRight = Math.max(maxSideTextRight, uStopX + 11 + Math.max(tW, sW) + 12);
      });
      const supTitleHalf = Math.ceil(estimateSvgTextWidth(cor.superviseNode.shortTitle, 12) / 2);
      const supSubHalf = Math.ceil(estimateSvgTextWidth(truncateChars(cor.superviseNode.sub, 16), 11) / 2);
      maxSupLabelHalfW = Math.max(maxSupLabelHalfW, supTitleHalf, supSubHalf);
    }

    const capW = 164;
    const capH = 30;
    const yardIn = hasAnyLocalGroups ? Math.max(732, Math.ceil(maxSideTextRight)) : subZoneEndX;
    const yardCx = hasAnyLocalGroups ? yardIn + 110 : subZoneEndX;
    const yardOut = hasAnyLocalGroups ? yardIn + 220 : subZoneEndX;
    const supX = hasAnyLocalGroups
      ? Math.max(yardOut + 70, Math.ceil(yardOut + maxSupLabelHalfW + 16))
      : Math.max(780, Math.ceil(maxSideTextRight + maxSupLabelHalfW + 14));
    const supSafeRight = Math.ceil(supX + maxSupLabelHalfW + 10);

    let maxEdgeDy = 0;
    for (const hub of laidDownstreamHubs) {
      for (const sid of hub.participantIds) {
        const cor = corridorById.get(sid);
        if (cor) maxEdgeDy = Math.max(maxEdgeDy, Math.abs(hub.gy - cor.trunkY));
      }
    }
    const diagSpanX = Math.min(210, Math.max(68, Math.round(maxEdgeDy)));
    const hubX = hasDownstreamHub ? Math.round(supSafeRight + diagSpanX) : supX + 96;
    const maxHubRightExtent = laidDownstreamHubs.reduce((acc, h) => Math.max(acc, h.rightExtent), 140);
    const worldW = hasDownstreamHub
      ? Math.round(hubX + 20 + maxHubRightExtent + 24)
      : Math.round(supX + Math.max(88, maxSupLabelHalfW + 30));

    // Precompute corridor track paths & station pill widths so hover never recomputes geometry
    const capX = Math.round(yardCx - capW / 2);
    const corridorGeometry = laidCorridors.map((cor) => {
      const { trunkY, mainNode: cMain } = cor;
      const hasFeeders = cor.triggers.length > 0;
      const feederStartTop = trunkY - ((cor.triggers.length - 1) * feederPitch) / 2;
      const trunkStartX = hasFeeders ? mergeX : stubStartX;
      const localCount = cor.localGroups.length;
      const connectedHubs = hasDownstreamHub
        ? laidDownstreamHubs.filter(h => h.participantIdSet.has(cor.id))
        : [];
      const currentSuffix = hasMultiSessionConvergence && cor.isCurrent
        ? ` · ${t('sessionPickerCurrentTag')}`
        : '';
      const mainLabel = `${truncateChars(cMain.shortTitle, 22)}${currentSuffix}`;
      const mainPillW = Math.min(252, Math.max(114, estimateSvgTextWidth(mainLabel, 12) + 22));

      const feederGeos = cor.triggers.map((node, idx) => {
        const fy = Math.round(feederStartTop + idx * feederPitch);
        const dy = Math.abs(trunkY - fy);
        const diag = Math.min(dy, 42);
        const pts = dy < 2
          ? [[feederDotX, fy], [mergeX, trunkY]]
          : [[feederDotX, fy], [mergeX - diag - 8, fy], [mergeX - 8, trunkY], [mergeX, trunkY]];
        return { node, fy, d: roundedMetroPolyline(pts, 10) };
      });

      const upperBranchGeos = cor.upperBranches.map((ub, idx) => {
        const sy = trunkY - 52 - idx * branchPitch;
        const fStart = forkStartX + idx * 14;
        const uStopX = upperBaseX + idx * 14;
        const pts = [[fStart, trunkY], [fStart + 8, trunkY], [uStopX - 10, sy], [uStopX, sy]];
        return { ub, sy, uStopX, d: roundedMetroPolyline(pts, 10) };
      });

      const subagentGeos = cor.subagents.map((sub, idx) => {
        const subY = trunkY + 54 + idx * subPitch;
        const dy = subY - trunkY;
        const halfFlat = 66 + idx * 6;
        const diagDx = Math.min(68, Math.round(dy * 0.36));
        const leftCornerX = subMidX - halfFlat;
        const rightCornerX = subMidX + halfFlat;
        const startX = leftCornerX - diagDx;
        const endX = rightCornerX + diagDx;
        const outPts = [[startX, trunkY], [leftCornerX, subY], [subMidX, subY]];
        const retPts = [[subMidX, subY], [rightCornerX, subY], [endX, trunkY]];
        return {
          sub,
          subY,
          leftCornerX,
          rightCornerX,
          outD: roundedMetroPolyline(outPts, 10),
          retD: roundedMetroPolyline(retPts, 10),
        };
      });

      const localGroupGeos = cor.localGroups.map((grp, gIdx) => {
        const gy = Math.round(trunkY + (gIdx - (localCount - 1) / 2) * localGroupPitch);
        const dy = Math.abs(gy - trunkY);
        const inPts = dy < 2
          ? [[yardIn, trunkY], [capX, gy]]
          : [[yardIn, trunkY], [yardIn + 20, gy], [capX, gy]];
        const outPts = dy < 2
          ? [[capX + capW, gy], [yardOut, trunkY]]
          : [[capX + capW, gy], [yardOut - 20, gy], [yardOut, trunkY]];
        return {
          grp,
          gy,
          inD: roundedMetroPolyline(inPts, 8),
          outD: roundedMetroPolyline(outPts, 8),
        };
      });

      const connectedHubGeos = connectedHubs.map((grp) => {
        const ringR = grp.isArchivedHub ? 7.5 : 14.5;
        const { pts, bendX } = buildDirect45HubPath(
          supX + 13,
          trunkY,
          hubX,
          grp.gy,
          ringR,
          supSafeRight,
        );
        return { grp, bendX, d: roundedMetroPolyline(pts, 10) };
      });

      return {
        cor,
        hasFeeders,
        trunkStartX,
        localCount,
        mainLabel,
        mainPillW,
        feederGeos,
        upperBranchGeos,
        subagentGeos,
        localGroupGeos,
        connectedHubGeos,
      };
    });

    return {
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
    };
}
