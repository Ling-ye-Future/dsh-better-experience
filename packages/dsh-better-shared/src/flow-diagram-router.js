export const MAX_FLOW_SOURCE_LENGTH = 200_000;
export const MAX_FLOW_COLUMNS = 16;
export const MAX_FLOW_NODES = 120;
export const MAX_FLOW_EDGES = 300;

export const VALID_FLOW_TONES = new Set(['primary', 'success', 'warning', 'muted', 'error', 'foreground']);
export const VALID_FLOW_ROUTES = new Set([
  'auto',
  'bezier',
  'step',
  'vertical',
  'rail-right',
  'corridor-bottom',
  'corridor-top',
]);

function cleanStr(val, maxLen = 240) {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  return String(val).trim().slice(0, maxLen);
}

function cleanStrArray(arr, maxItems = 12, maxLen = 160) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const s = cleanStr(item, maxLen);
    if (s) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeTone(raw, fallback = 'primary') {
  const key = cleanStr(raw, 24).toLowerCase();
  if (key === 'danger' || key === 'critical') return 'error';
  if (key === 'pass') return 'success';
  if (key === 'warn') return 'warning';
  return VALID_FLOW_TONES.has(key) ? key : fallback;
}

function normalizeRoute(raw) {
  const key = cleanStr(raw, 32).toLowerCase();
  return VALID_FLOW_ROUTES.has(key) ? key : 'auto';
}

export function parseFlowDiagramSpec(rawCode) {
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    return { ok: false, error: 'Empty flow-diagram JSON specification.' };
  }
  if (rawCode.length > MAX_FLOW_SOURCE_LENGTH) {
    return { ok: false, error: `Flow diagram specification exceeds ${MAX_FLOW_SOURCE_LENGTH} characters.` };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON: ${msg}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Root specification must be a JSON object.' };
  }
  if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) {
    return { ok: false, error: 'Specification must define a non-empty "columns" array.' };
  }
  if (parsed.columns.length > MAX_FLOW_COLUMNS) {
    return { ok: false, error: `Too many columns (${parsed.columns.length} > ${MAX_FLOW_COLUMNS}).` };
  }

  const seenNodeIds = new Set();
  const columns = [];
  let totalNodes = 0;

  for (let cIdx = 0; cIdx < parsed.columns.length; cIdx += 1) {
    const rawCol = parsed.columns[cIdx];
    if (!rawCol || typeof rawCol !== 'object' || Array.isArray(rawCol)) {
      return { ok: false, error: `Column at index ${cIdx} must be an object.` };
    }
    const colId = cleanStr(rawCol.id, 64) || `col-${cIdx + 1}`;
    const colTitle = cleanStr(rawCol.title, 120) || `Stage ${cIdx + 1}`;
    const rawNodes = Array.isArray(rawCol.nodes) ? rawCol.nodes : [];
    const nodes = [];

    for (let nIdx = 0; nIdx < rawNodes.length; nIdx += 1) {
      totalNodes += 1;
      if (totalNodes > MAX_FLOW_NODES) {
        return { ok: false, error: `Too many nodes (> ${MAX_FLOW_NODES}).` };
      }
      const rawNode = rawNodes[nIdx];
      if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
        return { ok: false, error: `Node ${nIdx} in column "${colId}" must be an object.` };
      }
      const id = cleanStr(rawNode.id, 80);
      const title = cleanStr(rawNode.title, 140);
      if (!id || !title) {
        return { ok: false, error: `Every node in column "${colId}" requires non-empty "id" and "title".` };
      }
      if (seenNodeIds.has(id)) {
        return { ok: false, error: `Duplicate node id "${id}".` };
      }
      seenNodeIds.add(id);

      const row = Number.isInteger(rawNode.row) && rawNode.row >= 1 && rawNode.row <= 32
        ? rawNode.row
        : (nIdx + 1);
      const rowSpan = Number.isInteger(rawNode.rowSpan) && rawNode.rowSpan >= 1 && rawNode.rowSpan <= 16
        ? rawNode.rowSpan
        : 1;

      nodes.push({
        id,
        title,
        metric: cleanStr(rawNode.metric, 40),
        metricTone: normalizeTone(rawNode.metricTone, 'muted'),
        lines: cleanStrArray(rawNode.lines, 6, 180),
        row,
        rowSpan,
        dashed: rawNode.dashed === true,
        surface: rawNode.surface === 'secondary' ? 'secondary' : 'card',
        paths: cleanStrArray(rawNode.paths, 16, 64),
        tip: cleanStr(rawNode.tip, 320),
        file: cleanStr(rawNode.file, 320),
      });
    }

    columns.push({ id: colId, title: colTitle, nodes });
  }

  if (totalNodes === 0) {
    return { ok: false, error: 'Specification must contain at least one node.' };
  }

  const views = [];
  if (Array.isArray(parsed.views) && parsed.views.length > 0) {
    const seenViewIds = new Set();
    for (const rawView of parsed.views.slice(0, 12)) {
      if (!rawView || typeof rawView !== 'object') continue;
      const id = cleanStr(rawView.id, 64);
      const label = cleanStr(rawView.label, 64);
      if (!id || !label || seenViewIds.has(id)) continue;
      seenViewIds.add(id);
      views.push({
        id,
        label,
        badge: cleanStr(rawView.badge, 80),
        tag: cleanStr(rawView.tag, 100),
        desc: cleanStr(rawView.desc, 320),
      });
    }
  }
  if (views.length === 0) {
    views.push({
      id: 'all',
      label: cleanStr(parsed.defaultViewLabel, 64) || 'All',
      badge: cleanStr(parsed.defaultBadge, 80),
      tag: cleanStr(parsed.defaultTag, 100),
      desc: cleanStr(parsed.defaultCaption, 320),
    });
  }

  const edges = [];
  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  if (rawEdges.length > MAX_FLOW_EDGES) {
    return { ok: false, error: `Too many edges (${rawEdges.length} > ${MAX_FLOW_EDGES}).` };
  }
  for (let eIdx = 0; eIdx < rawEdges.length; eIdx += 1) {
    const rawEdge = rawEdges[eIdx];
    if (!rawEdge || typeof rawEdge !== 'object') continue;
    const from = cleanStr(rawEdge.from, 80);
    const to = cleanStr(rawEdge.to, 80);
    if (!from || !to || from === to) continue;
    if (!seenNodeIds.has(from) || !seenNodeIds.has(to)) {
      return { ok: false, error: `Edge ${eIdx} references unknown node ("${from}" -> "${to}").` };
    }
    edges.push({
      from,
      to,
      tone: normalizeTone(rawEdge.tone, 'primary'),
      dashed: rawEdge.dashed === true,
      route: normalizeRoute(rawEdge.route),
      paths: cleanStrArray(rawEdge.paths, 16, 64),
      label: cleanStr(rawEdge.label, 60),
    });
  }

  return {
    ok: true,
    graph: {
      title: cleanStr(parsed.title, 120),
      mode: parsed.mode === 'standalone' ? 'standalone' : 'inline',
      views,
      columns,
      edges,
    },
  };
}

export function cubicPoint(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  return {
    x: mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
    y: mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y,
  };
}

export function hitsAnyObstacle(pts, rects, skipA, skipB, pad = 5) {
  for (const [id, r] of rects.entries()) {
    if (id === skipA || id === skipB) continue;
    for (const p of pts) {
      if (p.x >= r.left - pad && p.x <= r.right + pad && p.y >= r.top - pad && p.y <= r.bottom + pad) {
        return true;
      }
    }
  }
  return false;
}

export function roundedOrthogonalPath(rawPts, radius = 8) {
  const pts = [rawPts[0]];
  for (let i = 1; i < rawPts.length; i += 1) {
    if (Math.hypot(rawPts[i].x - pts[pts.length - 1].x, rawPts[i].y - pts[pts.length - 1].y) >= 1) {
      pts.push(rawPts[i]);
    }
  }
  if (pts.length < 2) return '';
  if (pts.length === 2) {
    return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`;
  }

  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const cross = len1 > 0 && len2 > 0
      ? Math.abs((v1x / len1) * (v2y / len2) - (v1y / len1) * (v2x / len2))
      : 0;
    if (cross < 0.02 || len1 < 2 || len2 < 2) {
      d += ` L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
      continue;
    }
    const cr = Math.min(radius, len1 * 0.44, len2 * 0.44);
    const ex = curr.x - (v1x / len1) * cr;
    const ey = curr.y - (v1y / len1) * cr;
    const fx = curr.x + (v2x / len2) * cr;
    const fy = curr.y + (v2y / len2) * cr;
    d += ` L ${ex.toFixed(1)} ${ey.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${fx.toFixed(1)} ${fy.toFixed(1)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

function sampleBezierPoints(p0, p3, factor = 0.45, minDx = 16) {
  const spanX = Math.abs(p3.x - p0.x);
  const dx = Math.min(Math.max(minDx, spanX * factor), Math.max(minDx, spanX * 0.56));
  const c1 = { x: p0.x + dx, y: p0.y };
  const c2 = { x: p3.x - dx, y: p3.y };
  const samples = [];
  for (let t = 0.08; t <= 0.92; t += 0.07) {
    samples.push(cubicPoint(p0, c1, c2, p3, t));
  }
  return samples;
}

function computeSideForMode(mode, src, dst, edgeFrom, rects) {
  if (mode === 'vertical') {
    return {
      srcSide: dst.cy >= src.cy ? 'bottom' : 'top',
      dstSide: dst.cy >= src.cy ? 'top' : 'bottom',
    };
  }
  if (mode === 'rail-right') {
    return { srcSide: 'right', dstSide: 'right' };
  }
  if (mode === 'corridor-bottom') {
    let hasBelowInCol = false;
    for (const [oid, other] of rects.entries()) {
      if (oid !== edgeFrom && other.col === src.col && other.top > src.bottom - 2) {
        hasBelowInCol = true;
        break;
      }
    }
    return {
      srcSide: hasBelowInCol ? 'right' : 'bottom',
      dstSide: dst.col === 0 ? 'bottom' : 'left',
    };
  }
  if (mode === 'corridor-top') {
    return { srcSide: 'top', dstSide: 'left' };
  }
  return { srcSide: 'right', dstSide: 'left' };
}

function allocateGutterLanes(segmentsByGutter, colMaxRight, colMinLeft, metrics) {
  const xBySegId = new Map();
  for (const [gutterIdx, segs] of segmentsByGutter.entries()) {
    if (!segs || segs.length === 0) continue;
    const ordered = [...segs].sort((a, b) => (
      a.roleOrder - b.roleOrder
      || a.minY - b.minY
      || a.maxY - b.maxY
      || a.planIdx - b.planIdx
    ));

    // Greedy interval coloring: segments whose Y intervals do not overlap (with 8px buffer)
    // can share the same centered lane; overlapping vertical segments get distinct lanes.
    const lanes = [];
    for (const seg of ordered) {
      let placedLane = -1;
      for (let lIdx = 0; lIdx < lanes.length; lIdx += 1) {
        const lane = lanes[lIdx];
        if (seg.roleOrder >= lane.maxRoleOrder) {
          const overlaps = lane.intervals.some(iv => seg.minY <= iv.maxY + 8 && seg.maxY >= iv.minY - 8);
          if (!overlaps) {
            placedLane = lIdx;
            break;
          }
        }
      }
      if (placedLane === -1) {
        placedLane = lanes.length;
        lanes.push({ maxRoleOrder: seg.roleOrder, intervals: [] });
      }
      lanes[placedLane].maxRoleOrder = Math.max(lanes[placedLane].maxRoleOrder, seg.roleOrder);
      lanes[placedLane].intervals.push({ minY: seg.minY, maxY: seg.maxY });
      seg.laneIdx = placedLane;
    }

    const totalLanes = lanes.length;
    const gapLeft = colMaxRight[gutterIdx];
    const gapRight = colMinLeft[gutterIdx + 1];
    const hasBounds = Number.isFinite(gapLeft) && Number.isFinite(gapRight) && gapRight > gapLeft;
    const gapW = hasBounds ? gapRight - gapLeft : 36;
    const gapMid = hasBounds ? (gapLeft + gapRight) / 2 : (Number.isFinite(gapLeft) ? gapLeft + 18 : 18);
    const usableSpan = Math.max(0, gapW - metrics.gutterPad * 2);
    const pitch = totalLanes > 1 ? Math.min(metrics.gutterPitch, usableSpan / (totalLanes - 1)) : 0;

    for (const seg of ordered) {
      const x = gapMid + (seg.laneIdx - (totalLanes - 1) / 2) * pitch;
      xBySegId.set(seg.id, x);
    }
  }
  return xBySegId;
}

export function computeFlowLayoutRoutes({ rects, numCols, edges, density = 'balanced' }) {
  if (!(rects instanceof Map) || rects.size === 0 || !Number.isInteger(numCols) || numCols <= 0) {
    return { paths: [], requiredWidth: 0, requiredHeight: 0 };
  }

  const isSpacious = density === 'spacious';
  const metrics = {
    cornerRadius: isSpacious ? 8 : 7,
    bottomBaseOffset: isSpacious ? 18 : 15,
    bottomLanePitch: isSpacious ? 9 : 8,
    topBaseOffset: isSpacious ? 16 : 13,
    topLanePitch: isSpacious ? 9 : 8,
    railBaseOffset: isSpacious ? 16 : 14,
    railPitch: isSpacious ? 9 : 8,
    gutterPad: isSpacious ? 10 : 8,
    gutterPitch: isSpacious ? 9 : 7.5,
  };

  const colMinLeft = Array(numCols).fill(Infinity);
  const colMaxRight = Array(numCols).fill(-Infinity);
  let globalMinTop = Infinity;
  let globalMaxBottom = -Infinity;
  let maxRight = 0;

  for (const box of rects.values()) {
    const c = box.col;
    if (c >= 0 && c < numCols) {
      colMinLeft[c] = Math.min(colMinLeft[c], box.left);
      colMaxRight[c] = Math.max(colMaxRight[c], box.right);
    }
    globalMinTop = Math.min(globalMinTop, box.top);
    globalMaxBottom = Math.max(globalMaxBottom, box.bottom);
    maxRight = Math.max(maxRight, box.right);
  }

  // Pass 1: Determine optimal route mode & port sides per edge
  const plans = [];
  const edgeList = Array.isArray(edges) ? edges : [];
  for (let idx = 0; idx < edgeList.length; idx += 1) {
    const edge = edgeList[idx];
    const src = rects.get(edge.from);
    const dst = rects.get(edge.to);
    if (!src || !dst) continue;

    let mode = edge.route && edge.route !== 'auto' ? edge.route : null;
    if (!mode) {
      if (src.col === dst.col) {
        const minY = Math.min(src.bottom, dst.bottom);
        const maxY = Math.max(src.top, dst.top);
        let blocked = false;
        for (const [oid, other] of rects.entries()) {
          if (oid !== edge.from && oid !== edge.to && other.col === src.col) {
            if (other.bottom > minY + 2 && other.top < maxY - 2) {
              blocked = true;
              break;
            }
          }
        }
        mode = blocked ? 'rail-right' : 'vertical';
      } else if (dst.col === src.col + 1) {
        const dy = Math.abs(dst.cy - src.cy);
        const gentleThreshold = Math.max(34, Math.min(src.h, dst.h) * 0.42);
        if (dy > gentleThreshold) {
          mode = 'step';
        } else {
          const estSrcY = Math.max(src.top + src.h * 0.22, Math.min(src.bottom - src.h * 0.22, dst.cy));
          const estDstY = Math.max(dst.top + dst.h * 0.22, Math.min(dst.bottom - dst.h * 0.22, src.cy));
          const samples = sampleBezierPoints({ x: src.right + 1.5, y: estSrcY }, { x: dst.left - 1.5, y: estDstY }, 0.45, 16);
          mode = hitsAnyObstacle(samples, rects, edge.from, edge.to, 5) ? 'step' : 'bezier';
        }
      } else if (dst.col > src.col + 1) {
        const estSrcY = Math.max(src.top + src.h * 0.22, Math.min(src.bottom - src.h * 0.22, dst.cy));
        const estDstY = Math.max(dst.top + dst.h * 0.22, Math.min(dst.bottom - dst.h * 0.22, src.cy));
        const samples = sampleBezierPoints({ x: src.right + 1.5, y: estSrcY }, { x: dst.left - 1.5, y: estDstY }, 0.45, 22);
        mode = hitsAnyObstacle(samples, rects, edge.from, edge.to, 5) ? 'corridor-bottom' : 'bezier';
      } else {
        mode = 'corridor-bottom';
      }
    }

    const { srcSide, dstSide } = computeSideForMode(mode, src, dst, edge.from, rects);
    plans.push({ idx, edge, src, dst, mode, srcSide, dstSide });
  }

  // Pass 2: Port Slotting (distribute anchors cleanly inside safe middle band, away from rounded corners)
  const portBuckets = new Map();
  const addPort = (nodeId, side, plan, isSource, sortKey) => {
    const key = `${nodeId}:${side}`;
    if (!portBuckets.has(key)) portBuckets.set(key, []);
    portBuckets.get(key).push({ plan, isSource, sortKey });
  };

  for (const p of plans) {
    const srcSort = p.mode === 'corridor-bottom' ? 1e5 + p.dst.cx : p.dst.cy;
    const dstSort = p.mode === 'corridor-bottom' ? 1e5 + p.src.cx : p.src.cy;
    addPort(p.edge.from, p.srcSide, p, true, srcSort);
    addPort(p.edge.to, p.dstSide, p, false, dstSort);
  }

  for (const [key, items] of portBuckets.entries()) {
    items.sort((a, b) => a.sortKey - b.sortKey);
    const sepIdx = key.lastIndexOf(':');
    const nodeId = key.slice(0, sepIdx);
    const side = key.slice(sepIdx + 1);
    const box = rects.get(nodeId);
    const n = items.length;
    const span = n >= 3 ? 0.54 : 0.42;
    const padY = Math.min(12, box.h * 0.22);
    const padX = Math.min(14, box.w * 0.2);

    for (let i = 0; i < n; i += 1) {
      const ratio = n === 1 ? 0.5 : (0.5 - span / 2) + (span * i) / (n - 1);
      const yPos = Math.max(box.top + padY, Math.min(box.bottom - padY, box.top + box.h * ratio));
      const xPos = Math.max(box.left + padX, Math.min(box.right - padX, box.left + box.w * ratio));
      const outset = items[i].isSource ? 1.5 : 1.5;
      let pt;
      if (side === 'right') pt = { x: box.right + outset, y: yPos };
      else if (side === 'left') pt = { x: box.left - outset, y: yPos };
      else if (side === 'bottom') pt = { x: xPos, y: box.bottom + outset };
      else pt = { x: xPos, y: box.top - outset };

      if (items[i].isSource) items[i].plan.pStart = pt;
      else items[i].plan.pEnd = pt;
    }
  }

  // Pass 3a: Post-slotting collision check, corridor Y-lanes & gutter vertical segment registration
  let bottomLaneCount = 0;
  let topLaneCount = 0;
  const segmentsByGutter = new Map();
  const registerGutterSeg = (gutterIdx, seg) => {
    if (gutterIdx < 0 || gutterIdx >= numCols - 1) return;
    if (!segmentsByGutter.has(gutterIdx)) segmentsByGutter.set(gutterIdx, []);
    segmentsByGutter.get(gutterIdx).push(seg);
  };

  for (const p of plans) {
    if (p.mode === 'bezier') {
      const samples = sampleBezierPoints(p.pStart, p.pEnd, 0.45, 16);
      if (hitsAnyObstacle(samples, rects, p.edge.from, p.edge.to, 3)) {
        p.mode = p.dst.col === p.src.col + 1 ? 'step' : 'corridor-bottom';
      }
    }

    if (p.mode === 'corridor-bottom') {
      p.yLane = globalMaxBottom + metrics.bottomBaseOffset + bottomLaneCount * metrics.bottomLanePitch;
      bottomLaneCount += 1;
      if (p.srcSide === 'right' && p.src.col < numCols - 1) {
        registerGutterSeg(p.src.col, {
          id: `src:${p.idx}`,
          planIdx: p.idx,
          roleOrder: 0,
          minY: Math.min(p.pStart.y, p.yLane),
          maxY: Math.max(p.pStart.y, p.yLane),
        });
      }
      if (p.dstSide === 'left' && p.dst.col > 0) {
        registerGutterSeg(p.dst.col - 1, {
          id: `dst:${p.idx}`,
          planIdx: p.idx,
          roleOrder: 3,
          minY: Math.min(p.pEnd.y, p.yLane),
          maxY: Math.max(p.pEnd.y, p.yLane),
        });
      }
    } else if (p.mode === 'corridor-top') {
      p.yLane = Math.max(4, globalMinTop - metrics.topBaseOffset - topLaneCount * metrics.topLanePitch);
      topLaneCount += 1;
      if (p.dstSide === 'left' && p.dst.col > 0) {
        registerGutterSeg(p.dst.col - 1, {
          id: `dst:${p.idx}`,
          planIdx: p.idx,
          roleOrder: 3,
          minY: Math.min(p.pEnd.y, p.yLane),
          maxY: Math.max(p.pEnd.y, p.yLane),
        });
      }
    } else if (p.mode === 'step') {
      const gIdx = Math.min(p.src.col, p.dst.col);
      registerGutterSeg(gIdx, {
        id: `step:${p.idx}`,
        planIdx: p.idx,
        roleOrder: p.pEnd.y >= p.pStart.y ? 1 : 2,
        minY: Math.min(p.pStart.y, p.pEnd.y),
        maxY: Math.max(p.pStart.y, p.pEnd.y),
      });
    }
  }

  const gutterLaneX = allocateGutterLanes(segmentsByGutter, colMaxRight, colMinLeft, metrics);

  // Pass 3b: Emit rounded orthogonal & Bezier SVG paths
  const railCountByCol = new Map();
  let maxPathX = maxRight;
  let maxPathY = globalMaxBottom;
  const routedPaths = [];

  for (const p of plans) {
    const { edge, src, dst, pStart, pEnd, mode } = p;
    let d = '';

    if (mode === 'vertical') {
      const midY = (pStart.y + pEnd.y) / 2;
      d = roundedOrthogonalPath([
        pStart,
        { x: pStart.x, y: midY },
        { x: pEnd.x, y: midY },
        pEnd,
      ], 6);
    } else if (mode === 'step') {
      const fallbackMid = (colMaxRight[src.col] + colMinLeft[dst.col]) / 2;
      const xStep = gutterLaneX.get(`step:${p.idx}`) ?? fallbackMid;
      d = roundedOrthogonalPath([
        pStart,
        { x: xStep, y: pStart.y },
        { x: xStep, y: pEnd.y },
        pEnd,
      ], metrics.cornerRadius);
    } else if (mode === 'rail-right') {
      const idxInCol = railCountByCol.get(src.col) || 0;
      railCountByCol.set(src.col, idxInCol + 1);
      const xRail = colMaxRight[src.col] + metrics.railBaseOffset + idxInCol * metrics.railPitch;
      maxPathX = Math.max(maxPathX, xRail + 6);
      d = roundedOrthogonalPath([
        pStart,
        { x: xRail, y: pStart.y },
        { x: xRail, y: pEnd.y },
        pEnd,
      ], metrics.cornerRadius);
    } else if (mode === 'corridor-bottom') {
      const yLane = p.yLane;
      maxPathY = Math.max(maxPathY, yLane + 6);

      const pts = [pStart];
      if (p.srcSide === 'right') {
        const xSrcGap = src.col < numCols - 1
          ? (gutterLaneX.get(`src:${p.idx}`) ?? (colMaxRight[src.col] + colMinLeft[src.col + 1]) / 2)
          : colMaxRight[src.col] + metrics.railBaseOffset;
        maxPathX = Math.max(maxPathX, xSrcGap + 6);
        pts.push({ x: xSrcGap, y: pStart.y }, { x: xSrcGap, y: yLane });
      } else {
        pts.push({ x: pStart.x, y: yLane });
      }

      if (p.dstSide === 'bottom') {
        pts.push({ x: pEnd.x, y: yLane }, pEnd);
      } else {
        const xDstGap = dst.col > 0
          ? (gutterLaneX.get(`dst:${p.idx}`) ?? (colMaxRight[dst.col - 1] + colMinLeft[dst.col]) / 2)
          : Math.max(4, colMinLeft[0] - 12);
        pts.push({ x: xDstGap, y: yLane }, { x: xDstGap, y: pEnd.y }, pEnd);
      }
      d = roundedOrthogonalPath(pts, metrics.cornerRadius);
    } else if (mode === 'corridor-top') {
      const yLane = p.yLane;
      const xDstGap = dst.col > 0
        ? (gutterLaneX.get(`dst:${p.idx}`) ?? (colMaxRight[dst.col - 1] + colMinLeft[dst.col]) / 2)
        : 4;
      d = roundedOrthogonalPath([
        pStart,
        { x: pStart.x, y: yLane },
        { x: xDstGap, y: yLane },
        { x: xDstGap, y: pEnd.y },
        pEnd,
      ], metrics.cornerRadius);
    } else {
      const spanX = Math.abs(pEnd.x - pStart.x);
      const dx = Math.min(Math.max(16, spanX * 0.45), Math.max(16, spanX * 0.56));
      d = `M ${pStart.x.toFixed(1)} ${pStart.y.toFixed(1)} C ${(pStart.x + dx).toFixed(1)} ${pStart.y.toFixed(1)}, ${(pEnd.x - dx).toFixed(1)} ${pEnd.y.toFixed(1)}, ${pEnd.x.toFixed(1)} ${pEnd.y.toFixed(1)}`;
    }

    routedPaths.push({
      idx: p.idx,
      from: edge.from,
      to: edge.to,
      mode,
      tone: edge.tone || 'primary',
      dashed: edge.dashed === true,
      paths: edge.paths || [],
      label: edge.label || '',
      pStart: { x: +pStart.x.toFixed(1), y: +pStart.y.toFixed(1) },
      pEnd: { x: +pEnd.x.toFixed(1), y: +pEnd.y.toFixed(1) },
      d,
    });
  }

  return {
    paths: routedPaths,
    requiredWidth: Math.ceil(maxPathX + 8),
    requiredHeight: Math.ceil(maxPathY + 8),
  };
}
