import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { findTexParagraphRange } from '../shared/tex-parser.js';
import type { SyncTexForwardBox, SyncTexHighlightRect, SyncTexInverseTarget } from '../shared/types.js';
import { toWorkspaceRelative } from './security.js';

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(gunzip);
const SYNCTEX_CACHE_MAX_ENTRIES = 4;

interface CachedSynctexEntry {
  mtimeMs: number;
  size: number;
  data: ParsedSynctexData;
}

const synctexCache = new Map<string, CachedSynctexEntry>();
let synctexCacheHits = 0;
let synctexCacheMisses = 0;

export function clearSynctexCache(): void {
  synctexCache.clear();
  synctexCacheHits = 0;
  synctexCacheMisses = 0;
}

export function getSynctexCacheStats(): { size: number; hits: number; misses: number; maxEntries: number } {
  return {
    size: synctexCache.size,
    hits: synctexCacheHits,
    misses: synctexCacheMisses,
    maxEntries: SYNCTEX_CACHE_MAX_ENTRIES,
  };
}

interface ParsedSynctexBox {
  kind: string;
  page: number;
  tag: number;
  line: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ParsedSynctexData {
  inputs: Map<number, string>;
  boxes: ParsedSynctexBox[];
}

const RECORD_RE = /^([\[(vhxkg$])(\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/;

/**
 * Pure Node parser for `.synctex.gz` / `.synctex` files.
 * Converts scaled points (`sp`) into PDF points (`bp`, 72 dpi, origin top-left).
 */
export function parseSynctexContent(rawText: string, cwd: string, syncDir: string): ParsedSynctexData {
  const inputs = new Map<number, string>();
  const boxes: ParsedSynctexBox[] = [];

  let unit = 1;
  let magnification = 1000;
  let xOffsetSp = 0;
  let yOffsetSp = 0;
  let inContent = false;
  let currentPage = 0;

  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  let spToBp = (1 * 1) / 65781.76;

  for (const line of lines) {
    if (!inContent) {
      if (line.startsWith('Input:')) {
        const firstColon = 6;
        const secondColon = line.indexOf(':', firstColon);
        if (secondColon !== -1) {
          const tag = Number.parseInt(line.slice(firstColon, secondColon), 10);
          const rawPath = line.slice(secondColon + 1).trim();
          if (Number.isFinite(tag) && rawPath) {
            const abs = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(syncDir, rawPath);
            inputs.set(tag, toWorkspaceRelative(cwd, abs));
          }
        }
      } else if (line.startsWith('Unit:')) {
        const v = Number.parseFloat(line.slice(5).trim());
        if (Number.isFinite(v) && v > 0) unit = v;
      } else if (line.startsWith('Magnification:')) {
        const v = Number.parseFloat(line.slice(14).trim());
        if (Number.isFinite(v) && v > 0) magnification = v;
      } else if (line.startsWith('X Offset:')) {
        const v = Number.parseFloat(line.slice(9).trim());
        if (Number.isFinite(v)) xOffsetSp = v;
      } else if (line.startsWith('Y Offset:')) {
        const v = Number.parseFloat(line.slice(9).trim());
        if (Number.isFinite(v)) yOffsetSp = v;
      } else if (line.startsWith('Content:')) {
        spToBp = (unit * (magnification / 1000)) / 65781.76;
        inContent = true;
      }
      continue;
    }

    if (line.startsWith('{')) {
      const p = Number.parseInt(line.slice(1), 10);
      if (Number.isFinite(p) && p > 0) currentPage = p;
      continue;
    }
    if (line.startsWith('}')) {
      currentPage = 0;
      continue;
    }
    if (currentPage <= 0 || !line) continue;

    const m = RECORD_RE.exec(line);
    if (!m) continue;
    const kind = m[1];
    const tag = Number.parseInt(m[2], 10);
    const lineNum = Number.parseInt(m[3], 10);
    if (!inputs.has(tag) || lineNum <= 0) continue;

    const rawX = Number.parseInt(m[4], 10) + xOffsetSp;
    const rawY = Number.parseInt(m[5], 10) + yOffsetSp;
    const rawW = m[6] !== undefined ? Number.parseInt(m[6], 10) : 0;
    const rawH = m[7] !== undefined ? Number.parseInt(m[7], 10) : 0;
    const rawD = m[8] !== undefined ? Number.parseInt(m[8], 10) : 0;

    const xBp = rawX * spToBp;
    const baselineYBp = rawY * spToBp;
    const wBp = Math.max(kind === '(' || kind === '[' ? 24 : 8, Math.abs(rawW * spToBp));
    const hBp = Math.max(10, Math.abs(rawH * spToBp) + Math.abs(rawD * spToBp));
    const topYBp = baselineYBp - Math.max(9, Math.abs(rawH * spToBp));

    boxes.push({
      kind,
      page: currentPage,
      tag,
      line: lineNum,
      x: Math.max(0, xBp),
      y: Math.max(0, topYBp),
      width: wBp,
      height: hBp,
    });
  }

  return { inputs, boxes };
}

async function locateSynctexFile(
  pdfAbs: string,
): Promise<{ path: string; compressed: boolean; mtimeMs: number; size: number } | null> {
  const dir = path.dirname(pdfAbs);
  const base = path.basename(pdfAbs, path.extname(pdfAbs));
  const gzPath = path.join(dir, `${base}.synctex.gz`);
  try {
    const st = await stat(gzPath);
    if (st.isFile()) return { path: gzPath, compressed: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch { /* ignore */ }
  const plainPath = path.join(dir, `${base}.synctex`);
  try {
    const st = await stat(plainPath);
    if (st.isFile()) return { path: plainPath, compressed: false, mtimeMs: st.mtimeMs, size: st.size };
  } catch { /* ignore */ }
  return null;
}

async function loadParsedSynctex(cwd: string, pdfAbs: string): Promise<ParsedSynctexData | null> {
  const found = await locateSynctexFile(pdfAbs);
  if (!found) return null;

  const cacheKey = `${cwd}\0${found.path}`;
  const cached = synctexCache.get(cacheKey);
  if (cached && cached.mtimeMs === found.mtimeMs && cached.size === found.size) {
    synctexCacheHits += 1;
    // Refresh LRU recency
    synctexCache.delete(cacheKey);
    synctexCache.set(cacheKey, cached);
    return cached.data;
  }

  synctexCacheMisses += 1;
  const bytes = await readFile(found.path);
  const rawText = found.compressed ? (await gunzipAsync(bytes)).toString('utf8') : bytes.toString('utf8');
  const data = parseSynctexContent(rawText, cwd, path.dirname(found.path));

  synctexCache.delete(cacheKey);
  synctexCache.set(cacheKey, { mtimeMs: found.mtimeMs, size: found.size, data });
  while (synctexCache.size > SYNCTEX_CACHE_MAX_ENTRIES) {
    const oldestKey = synctexCache.keys().next().value;
    if (oldestKey === undefined) break;
    synctexCache.delete(oldestKey);
  }
  return data;
}

async function readTexParagraphRangeSafe(
  texAbs: string,
  targetLine: number,
): Promise<{ startLine: number; endLine: number }> {
  const safeLine = Math.max(1, Math.floor(targetLine));
  try {
    const source = await readFile(texAbs, 'utf8');
    return findTexParagraphRange(source, safeLine);
  } catch {
    return { startLine: safeLine, endLine: safeLine };
  }
}

const SAME_COLUMN_GAP_BP = 14;
const OVERSIZED_VBOX_BP = 90;

/**
 * Merge SyncTeX boxes into clean per-line/per-column highlight rectangles so two-column
 * layouts never merge across the column gutter while marking cursor-line rects `primary`.
 */
export function mergeSyncTexRects(
  boxes: Array<{ kind?: string; page: number; line?: number; x: number; y: number; width: number; height: number; primary?: boolean }>,
  primaryLine?: number,
): SyncTexHighlightRect[] {
  if (boxes.length === 0) return [];
  const nonContainer = boxes.filter(b => !(b.kind === '[' && b.height > OVERSIZED_VBOX_BP));
  const working = nonContainer.length > 0 ? nonContainer : boxes;

  const sorted = [...working].sort((a, b) => (
    a.page - b.page
    || a.y - b.y
    || a.x - b.x
  ));

  const merged: SyncTexHighlightRect[] = [];
  for (const box of sorted) {
    const isPrimary = Boolean(box.primary || (primaryLine !== undefined && box.line === primaryLine));
    const bx1 = Math.max(0, box.x);
    const by1 = Math.max(0, box.y);
    const bw = Math.max(8, box.width);
    const bh = Math.max(10, box.height);
    const bx2 = bx1 + bw;
    const by2 = by1 + bh;

    let hit: SyncTexHighlightRect | null = null;
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const cur = merged[i];
      if (cur.page !== box.page) break;
      const curY2 = cur.y + cur.height;
      const centerDiff = Math.abs((cur.y + cur.height / 2) - (by1 + bh / 2));
      const sameLine = Math.abs(cur.y - by1) <= Math.max(5, Math.min(cur.height, bh) * 0.55)
        || (by1 < curY2 && cur.y < by2 && centerDiff <= Math.max(6, Math.min(cur.height, bh) * 0.65));
      if (!sameLine) continue;

      const curX2 = cur.x + cur.width;
      const sameColumn = bx1 <= curX2 + SAME_COLUMN_GAP_BP && cur.x <= bx2 + SAME_COLUMN_GAP_BP;
      if (!sameColumn) continue;

      hit = cur;
      break;
    }

    if (hit) {
      const nextX1 = Math.min(hit.x, bx1);
      const nextX2 = Math.max(hit.x + hit.width, bx2);
      const nextY1 = Math.min(hit.y, by1);
      const nextY2 = Math.max(hit.y + hit.height, by2);
      hit.x = nextX1;
      hit.y = nextY1;
      hit.width = nextX2 - nextX1;
      hit.height = nextY2 - nextY1;
      if (isPrimary) hit.primary = true;
    } else {
      merged.push({
        page: box.page,
        x: bx1,
        y: by1,
        width: Math.max(24, bw),
        height: Math.max(12, bh),
        ...(isPrimary ? { primary: true } : {}),
      });
    }
  }

  // Final pass: clamp widths/heights for crisp visual highlight strips
  return merged.map(r => ({
    page: r.page,
    x: r.x,
    y: r.y,
    width: Math.max(36, r.width),
    height: Math.max(12, r.height),
    ...(r.primary ? { primary: true } : {}),
  }));
}

function parseSynctexViewCliBlocks(stdout: string): SyncTexHighlightRect[] {
  const blocks = stdout.split(/(?=^Page:\d+)/m);
  const raw: Array<{ page: number; x: number; y: number; width: number; height: number; primary: boolean }> = [];
  for (const block of blocks) {
    const pageM = /^Page:(\d+)/m.exec(block);
    const hM = /^h:([-\d.]+)/m.exec(block) ?? /^x:([-\d.]+)/m.exec(block);
    const vM = /^v:([-\d.]+)/m.exec(block) ?? /^y:([-\d.]+)/m.exec(block);
    if (!pageM || !hM || !vM) continue;
    const wM = /^W:([-\d.]+)/m.exec(block);
    const heightM = /^H:([-\d.]+)/m.exec(block);
    const page = Number.parseInt(pageM[1], 10);
    const x = Number.parseFloat(hM[1]);
    const v = Number.parseFloat(vM[1]);
    const w = wM ? Math.max(24, Math.abs(Number.parseFloat(wM[1]))) : 180;
    const h = heightM ? Math.max(12, Math.abs(Number.parseFloat(heightM[1]))) : 14;
    raw.push({
      page,
      x: Math.max(0, x),
      y: Math.max(0, v - h),
      width: w,
      height: h + 4,
      primary: true,
    });
  }
  return mergeSyncTexRects(raw);
}

export async function forwardSyncTex(opts: {
  cwd: string;
  pdfAbs: string;
  pdfRel: string;
  texAbs: string;
  texRel: string;
  line: number;
  column?: number;
}): Promise<SyncTexForwardBox | null> {
  const col = Math.max(0, opts.column ?? 0);
  const paraRange = await readTexParagraphRangeSafe(opts.texAbs, opts.line);

  // 1. Prefer cached pure-Node .synctex.gz parser so we can gather ALL boxes across the full paragraph
  //    in <1ms without spawning per-line subprocesses.
  const parsed = await loadParsedSynctex(opts.cwd, opts.pdfAbs);
  if (parsed) {
    const targetNorm = opts.texRel.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
    const matchingTags = new Set<number>();
    for (const [tag, inputRel] of parsed.inputs.entries()) {
      const norm = inputRel.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
      if (norm === targetNorm || path.posix.basename(norm) === path.posix.basename(targetNorm)) {
        matchingTags.add(tag);
      }
    }

    if (matchingTags.size > 0) {
      const paraBoxes: ParsedSynctexBox[] = [];
      let closestLine = -1;
      let closestDiff = Infinity;

      for (const box of parsed.boxes) {
        if (!matchingTags.has(box.tag)) continue;
        if (box.line >= paraRange.startLine && box.line <= paraRange.endLine) {
          paraBoxes.push(box);
        }
        const diff = Math.abs(box.line - opts.line);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestLine = box.line;
        }
      }

      if (paraBoxes.length === 0 && closestLine > 0 && closestDiff <= 25) {
        for (const box of parsed.boxes) {
          if (matchingTags.has(box.tag) && box.line === closestLine) {
            paraBoxes.push(box);
          }
        }
      }

      if (paraBoxes.length > 0) {
        // Determine exact primary line inside paraBoxes (closest to opts.line)
        let primaryLine = paraBoxes[0].line;
        let bestPrimaryDiff = Infinity;
        for (const b of paraBoxes) {
          const d = Math.abs(b.line - opts.line);
          if (d < bestPrimaryDiff) {
            bestPrimaryDiff = d;
            primaryLine = b.line;
          }
        }
        const rects = mergeSyncTexRects(paraBoxes, primaryLine);
        const anchor = rects.find(r => r.primary) ?? rects[0];
        if (anchor) {
          return {
            pdfPath: opts.pdfRel,
            page: anchor.page,
            x: anchor.x,
            y: anchor.y,
            width: Math.max(40, anchor.width),
            height: Math.max(12, anchor.height),
            rects,
          };
        }
      }
    }
  }

  // 2. Fallback: native `synctex view` CLI (parse ALL output blocks, not just the first)
  try {
    const { stdout } = await execFileAsync(
      'synctex',
      ['view', '-i', `${opts.line}:${col}:${opts.texAbs}`, '-o', opts.pdfAbs],
      { cwd: opts.cwd, timeout: 5000, maxBuffer: 1024 * 1024 },
    );
    const rects = parseSynctexViewCliBlocks(stdout);
    const anchor = rects[0];
    if (anchor) {
      return {
        pdfPath: opts.pdfRel,
        page: anchor.page,
        x: anchor.x,
        y: anchor.y,
        width: anchor.width,
        height: anchor.height,
        rects,
      };
    }
  } catch {
    // `synctex` CLI missing or failed
  }

  return null;
}

export async function inverseSyncTex(opts: {
  cwd: string;
  pdfAbs: string;
  page: number;
  x: number;
  y: number;
}): Promise<SyncTexInverseTarget | null> {
  let baseTarget: SyncTexInverseTarget | null = null;

  // 1. Prefer cached pure-Node .synctex.gz parser (<1ms, zero subprocess spawn).
  const parsed = await loadParsedSynctex(opts.cwd, opts.pdfAbs);
  if (parsed) {
    let best: ParsedSynctexBox | null = null;
    let bestScore = Infinity;

    for (const box of parsed.boxes) {
      if (box.page !== opts.page) continue;
      if (box.kind === '[' && box.height > OVERSIZED_VBOX_BP) continue;
      const dx = opts.x < box.x ? box.x - opts.x : opts.x > box.x + box.width ? opts.x - (box.x + box.width) : 0;
      const dy = opts.y < box.y ? box.y - opts.y : opts.y > box.y + box.height ? opts.y - (box.y + box.height) : 0;
      // Vertical line proximity carries higher weight than horizontal column offset
      const score = dy * dy * 4 + dx * dx;
      if (score < bestScore) {
        bestScore = score;
        best = box;
      }
    }

    if (best) {
      const fileRel = parsed.inputs.get(best.tag);
      if (fileRel) {
        baseTarget = {
          file: fileRel,
          line: best.line,
          column: 1,
        };
      }
    }
  }

  // 2. Fallback: native `synctex edit` CLI when .synctex.gz is unavailable or unmatched
  if (!baseTarget) {
    try {
      const { stdout } = await execFileAsync(
        'synctex',
        ['edit', '-o', `${opts.page}:${opts.x.toFixed(2)}:${opts.y.toFixed(2)}:${opts.pdfAbs}`],
        { cwd: opts.cwd, timeout: 5000, maxBuffer: 1024 * 1024 },
      );
      const inputM = /^Input:(.+)$/m.exec(stdout);
      const lineM = /^Line:(\d+)/m.exec(stdout);
      const colM = /^Column:(-?\d+)/m.exec(stdout);
      if (inputM && lineM) {
        const rawInput = inputM[1].trim();
        const absInput = path.isAbsolute(rawInput) ? path.normalize(rawInput) : path.resolve(path.dirname(opts.pdfAbs), rawInput);
        baseTarget = {
          file: toWorkspaceRelative(opts.cwd, absInput),
          line: Math.max(1, Number.parseInt(lineM[1], 10) || 1),
          column: Math.max(1, Number.parseInt(colM?.[1] ?? '1', 10) || 1),
        };
      }
    } catch {
      // `synctex` CLI missing or failed
    }
  }

  if (!baseTarget) return null;

  const texAbs = path.resolve(opts.cwd, baseTarget.file);
  const range = await readTexParagraphRangeSafe(texAbs, baseTarget.line);
  return {
    ...baseTarget,
    startLine: range.startLine,
    endLine: range.endLine,
  };
}
