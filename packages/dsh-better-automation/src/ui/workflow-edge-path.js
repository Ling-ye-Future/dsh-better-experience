function roundedOrthogonalPath(points, radius = 6) {
  const clean = [];
  for (const pt of points) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.5) {
      clean.push(pt);
    }
  }
  if (clean.length < 2) return '';
  if (clean.length === 2) {
    return `M ${clean[0][0]} ${clean[0][1]} L ${clean[1][0]} ${clean[1][1]}`;
  }

  let d = `M ${clean[0][0]} ${clean[0][1]}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const p0 = clean[i - 1];
    const p1 = clean[i];
    const p2 = clean[i + 1];
    const v1x = p1[0] - p0[0];
    const v1y = p1[1] - p0[1];
    const v2x = p2[0] - p1[0];
    const v2y = p2[1] - p1[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 1) {
      d += ` L ${p1[0]} ${p1[1]}`;
      continue;
    }
    const inX = Number((p1[0] - (v1x / len1) * r).toFixed(1));
    const inY = Number((p1[1] - (v1y / len1) * r).toFixed(1));
    const outX = Number((p1[0] + (v2x / len2) * r).toFixed(1));
    const outY = Number((p1[1] + (v2y / len2) * r).toFixed(1));
    d += ` L ${inX} ${inY} Q ${p1[0]} ${p1[1]} ${outX} ${outY}`;
  }
  const last = clean[clean.length - 1];
  d += ` L ${last[0]} ${last[1]}`;
  return d;
}

function hasVerticalObstacleBetween(edge, sx, sy, tx, ty, rectMap) {
  if (ty <= sy) return true;
  const minSegX = Math.min(sx, tx) - 10;
  const maxSegX = Math.max(sx, tx) + 10;
  for (const [id, r] of rectMap.entries()) {
    if (id === edge.from || id === edge.to) continue;
    if (r.x + r.w < minSegX || r.x > maxSegX) continue;
    if (r.y >= sy - 2 && r.y + r.h <= ty + 2) {
      return true;
    }
  }
  return false;
}

function computeEdgePath(edge, resolvedRects, vertical) {
  const { map: rectMap, railLeft, railRight, centerX } = resolvedRects;
  const src = rectMap.get(edge.from);
  const dst = rectMap.get(edge.to);
  if (!src || !dst) return '';

  if (edge.radialEdge) {
    const scx = src.x + src.w / 2;
    const scy = src.y + src.h / 2;
    const dcx = dst.x + dst.w / 2;
    const dcy = dst.y + dst.h / 2;
    const dx = dcx - scx;
    const dy = dcy - scy;
    if (Math.abs(dy) >= Math.abs(dx) * 0.72) {
      const sy = dy >= 0 ? src.y + src.h : src.y;
      const ty = dy >= 0 ? dst.y : dst.y + dst.h;
      const sx = Math.round(scx);
      const tx = Math.round(dcx);
      const ctrl = Math.max(24, Math.abs(ty - sy) * 0.45);
      const dir = dy >= 0 ? 1 : -1;
      return `M ${sx} ${sy} C ${sx} ${Math.round(sy + dir * ctrl)}, ${tx} ${Math.round(ty - dir * ctrl)}, ${tx} ${ty}`;
    }
    const sx = dx >= 0 ? src.x + src.w : src.x;
    const tx = dx >= 0 ? dst.x : dst.x + dst.w;
    const sy = Math.round(scy);
    const ty = Math.round(dcy);
    const ctrl = Math.max(28, Math.abs(tx - sx) * 0.45);
    const dir = dx >= 0 ? 1 : -1;
    return `M ${sx} ${sy} C ${Math.round(sx + dir * ctrl)} ${sy}, ${Math.round(tx - dir * ctrl)} ${ty}, ${tx} ${ty}`;
  }

  const sameColumnVertical = Boolean(
    edge.verticalFlow
    || (!vertical && !edge.sameTier && Math.abs((src.x + src.w / 2) - (dst.x + dst.w / 2)) < 48),
  );

  if (vertical || sameColumnVertical) {
    if (vertical && edge.sameTier && Math.abs(src.y - dst.y) < 28) {
      const sy = src.y + src.h;
      const sx = Math.round(src.x + src.w / 2);
      const ty = dst.y + dst.h;
      const tx = Math.round(dst.x + dst.w / 2);
      const loopY = Math.max(sy, ty) + 14;
      return roundedOrthogonalPath([[sx, sy], [sx, loopY], [tx, loopY], [tx, ty]], 6);
    }

    const sx = Math.round(src.x + src.w / 2);
    const sy = src.y + src.h;
    const tx = Math.round(dst.x + dst.w / 2);
    const ty = dst.y;

    if (hasVerticalObstacleBetween(edge, sx, sy, tx, ty, rectMap)) {
      const useLeftGutter = (sx + tx) / 2 <= centerX;
      const gutterX = vertical
        ? (useLeftGutter
          ? Math.min(railLeft, src.x, dst.x) - 8
          : Math.max(railRight, src.x + src.w, dst.x + dst.w) + 8)
        : (useLeftGutter
          ? Math.min(src.x, dst.x) - 10
          : Math.max(src.x + src.w, dst.x + dst.w) + 10);
      const exitY = sy + 10;
      const enterY = ty - 10;
      return roundedOrthogonalPath([
        [sx, sy],
        [sx, exitY],
        [gutterX, exitY],
        [gutterX, enterY],
        [tx, enterY],
        [tx, ty],
      ], 6);
    }

    if (Math.abs(sx - tx) < 1.5) {
      return `M ${sx} ${sy} L ${tx} ${ty}`;
    }
    const midY = Math.round((sy + ty) / 2);
    return roundedOrthogonalPath([[sx, sy], [sx, midY], [tx, midY], [tx, ty]], 6);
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

export { computeEdgePath };
