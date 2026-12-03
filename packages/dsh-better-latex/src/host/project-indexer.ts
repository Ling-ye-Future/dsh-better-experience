import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseBibFile } from '../shared/bib-parser.js';
import { parseMagicComments } from '../shared/magic-comments.js';
import {
  buildOutlineTree,
  scanTexDocument,
  type FlatSectionItem,
  type ScannedTexFile,
} from '../shared/tex-parser.js';
import type { BibEntry, LabelEntry, MacroEntry, ProjectIndex } from '../shared/types.js';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.dsh', 'dist', 'lib', '.venv', 'venv', '__pycache__', '.next', '.idea',
]);

const MAX_PROJECT_FILES = 600;

interface CachedTexRecord {
  mtimeMs: number;
  magicRoot?: string;
  magicProgram?: string;
  scanned: ScannedTexFile;
}

interface CachedBibRecord {
  mtimeMs: number;
  entries: BibEntry[];
}

export function computeExpectedPdfRel(rootFileRel: string | null, outDirRel: string): string | null {
  if (!rootFileRel) return null;
  const normRoot = rootFileRel.replaceAll('\\', '/').replace(/^\.\//, '');
  const ext = path.posix.extname(normRoot);
  const jobName = path.posix.basename(normRoot, ext);
  const normOut = outDirRel.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
  if (normOut && normOut !== '.') {
    return `${normOut}/${jobName}.pdf`;
  }
  const rootDir = path.posix.dirname(normRoot);
  return rootDir === '.' ? `${jobName}.pdf` : `${rootDir}/${jobName}.pdf`;
}

function sharedDirPrefixDepth(a: string, b: string): number {
  const dirA = path.posix.dirname(a);
  const dirB = path.posix.dirname(b);
  if (dirA === dirB) return 100;
  const partsA = dirA === '.' ? [] : dirA.split('/');
  const partsB = dirB === '.' ? [] : dirB.split('/');
  let shared = 0;
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i += 1) {
    if (partsA[i] !== partsB[i]) break;
    shared += 1;
  }
  return shared;
}

export class WorkspaceProjectIndexer {
  private texCache = new Map<string, CachedTexRecord>();
  private bibCache = new Map<string, CachedBibRecord>();
  private lastIndex: ProjectIndex | null = null;

  constructor(private readonly cwd: string) {}

  getLastIndex(): ProjectIndex {
    return (
      this.lastIndex ?? {
        rootFile: null,
        activeFile: null,
        expectedPdfFile: null,
        rootReason: 'none',
        candidateRoots: [],
        texFiles: [],
        bibFiles: [],
        linkedBibFiles: [],
        pdfFiles: [],
        outline: [],
        labels: [],
        citations: [],
        macros: [],
        packages: [],
        updatedAt: Date.now(),
      }
    );
  }

  private async walkWorkspaceFiles(outDirRel: string): Promise<{
    texFiles: string[];
    bibFiles: string[];
    pdfFiles: string[];
  }> {
    const rootReal = await realpath(this.cwd).catch(() => this.cwd);
    const texFiles: string[] = [];
    const bibFiles: string[] = [];
    const pdfFiles: string[] = [];
    const normOutDir = outDirRel.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');

    const queue: Array<{ relDir: string; insideOutDir: boolean }> = [{ relDir: '', insideOutDir: false }];
    while (queue.length > 0 && texFiles.length + bibFiles.length + pdfFiles.length < MAX_PROJECT_FILES) {
      const { relDir, insideOutDir } = queue.shift()!;
      const absDir = relDir ? path.join(rootReal, relDir) : rootReal;
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (texFiles.length + bibFiles.length + pdfFiles.length >= MAX_PROJECT_FILES) break;
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const childInOutDir = insideOutDir || Boolean(normOutDir && childRel === normOutDir);
          queue.push({ relDir: childRel, insideOutDir: childInOutDir });
          continue;
        }
        if (!entry.isFile()) continue;
        if (/\.pdf$/i.test(entry.name)) {
          pdfFiles.push(childRel);
        } else if (!insideOutDir && /\.(?:tex|ltx)$/i.test(entry.name)) {
          texFiles.push(childRel);
        } else if (!insideOutDir && /\.bib$/i.test(entry.name)) {
          bibFiles.push(childRel);
        }
      }
    }
    return { texFiles, bibFiles, pdfFiles };
  }

  private async loadTexRecord(relPath: string, rootReal: string): Promise<CachedTexRecord | null> {
    const absPath = path.join(rootReal, relPath);
    try {
      const st = await stat(absPath);
      const cached = this.texCache.get(relPath);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached;
      const content = await readFile(absPath, 'utf8');
      const magic = parseMagicComments(content);
      const scanned = scanTexDocument(content, relPath);
      const rec: CachedTexRecord = {
        mtimeMs: st.mtimeMs,
        magicRoot: magic.root,
        magicProgram: magic.program,
        scanned,
      };
      this.texCache.set(relPath, rec);
      return rec;
    } catch {
      this.texCache.delete(relPath);
      return null;
    }
  }

  private async loadBibRecord(relPath: string, rootReal: string): Promise<CachedBibRecord | null> {
    const absPath = path.join(rootReal, relPath);
    try {
      const st = await stat(absPath);
      const cached = this.bibCache.get(relPath);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached;
      const content = await readFile(absPath, 'utf8');
      const entries = parseBibFile(content, relPath);
      const rec: CachedBibRecord = { mtimeMs: st.mtimeMs, entries };
      this.bibCache.set(relPath, rec);
      return rec;
    } catch {
      this.bibCache.delete(relPath);
      return null;
    }
  }

  private resolveRelativeToFile(fromFileRel: string, targetRel: string): string {
    const baseDir = path.posix.dirname(fromFileRel);
    const joined = baseDir === '.' ? targetRel : path.posix.normalize(`${baseDir}/${targetRel}`);
    return joined.replace(/^\.\//, '');
  }

  private scoreRootCandidate(relPath: string, rec: CachedTexRecord): number {
    let score = 0;
    if (rec.scanned.hasDocumentClass && rec.scanned.documentClass !== 'subfiles') score += 100;
    if (rec.scanned.hasBeginDocument) score += 50;
    const base = path.posix.basename(relPath).toLowerCase();
    if (base === 'main.tex') score += 40;
    else if (base === 'paper.tex' || base === 'thesis.tex' || base === 'manuscript.tex') score += 30;
    else if (base === 'article.tex' || base === 'root.tex') score += 20;
    if (!relPath.includes('/')) score += 15;
    score += Math.min(20, rec.scanned.includes.length * 4);
    return score;
  }

  async refresh(opts: { pinnedRootFile?: string; activeFileRel?: string; outDir?: string } = {}): Promise<ProjectIndex> {
    const rootReal = await realpath(this.cwd).catch(() => this.cwd);
    const outDirStr = opts.outDir ?? '';
    const { texFiles, bibFiles, pdfFiles } = await this.walkWorkspaceFiles(outDirStr);

    const texMap = new Map<string, CachedTexRecord>();
    await Promise.all(
      texFiles.map(async (rel) => {
        const rec = await this.loadTexRecord(rel, rootReal);
        if (rec) texMap.set(rel, rec);
      }),
    );

    const bibMap = new Map<string, CachedBibRecord>();
    await Promise.all(
      bibFiles.map(async (rel) => {
        const rec = await this.loadBibRecord(rel, rootReal);
        if (rec) bibMap.set(rel, rec);
      }),
    );

    // Prune deleted or renamed files from long-lived caches
    for (const key of this.texCache.keys()) {
      if (!texMap.has(key)) this.texCache.delete(key);
    }
    for (const key of this.bibCache.keys()) {
      if (!bibMap.has(key)) this.bibCache.delete(key);
    }

    const candidateRoots = [...texMap.entries()]
      .filter(([, rec]) => rec.scanned.hasDocumentClass || rec.scanned.hasBeginDocument)
      .sort((a, b) => this.scoreRootCandidate(b[0], b[1]) - this.scoreRootCandidate(a[0], a[1]))
      .map(([rel]) => rel);

    const effectiveCandidates = candidateRoots.length > 0 ? candidateRoots : [...texMap.keys()];

    let rootFile: string | null = null;
    let rootReason: ProjectIndex['rootReason'] = 'none';

    const activeNorm = opts.activeFileRel
      ? opts.activeFileRel.trim().replaceAll('\\', '/').replace(/^\.\//, '')
      : '';

    const pinned = opts.pinnedRootFile?.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (pinned && texMap.has(pinned)) {
      rootFile = pinned;
      rootReason = 'pinned';
    }

    if (!rootFile && activeNorm) {
      const activeRec = texMap.get(activeNorm);
      // 1. % !TEX root magic comment
      if (activeRec?.magicRoot) {
        const resolvedMagic = this.resolveRelativeToFile(activeNorm, activeRec.magicRoot);
        if (texMap.has(resolvedMagic)) {
          rootFile = resolvedMagic;
          rootReason = 'magic-comment';
        }
      }
      // 2. Inclusion graph from \documentclass candidates (prioritizing same directory subtree!)
      if (!rootFile) {
        const rankedByProximity = [...effectiveCandidates].sort(
          (a, b) => sharedDirPrefixDepth(b, activeNorm) - sharedDirPrefixDepth(a, activeNorm),
        );
        for (const cand of rankedByProximity) {
          if (this.collectReachableTex(cand, texMap).has(activeNorm)) {
            rootFile = cand;
            rootReason = cand === activeNorm ? 'documentclass' : 'inclusion-graph';
            break;
          }
        }
      }
      // 3. Standalone .tex file opened directly
      if (!rootFile && texMap.has(activeNorm)) {
        rootFile = activeNorm;
        rootReason = activeRec?.scanned.hasDocumentClass ? 'documentclass' : 'inclusion-graph';
      }
    }

    if (!rootFile && effectiveCandidates.length > 0) {
      rootFile = effectiveCandidates[0];
      rootReason = candidateRoots.length > 0 ? 'documentclass' : 'inclusion-graph';
    }

    const flatSections: FlatSectionItem[] = [];
    const labels: LabelEntry[] = [];
    const macros: MacroEntry[] = [];
    const pkgSet = new Set<string>();
    const linkedBibs = new Set<string>();
    const visited = new Set<string>();

    const visitTex = (rel: string) => {
      if (visited.has(rel)) return;
      visited.add(rel);
      const rec = texMap.get(rel);
      if (!rec) return;

      for (const p of rec.scanned.packages) pkgSet.add(p);
      labels.push(...rec.scanned.labels);
      macros.push(...rec.scanned.macros);

      for (const b of rec.scanned.bibFiles) {
        const fromRoot = rootFile ? this.resolveRelativeToFile(rootFile, b) : b.replace(/^\.\//, '');
        const fromCur = this.resolveRelativeToFile(rel, b);
        const fromWs = b.replace(/^\.\//, '');
        if (bibMap.has(fromRoot)) linkedBibs.add(fromRoot);
        else if (bibMap.has(fromCur)) linkedBibs.add(fromCur);
        else if (bibMap.has(fromWs)) linkedBibs.add(fromWs);
      }

      type EventRow =
        | { line: number; kind: 'sec'; item: FlatSectionItem }
        | { line: number; kind: 'inc'; target: string };
      const events: EventRow[] = [
        ...rec.scanned.sections.map(item => ({ line: item.line, kind: 'sec' as const, item })),
        ...rec.scanned.includes.map(inc => ({ line: inc.line, kind: 'inc' as const, target: inc.target })),
      ].sort((a, b) => a.line - b.line);

      for (const ev of events) {
        if (ev.kind === 'sec') {
          flatSections.push(ev.item);
        } else {
          const rootRelTarget = rootFile ? this.resolveRelativeToFile(rootFile, ev.target) : ev.target;
          const fileRelTarget = this.resolveRelativeToFile(rel, ev.target);
          if (texMap.has(rootRelTarget)) visitTex(rootRelTarget);
          else if (texMap.has(fileRelTarget)) visitTex(fileRelTarget);
        }
      }
    };

    if (rootFile) {
      visitTex(rootFile);
    }

    // Strict local fallback ONLY when no \bibliography / \addbibresource was found in this project:
    // scope strictly to the rootFile's own folder (never leak across sibling paper subfolders!)
    if (linkedBibs.size === 0 && rootFile) {
      const rootDir = path.posix.dirname(rootFile);
      for (const b of bibMap.keys()) {
        if (rootDir === '.') {
          if (!b.includes('/') || /^(?:bib|refs|references)\/[^/]+$/i.test(b)) {
            linkedBibs.add(b);
          }
        } else if (b.startsWith(`${rootDir}/`)) {
          linkedBibs.add(b);
        }
      }
    }

    const citations: BibEntry[] = [];
    const seenKeys = new Set<string>();
    for (const bibRel of linkedBibs) {
      const rec = bibMap.get(bibRel);
      if (!rec) continue;
      for (const entry of rec.entries) {
        if (seenKeys.has(entry.key)) continue;
        seenKeys.add(entry.key);
        citations.push(entry);
      }
    }

    const expectedPdfFile = computeExpectedPdfRel(rootFile, outDirStr);
    const orderedPdfs = [...pdfFiles].sort((a, b) => {
      if (a === expectedPdfFile) return -1;
      if (b === expectedPdfFile) return 1;
      if (rootFile) {
        const pDiff = sharedDirPrefixDepth(b, rootFile) - sharedDirPrefixDepth(a, rootFile);
        if (pDiff !== 0) return pDiff;
      }
      return a.localeCompare(b);
    });

    const index: ProjectIndex = {
      rootFile,
      activeFile: (activeNorm && texMap.has(activeNorm) ? activeNorm : rootFile),
      expectedPdfFile,
      rootReason,
      candidateRoots: effectiveCandidates,
      texFiles,
      bibFiles,
      linkedBibFiles: [...linkedBibs],
      pdfFiles: orderedPdfs,
      outline: buildOutlineTree(flatSections),
      labels,
      citations,
      macros,
      packages: [...pkgSet],
      updatedAt: Date.now(),
    };
    this.lastIndex = index;
    return index;
  }

  getMagicProgram(rootFileRel: string): string | undefined {
    return this.texCache.get(rootFileRel)?.magicProgram;
  }

  private collectReachableTex(startRel: string, texMap: Map<string, CachedTexRecord>): Set<string> {
    const visited = new Set<string>();
    const walk = (cur: string) => {
      if (visited.has(cur)) return;
      visited.add(cur);
      const rec = texMap.get(cur);
      if (!rec) return;
      for (const inc of rec.scanned.includes) {
        const fromStart = this.resolveRelativeToFile(startRel, inc.target);
        const fromCur = this.resolveRelativeToFile(cur, inc.target);
        if (texMap.has(fromStart)) walk(fromStart);
        else if (texMap.has(fileRelTargetSafe(fromCur))) walk(fromCur);
      }
    };
    walk(startRel);
    return visited;
  }
}

function fileRelTargetSafe(rel: string): string {
  return rel.replace(/^\.\//, '');
}
