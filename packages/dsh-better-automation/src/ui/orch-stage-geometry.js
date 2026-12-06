function roundedMetroPolyline(pts, radius = 10) {
  const clean = [];
  for (const p of pts) {
    const last = clean[clean.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.8) {
      clean.push(p);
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
    const r = Math.min(radius, len1 * 0.42, len2 * 0.42);
    if (r < 1.2) {
      d += ` L ${p1[0]} ${p1[1]}`;
      continue;
    }
    const inX = (p1[0] - (v1x / len1) * r).toFixed(1);
    const inY = (p1[1] - (v1y / len1) * r).toFixed(1);
    const outX = (p1[0] + (v2x / len2) * r).toFixed(1);
    const outY = (p1[1] + (v2y / len2) * r).toFixed(1);
    d += ` L ${inX} ${inY} Q ${p1[0]} ${p1[1]} ${outX} ${outY}`;
  }
  const end = clean[clean.length - 1];
  d += ` L ${end[0]} ${end[1]}`;
  return d;
}

function truncateChars(str, maxChars = 18) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(4, maxChars - 1))}…`;
}

function estimateSvgTextWidth(str, fontSize = 12) {
  let units = 0;
  for (const ch of String(str ?? '')) {
    const cp = ch.codePointAt(0) || 0;
    units += cp > 0x2e80 ? 1.0 : 0.58;
  }
  return Math.ceil(units * fontSize);
}

function buildDirect45HubPath(supExitX, sy, hubX, gy, ringRadius, supSafeRight) {
  const dy = gy - sy;
  const absDy = Math.abs(dy);
  if (absDy < 2) {
    return {
      pts: [[supExitX, sy], [Number((hubX - ringRadius).toFixed(1)), gy]],
      bendX: supExitX,
    };
  }
  const bendX = Number(Math.max(supSafeRight, hubX - absDy).toFixed(1));
  const vx = hubX - bendX;
  const vy = gy - sy;
  const len = Math.hypot(vx, vy) || 1;
  const endX = Number((hubX - (vx / len) * ringRadius).toFixed(1));
  const endY = Number((gy - (vy / len) * ringRadius).toFixed(1));
  return {
    pts: [[supExitX, sy], [bendX, sy], [endX, endY]],
    bendX,
  };
}

/**
 * GPU-composited pan & zoom frame for SVG maps:
 * Keeps `.dad-orch-pan-world` at fixed base `worldW × worldH` dimensions and
 * updates `transform: translate3d(x, y, 0) scale(s)` directly during gestures
 * via rAF coalescing without mutating layout width/height.
 */

export { roundedMetroPolyline, truncateChars, estimateSvgTextWidth, buildDirect45HubPath };
