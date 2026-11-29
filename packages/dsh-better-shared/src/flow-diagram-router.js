export const MAX_FLOW_SOURCE_LENGTH = 200_000;
export const MAX_FLOW_COLUMNS = 16;
export const MAX_FLOW_NODES = 120;
export const MAX_FLOW_EDGES = 300;

export const VALID_FLOW_TONES = new Set(['primary', 'success', 'warning', 'muted', 'error', 'foreground']);
export const VALID_FLOW_ROUTES = new Set(['auto', 'bezier', 'vertical', 'rail-right', 'corridor-bottom', 'corridor-top']);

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

export function roundedOrthogonalPath(rawPts, radius = 6) {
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
    const cr = Math.min(radius, len1 * 0.42, len2 * 0.42);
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

function sampleBezierPoints(p0, p3, factor = 0.45, minDx = 20) {
  const dx = Math.max(minDx, Math.abs(p3.x - p0.x) * factor);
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

export function computeFlowLayoutRoutes({ rects, numCols, edges }) {
  if (!(rects instanceof Map) || rects.size === 0 || !Number.isInteger(numCols) || numCols <= 0) {
    return { paths: [], requiredWidth: 0, requiredHeight: 0 };
  }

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
      } else if (dst.col > src.col) {
        const estSrcY = Math.max(src.top + src.h * 0.2, Math.min(src.bottom - src.h * 0.2, dst.cy));
        const estDstY = Math.max(dst.top + dst.h * 0.2, Math.min(dst.bottom - dst.h * 0.2, src.cy));
        const p0 = { x: src.right + 1, y: estSrcY };
        const p3 = { x: dst.left - 1, y: estDstY };
        const samples = sampleBezierPoints(p0, p3, 0.45, 24);
        mode = hitsAnyObstacle(samples, rects, edge.from, edge.to, 5) ? 'corridor-bottom' : 'bezier';
      } else {
        mode = 'corridor-bottom';
      }
    }

    const { srcSide, dstSide } = computeSideForMode(mode, src, dst, edge.from, rects);
    plans.push({ idx, edge, src, dst, mode, srcSide, dstSide });
  }

  // Pass 2: Port Slotting (distribute multiple anchors cleanly along middle 52%-64% of each card border)
  const portBuckets = new Map();
  const addPort = (nodeId, side, plan, isSource, sortKey) => {
    const key = `${nodeId}:${side}`;
    if (!portBuckets.has(key)) portBuckets.set(key, []);
    portBuckets.get(key).push({ plan, isSource, sortKey });
  };

  for (const p of plans) {
    const srcSort = p.mode === 'corridor-bottom' ? 1e5 + p.dst.cy : p.dst.cy;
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
    const span = n >= 3 ? 0.64 : 0.52;
    for (let i = 0; i < n; i += 1) {
      const ratio = n === 1 ? 0.5 : (0.5 - span / 2) + (span * i) / (n - 1);
      let pt;
      if (side === 'right') pt = { x: box.right + 1, y: box.top + box.h * ratio };
      else if (side === 'left') pt = { x: box.left - 1, y: box.top + box.h * ratio };
      else if (side === 'bottom') pt = { x: box.left + box.w * ratio, y: box.bottom + 1 };
      else pt = { x: box.left + box.w * ratio, y: box.top - 1 };

      if (items[i].isSource) items[i].plan.pStart = pt;
      else items[i].plan.pEnd = pt;
    }
  }

  // Pass 3: Build SVG paths & track corridor lane offsets so parallel bypass lanes never overlap
  const railCountByCol = new Map();
  let bottomLaneCount = 0;
  let topLaneCount = 0;
  let maxPathX = maxRight;
  let maxPathY = globalMaxBottom;
  const routedPaths = [];

  for (const p of plans) {
    const { edge, src, dst, pStart, pEnd } = p;
    let { mode } = p;

    if (mode === 'bezier') {
      const samples = sampleBezierPoints(pStart, pEnd, 0.45, 20);
      if (hitsAnyObstacle(samples, rects, edge.from, edge.to, 3)) {
        mode = 'corridor-bottom';
      }
    }

    let d = '';
    if (mode === 'vertical') {
      const midY = (pStart.y + pEnd.y) / 2;
      d = roundedOrthogonalPath([
        pStart,
        { x: pStart.x, y: midY },
        { x: pEnd.x, y: midY },
        pEnd,
      ], 5);
    } else if (mode === 'rail-right') {
      const idxInCol = railCountByCol.get(src.col) || 0;
      railCountByCol.set(src.col, idxInCol + 1);
      const xRail = colMaxRight[src.col] + 11 + idxInCol * 6;
      maxPathX = Math.max(maxPathX, xRail + 4);
      d = roundedOrthogonalPath([
        pStart,
        { x: xRail, y: pStart.y },
        { x: xRail, y: pEnd.y },
        pEnd,
      ], 6);
    } else if (mode === 'corridor-bottom') {
      const yLane = globalMaxBottom + 8 + bottomLaneCount * 6;
      bottomLaneCount += 1;
      maxPathY = Math.max(maxPathY, yLane + 4);

      const pts = [pStart];
      if (p.srcSide === 'right') {
        const xSrcGap = src.col + 1 < numCols && Number.isFinite(colMinLeft[src.col + 1])
          ? (colMaxRight[src.col] + colMinLeft[src.col + 1]) / 2
          : colMaxRight[src.col] + 10;
        maxPathX = Math.max(maxPathX, xSrcGap + 4);
        pts.push({ x: xSrcGap, y: pStart.y }, { x: xSrcGap, y: yLane });
      } else {
        pts.push({ x: pStart.x, y: yLane });
      }

      if (p.dstSide === 'bottom') {
        pts.push({ x: pEnd.x, y: yLane }, pEnd);
      } else {
        const hasPrevCol = dst.col > 0 && Number.isFinite(colMaxRight[dst.col - 1]);
        const gapW = hasPrevCol ? colMinLeft[dst.col] - colMaxRight[dst.col - 1] : 0;
        const xDstGap = hasPrevCol
          ? (gapW >= 14 ? colMinLeft[dst.col] - 7 : (colMaxRight[dst.col - 1] + colMinLeft[dst.col]) / 2)
          : Math.max(2, colMinLeft[0] - 10);
        pts.push({ x: xDstGap, y: yLane }, { x: xDstGap, y: pEnd.y }, pEnd);
      }
      d = roundedOrthogonalPath(pts, 6);
    } else if (mode === 'corridor-top') {
      const yLane = Math.max(2, globalMinTop - 10 - topLaneCount * 6);
      topLaneCount += 1;
      const xDstGap = dst.col > 0 && Number.isFinite(colMaxRight[dst.col - 1])
        ? (colMaxRight[dst.col - 1] + colMinLeft[dst.col]) / 2
        : 4;
      d = roundedOrthogonalPath([
        pStart,
        { x: pStart.x, y: yLane },
        { x: xDstGap, y: yLane },
        { x: xDstGap, y: pEnd.y },
        pEnd,
      ], 6);
    } else {
      const dx = Math.max(18, Math.abs(pEnd.x - pStart.x) * 0.44);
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
      d,
    });
  }

  return {
    paths: routedPaths,
    requiredWidth: Math.ceil(maxPathX + 6),
    requiredHeight: Math.ceil(maxPathY + 6),
  };
}
