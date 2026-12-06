import { resolveGroupParticipantSessionIds } from './orch-session-units.jsx';

function computeMultiStarOrbitalLayout(starGroups = [], orderedSubsystems = []) {
  if (!Array.isArray(starGroups) || starGroups.length === 0 || orderedSubsystems.length === 0) {
    return null;
  }

  const S = starGroups.length;
  const K = orderedSubsystems.length;
  const lunarR = K >= 4 || S >= 3 ? 44 : 50;

  // 1. Place Suns deterministically across 1 / 2 / 3 / N converged group stars
  const sunOrbitRx = S === 1 ? Math.min(256, 152 + K * 18) : S === 2 ? 166 : 150;
  const sunOrbitRy = S === 1 ? Math.min(162, 106 + K * 12) : S === 2 ? 124 : 112;

  const rawSuns = starGroups.map((g, idx) => {
    let x = 0;
    let y = 0;
    if (S === 1) {
      x = 0;
      y = 0;
    } else if (S === 2) {
      x = idx === 0 ? -206 : 206;
      y = 0;
    } else if (S === 3) {
      const angles = [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6];
      const clusterR = 236;
      x = Math.round(clusterR * Math.cos(angles[idx]));
      y = Math.round(clusterR * Math.sin(angles[idx]));
    } else {
      const cols = Math.min(3, Math.ceil(Math.sqrt(S)));
      const rows = Math.ceil(S / cols);
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const itemsInRow = row === rows - 1 ? S - row * cols : cols;
      const colGap = 408;
      const rowGap = 324;
      x = Math.round((col - (itemsInRow - 1) / 2) * colGap);
      y = Math.round((row - (rows - 1) / 2) * rowGap);
    }

    const pIds = (Array.isArray(g.participantSessionIds) && g.participantSessionIds.length > 0)
      ? g.participantSessionIds.filter(sid => orderedSubsystems.some(s => s.id === sid))
      : resolveGroupParticipantSessionIds(g, orderedSubsystems);
    const validIds = pIds.length > 0 ? pIds : orderedSubsystems.map(s => s.id);
    return {
      id: g.id,
      node: g,
      x,
      y,
      rx: sunOrbitRx,
      ry: sunOrbitRy,
      participantIds: validIds,
      participantIdSet: new Set(validIds),
    };
  });

  const clusterCx = rawSuns.reduce((acc, s) => acc + s.x, 0) / S;
  const clusterCy = rawSuns.reduce((acc, s) => acc + s.y, 0) / S;

  // 2. Classify participating main sessions into single-star vs shared multi-star intersection planets
  const exclusiveBySun = new Map(rawSuns.map(s => [s.id, []]));
  const sharedGroups = new Map();
  const planetRecords = [];

  for (const sys of orderedSubsystems) {
    const linkedSuns = rawSuns.filter(s => s.participantIdSet.has(sys.id));
    const effectiveSuns = linkedSuns.length > 0 ? linkedSuns : [rawSuns[0]];
    const rec = {
      sessionId: sys.id,
      sys,
      node: sys.mainNode,
      isCurrent: sys.isCurrent,
      companionCount: sys.companionCount,
      linkedSunIds: effectiveSuns.map(s => s.id),
      linkedSunIdSet: new Set(effectiveSuns.map(s => s.id)),
      linkedSuns: effectiveSuns,
      x: 0,
      y: 0,
      baseAngle: Math.PI / 2,
      lunarR,
      moons: [],
    };
    planetRecords.push(rec);
    if (effectiveSuns.length === 1) {
      exclusiveBySun.get(effectiveSuns[0].id).push(rec);
    } else {
      const key = effectiveSuns.map(s => s.id).join('|');
      if (!sharedGroups.has(key)) sharedGroups.set(key, { suns: effectiveSuns, items: [] });
      sharedGroups.get(key).items.push(rec);
    }
  }

  if (S === 1) {
    const onlySun = rawSuns[0];
    planetRecords.forEach((pl, idx) => {
      const theta = Math.PI / 2 + (idx * Math.PI * 2) / K;
      pl.x = Math.round(onlySun.x + onlySun.rx * Math.cos(theta));
      pl.y = Math.round(onlySun.y + onlySun.ry * Math.sin(theta));
      pl.baseAngle = theta;
    });
  } else {
    // 2a. Place exclusive planets on outward-facing orbital arcs away from the cluster centroid
    for (const sun of rawSuns) {
      const list = exclusiveBySun.get(sun.id) || [];
      if (list.length === 0) continue;
      const dx = sun.x - clusterCx;
      const dy = sun.y - clusterCy;
      const outAngle = Math.hypot(dx, dy) > 1 ? Math.atan2(dy, dx) : -Math.PI / 2;
      const spread = list.length > 1 ? Math.min(Math.PI * 1.16, (list.length - 1) * 0.78) : 0;
      list.forEach((pl, idx) => {
        const theta = list.length === 1
          ? outAngle
          : outAngle + (idx - (list.length - 1) / 2) * (spread / (list.length - 1));
        pl.x = Math.round(sun.x + sun.rx * Math.cos(theta));
        pl.y = Math.round(sun.y + sun.ry * Math.sin(theta));
        pl.baseAngle = theta;
      });
    }

    // 2b. Place shared planets at the gravitational barycenter of their linked suns
    for (const { suns: groupSuns, items } of sharedGroups.values()) {
      let gx = groupSuns.reduce((acc, s) => acc + s.x, 0) / groupSuns.length;
      let gy = groupSuns.reduce((acc, s) => acc + s.y, 0) / groupSuns.length;

      let perpX = 0;
      let perpY = 1;
      if (groupSuns.length === 2) {
        const vx = groupSuns[1].x - groupSuns[0].x;
        const vy = groupSuns[1].y - groupSuns[0].y;
        const vLen = Math.hypot(vx, vy) || 1;
        perpX = -vy / vLen;
        perpY = vx / vLen;
      }

      // If barycenter collides with an unrelated collinear sun, nudge cleanly along perpendicular
      const collidingSun = rawSuns.find(s => Math.hypot(s.x - gx, s.y - gy) < 92);
      if (collidingSun) {
        gx += perpX * 116;
        gy += perpY * 116;
      }

      if (items.length === 1) {
        items[0].x = Math.round(gx);
        items[0].y = Math.round(gy);
      } else if (groupSuns.length === 2 || items.length <= 2) {
        const step = 122;
        items.forEach((pl, idx) => {
          const offset = (idx - (items.length - 1) / 2) * step;
          pl.x = Math.round(gx + perpX * offset);
          pl.y = Math.round(gy + perpY * offset);
        });
      } else {
        const ringR = 72;
        items.forEach((pl, idx) => {
          const a = -Math.PI / 2 + (idx * Math.PI * 2) / items.length;
          pl.x = Math.round(gx + ringR * Math.cos(a));
          pl.y = Math.round(gy + ringR * Math.sin(a));
        });
      }
    }

    // 2c. Deterministic separation pass (keeps suns fixed, prevents planet/caption overlap)
    const minPlanetDist = 136;
    const minSunPlanetDist = 122;
    for (let pass = 0; pass < 5; pass += 1) {
      for (let i = 0; i < planetRecords.length; i += 1) {
        for (let j = i + 1; j < planetRecords.length; j += 1) {
          const a = planetRecords[i];
          const b = planetRecords[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          if (dist < minPlanetDist) {
            const nx = dist > 0.5 ? dx / dist : 0;
            const ny = dist > 0.5 ? dy / dist : 1;
            const push = (minPlanetDist - dist) * 0.52;
            a.x -= nx * push;
            a.y -= ny * push;
            b.x += nx * push;
            b.y += ny * push;
          }
        }
        const p = planetRecords[i];
        for (const s of rawSuns) {
          const dx = p.x - s.x;
          const dy = p.y - s.y;
          const dist = Math.hypot(dx, dy);
          if (dist < minSunPlanetDist) {
            const nx = dist > 0.5 ? dx / dist : 0;
            const ny = dist > 0.5 ? dy / dist : -1;
            const push = minSunPlanetDist - dist;
            p.x += nx * push;
            p.y += ny * push;
          }
        }
      }
    }
    for (const pl of planetRecords) {
      pl.x = Math.round(pl.x);
      pl.y = Math.round(pl.y);
    }
  }

  // 3. Place companion moons on open outward arcs away from each planet's linked sun(s)
  for (const pl of planetRecords) {
    let sumVx = 0;
    let sumVy = 0;
    for (const s of pl.linkedSuns) {
      const dx = s.x - pl.x;
      const dy = s.y - pl.y;
      const len = Math.hypot(dx, dy) || 1;
      sumVx += dx / len;
      sumVy += dy / len;
    }
    let moonCenterAngle;
    if (S === 1) {
      moonCenterAngle = pl.baseAngle;
    } else if (Math.hypot(sumVx, sumVy) > 0.25) {
      moonCenterAngle = Math.atan2(-sumVy, -sumVx);
    } else {
      // Symmetrically flanked shared planet (e.g., center of binary stars): fan moons cleanly above/below
      moonCenterAngle = pl.y >= clusterCy ? Math.PI / 2 : -Math.PI / 2;
    }
    const moonSource = pl.sys.overviewMoons || [];
    const M = moonSource.length;
    const step = M > 1 ? Math.min(0.42, 1.9 / (M - 1)) : 0;
    pl.moons = moonSource.map((mNode, mIdx) => {
      const phi = moonCenterAngle + (mIdx - (M - 1) / 2) * step;
      return {
        node: mNode,
        ownerId: pl.node.id,
        x: Math.round(pl.x + pl.lunarR * Math.cos(phi)),
        y: Math.round(pl.y + pl.lunarR * Math.sin(phi)),
      };
    });
  }

  // 4. Normalize coordinates into a crisp auto-sized viewport bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y, padX, padY) => {
    minX = Math.min(minX, x - padX);
    maxX = Math.max(maxX, x + padX);
    minY = Math.min(minY, y - padY);
    maxY = Math.max(maxY, y + padY);
  };

  for (const s of rawSuns) {
    expand(s.x, s.y, Math.max(s.rx + 18, 108), Math.max(s.ry + 18, 72));
  }
  for (const pl of planetRecords) {
    expand(pl.x, pl.y, 102, 68);
    if (pl.moons.length > 0) expand(pl.x, pl.y, pl.lunarR + 20, pl.lunarR + 20);
    for (const mn of pl.moons) expand(mn.x, mn.y, 20, 20);
  }

  const pad = 28;
  const contentW = Math.ceil(maxX - minX + pad * 2);
  const contentH = Math.ceil(maxY - minY + pad * 2);
  const worldW = Math.max(780, contentW);
  const worldH = Math.max(500, contentH);
  const shiftX = Math.round((worldW - (maxX - minX)) / 2 - minX);
  const shiftY = Math.round((worldH - (maxY - minY)) / 2 - minY);

  const suns = rawSuns.map(s => ({
    ...s,
    x: s.x + shiftX,
    y: s.y + shiftY,
  }));
  const sunById = new Map(suns.map(s => [s.id, s]));

  const planets = planetRecords.map(pl => ({
    sessionId: pl.sessionId,
    node: pl.node,
    isCurrent: pl.isCurrent,
    companionCount: pl.companionCount,
    linkedSunIds: pl.linkedSunIds,
    linkedSunIdSet: pl.linkedSunIdSet,
    x: pl.x + shiftX,
    y: pl.y + shiftY,
    lunarR: pl.lunarR,
    moons: pl.moons.map(mn => ({
      ...mn,
      x: mn.x + shiftX,
      y: mn.y + shiftY,
    })),
  }));

  const arcs = [];
  for (const pl of planets) {
    pl.linkedSunIds.forEach((sunId, sIdx) => {
      const targetSun = sunById.get(sunId);
      if (!targetSun) return;
      const curveSign = pl.linkedSunIds.length > 1 ? (sIdx % 2 === 0 ? 1 : -1) : 1;
      arcs.push({
        id: `orb_sun_${pl.node.id}_${targetSun.id}`,
        sx: pl.x,
        sy: pl.y,
        tx: targetSun.x,
        ty: targetSun.y,
        fromRole: pl.node.role,
        fromState: pl.node.visualState,
        toRole: targetSun.node.role,
        toState: targetSun.node.visualState,
        role: pl.node.role,
        visualState: pl.node.visualState,
        isLive: Boolean(targetSun.node.isLive || targetSun.node.isContractSrc || pl.node.peer?.isTurnActive),
        ownerId: pl.node.id,
        sunId: targetSun.id,
        curveSign,
        tier: 'planet',
      });
    });
    for (const mn of pl.moons) {
      arcs.push({
        id: `orb_moon_${mn.node.id}`,
        sx: pl.x,
        sy: pl.y,
        tx: mn.x,
        ty: mn.y,
        fromRole: pl.node.role,
        fromState: pl.node.visualState,
        toRole: mn.node.role,
        toState: mn.node.visualState,
        role: mn.node.role,
        visualState: mn.node.visualState,
        isLive: Boolean(mn.node.isLive),
        ownerId: pl.node.id,
        sunId: '',
        curveSign: 1,
        tier: 'moon',
      });
    }
  }

  return {
    worldW,
    worldH,
    suns,
    planets,
    arcs,
  };
}

export { computeMultiStarOrbitalLayout };
