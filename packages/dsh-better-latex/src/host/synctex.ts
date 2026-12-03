import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { SyncTexForwardBox, SyncTexInverseTarget } from '../shared/types.js';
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

  // 1. Try native `synctex view` CLI first
  try {
    const { stdout } = await execFileAsync(
      'synctex',
      ['view', '-i', `${opts.line}:${col}:${opts.texAbs}`, '-o', opts.pdfAbs],
      { cwd: opts.cwd, timeout: 5000, maxBuffer: 1024 * 1024 },
    );
    const pageM = /^Page:(\d+)/m.exec(stdout);
    const hM = /^h:([-\d.]+)/m.exec(stdout) ?? /^x:([-\d.]+)/m.exec(stdout);
    const vM = /^v:([-\d.]+)/m.exec(stdout) ?? /^y:([-\d.]+)/m.exec(stdout);
    const wM = /^W:([-\d.]+)/m.exec(stdout);
    const heightM = /^H:([-\d.]+)/m.exec(stdout);
    if (pageM && hM && vM) {
      const page = Number.parseInt(pageM[1], 10);
      const x = Number.parseFloat(hM[1]);
      const v = Number.parseFloat(vM[1]);
      const w = wM ? Math.max(24, Math.abs(Number.parseFloat(wM[1]))) : 180;
      const h = heightM ? Math.max(12, Math.abs(Number.parseFloat(heightM[1]))) : 14;
      return {
        pdfPath: opts.pdfRel,
        page,
        x: Math.max(0, x),
        y: Math.max(0, v - h),
        width: w,
        height: h + 4,
      };
    }
  } catch {
    // `synctex` CLI missing or failed — fall back to pure Node .synctex.gz parser
  }

  // 2. Fallback: pure Node .synctex.gz parser
  const parsed = await loadParsedSynctex(opts.cwd, opts.pdfAbs);
  if (!parsed) return null;

  const targetNorm = opts.texRel.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
  const matchingTags = new Set<number>();
  for (const [tag, inputRel] of parsed.inputs.entries()) {
    const norm = inputRel.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
    if (norm === targetNorm || path.posix.basename(norm) === path.posix.basename(targetNorm)) {
      matchingTags.add(tag);
    }
  }
  if (matchingTags.size === 0) return null;

  let best: ParsedSynctexBox | null = null;
  let bestLineDiff = Infinity;
  for (const box of parsed.boxes) {
    if (!matchingTags.has(box.tag)) continue;
    const diff = Math.abs(box.line - opts.line);
    if (diff < bestLineDiff) {
      bestLineDiff = diff;
      best = box;
      if (diff === 0 && box.width >= 20) break;
    }
  }
  if (!best || bestLineDiff > 25) return null;

  return {
    pdfPath: opts.pdfRel,
    page: best.page,
    x: best.x,
    y: best.y,
    width: Math.max(40, best.width),
    height: Math.max(12, best.height),
  };
}

export async function inverseSyncTex(opts: {
  cwd: string;
  pdfAbs: string;
  page: number;
  x: number;
  y: number;
}): Promise<SyncTexInverseTarget | null> {
  // 1. Try native `synctex edit` CLI first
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
      return {
        file: toWorkspaceRelative(opts.cwd, absInput),
        line: Math.max(1, Number.parseInt(lineM[1], 10) || 1),
        column: Math.max(1, Number.parseInt(colM?.[1] ?? '1', 10) || 1),
      };
    }
  } catch {
    // Fall back to pure Node .synctex.gz parser
  }

  // 2. Fallback: pure Node .synctex.gz parser
  const parsed = await loadParsedSynctex(opts.cwd, opts.pdfAbs);
  if (!parsed) return null;

  let best: ParsedSynctexBox | null = null;
  let bestScore = Infinity;

  for (const box of parsed.boxes) {
    if (box.page !== opts.page) continue;
    const dx = opts.x < box.x ? box.x - opts.x : opts.x > box.x + box.width ? opts.x - (box.x + box.width) : 0;
    const dy = opts.y < box.y ? box.y - opts.y : opts.y > box.y + box.height ? opts.y - (box.y + box.height) : 0;
    // Vertical line proximity carries higher weight than horizontal column offset
    const score = dy * dy * 4 + dx * dx;
    if (score < bestScore) {
      bestScore = score;
      best = box;
    }
  }

  if (!best) return null;
  const fileRel = parsed.inputs.get(best.tag);
  if (!fileRel) return null;
  return {
    file: fileRel,
    line: best.line,
    column: 1,
  };
}
