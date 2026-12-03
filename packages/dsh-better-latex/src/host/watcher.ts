import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';

const SOURCE_EXT_RE = /\.(?:tex|ltx|sty|cls|bib|bst|bbx|cbx)$/i;
const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '.dsh', 'dist', 'lib', '.venv', 'venv', '__pycache__']);

export class DebouncedLatexWatcher {
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private changedRelPaths = new Set<string>();
  private suppressedUntil = new Map<string, number>();

  constructor(
    private readonly cwd: string,
    private readonly getDelayMs: () => number,
    private readonly getOutDirRel: () => string,
    private readonly onSourceFilesChanged: (changedRelPaths: string[]) => void,
  ) {}

  start(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.cwd, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const norm = String(filename).replaceAll('\\', '/').replace(/^\.\//, '');
        if (!SOURCE_EXT_RE.test(norm)) return;

        const segments = norm.split('/');
        if (segments.some(seg => IGNORED_SEGMENTS.has(seg))) return;

        const outDir = this.getOutDirRel().trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
        if (outDir && (norm === outDir || norm.startsWith(`${outDir}/`))) return;

        // Skip self-triggered fs-save events within suppression window so onSave doesn't double-fire
        const now = Date.now();
        const suppressExp = this.suppressedUntil.get(norm);
        if (suppressExp !== undefined) {
          if (now < suppressExp) return;
          this.suppressedUntil.delete(norm);
        }

        this.changedRelPaths.add(path.posix.normalize(norm));
        this.scheduleFlush();
      });
      this.watcher.on('error', () => {
        // Recursive fs.watch unsupported on exotic mounts — degrade gracefully without crashing host.
        this.dispose();
      });
    } catch {
      this.watcher = null;
    }
  }

  private pruneExpiredSuppressions(now: number): void {
    for (const [key, exp] of this.suppressedUntil.entries()) {
      if (exp <= now) this.suppressedUntil.delete(key);
    }
  }

  /**
   * Mark a file path as just saved by our own `fs-save` RPC so `fs.watch` won't fire a duplicate event.
   */
  suppressNextWatchEvent(relPath: string, durationMs = 600): void {
    const now = Date.now();
    this.pruneExpiredSuppressions(now);
    const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
    this.suppressedUntil.set(norm, now + durationMs);
  }

  private scheduleFlush(): void {
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.min(10_000, Math.max(300, this.getDelayMs()));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pruneExpiredSuppressions(Date.now());
      const batch = [...this.changedRelPaths];
      this.changedRelPaths.clear();
      if (batch.length > 0) {
        this.onSourceFilesChanged(batch);
      }
    }, delay);
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      try { this.watcher.close(); } catch { /* ignore */ }
      this.watcher = null;
    }
    this.changedRelPaths.clear();
    this.suppressedUntil.clear();
  }
}
