import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import {
  checkAdmission,
  readService,
  readVolatile,
  sendJson,
} from '@local/dsh-better-shared/host';
import { SUITE_MODULES } from './catalog.js';

const require = createRequire(import.meta.url);
const hostDir = path.dirname(fileURLToPath(import.meta.url));
const STATUS_CACHE_TTL_MS = 15_000;
const MAX_VERSION_CACHE_ENTRIES = 128;

const manifestVersionCache = new Map();
const resolvedPackagePathCache = new Map();
let statusSnapshotCache = null;

function normalizeCacheKey(raw) {
  return process.platform === 'win32' ? String(raw).toLowerCase() : String(raw);
}

function setBoundedCache(map, key, value, maxEntries = MAX_VERSION_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function invalidateSuiteStatusCache() {
  manifestVersionCache.clear();
  resolvedPackagePathCache.clear();
  statusSnapshotCache = null;
}

export const Config = z.object({
  showSettingsOverview: z.boolean().default(true).volatile()
    .description('Display the Better Experience suite status dashboard in DSH Settings.'),
  showComposerHub: z.boolean().default(true).volatile()
    .description('Display the unified compact [P&G | ▾] collaboration & supervision capsule in the session composer.'),
});

function readSuiteConfig(rawConfig) {
  return {
    showSettingsOverview: readVolatile(rawConfig?.showSettingsOverview, true) !== false,
    showComposerHub: readVolatile(rawConfig?.showComposerHub, true) !== false,
  };
}

function readDirectEntryVersion(activeEntry) {
  const direct = activeEntry?.options?.version
    ?? activeEntry?.manifest?.version
    ?? activeEntry?.package?.version
    ?? activeEntry?.pkg?.version
    ?? activeEntry?.options?.manifest?.version
    ?? activeEntry?.options?.pkg?.version;
  return typeof direct === 'string' && direct.trim() ? direct.trim() : null;
}

function readEntryDir(activeEntry) {
  const entryDir = activeEntry?.baseDir
    ?? activeEntry?.dir
    ?? activeEntry?.options?.baseDir
    ?? activeEntry?.options?.dir;
  return typeof entryDir === 'string' && entryDir.trim() ? entryDir.trim() : null;
}

function resolveCachedPackageManifestPath(packageName, now, ttlMs) {
  const key = normalizeCacheKey(packageName);
  const cached = resolvedPackagePathCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.manifestPath;
  }
  let manifestPath = null;
  try {
    manifestPath = require.resolve(`${packageName}/package.json`);
  } catch {
    manifestPath = null;
  }
  setBoundedCache(resolvedPackagePathCache, key, { manifestPath, expiresAt: now + ttlMs });
  return manifestPath;
}

async function readJsonVersionAtAsync(manifestPath, { readFileFn = readFile, now = Date.now(), ttlMs = STATUS_CACHE_TTL_MS, forceRefresh = false } = {}) {
  const key = normalizeCacheKey(manifestPath);
  if (!forceRefresh) {
    const cached = manifestVersionCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.version;
    }
  }
  let version = null;
  try {
    const parsed = JSON.parse(await readFileFn(manifestPath, 'utf8'));
    version = typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    version = null;
  }
  setBoundedCache(manifestVersionCache, key, { version, expiresAt: now + ttlMs });
  return version;
}

async function resolvePackageMetadataVersionAsync(packageName, options) {
  if (typeof packageName !== 'string' || !packageName || packageName.startsWith('@deepseek-ai/')) {
    return null;
  }
  if (packageName.startsWith('@local/dsh-better-')) {
    const shortName = packageName.slice('@local/'.length);
    const workspaceManifest = path.resolve(hostDir, '..', '..', shortName, 'package.json');
    const workspaceVer = await readJsonVersionAtAsync(workspaceManifest, options);
    if (workspaceVer) return workspaceVer;
  }
  const resolvedPath = resolveCachedPackageManifestPath(packageName, options.now, options.ttlMs);
  if (!resolvedPath) return null;
  return readJsonVersionAtAsync(resolvedPath, options);
}

async function resolveActiveModuleVersionAsync(mod, activeEntry, options) {
  const direct = readDirectEntryVersion(activeEntry);
  if (direct) return direct;

  const entryDir = readEntryDir(activeEntry);
  if (entryDir) {
    const fromEntryDir = await readJsonVersionAtAsync(path.join(entryDir, 'package.json'), options);
    if (fromEntryDir) return fromEntryDir;
  }

  const candidateNames = [
    activeEntry?.options?.name,
    mod.packageName,
  ];
  const seen = new Set();
  for (const name of candidateNames) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const resolved = await resolvePackageMetadataVersionAsync(name, options);
    if (resolved) return resolved;
  }

  return mod.version;
}

function resolveCachedModuleVersionSync(mod, activeEntry) {
  const direct = readDirectEntryVersion(activeEntry);
  if (direct) return direct;

  const now = Date.now();
  const entryDir = readEntryDir(activeEntry);
  if (entryDir) {
    const cached = manifestVersionCache.get(normalizeCacheKey(path.join(entryDir, 'package.json')));
    if (cached && cached.expiresAt > now && cached.version) return cached.version;
  }

  const pkgName = activeEntry?.options?.name || mod.packageName;
  if (typeof pkgName === 'string' && pkgName.startsWith('@local/dsh-better-')) {
    const shortName = pkgName.slice('@local/'.length);
    const workspaceManifest = path.resolve(hostDir, '..', '..', shortName, 'package.json');
    const cached = manifestVersionCache.get(normalizeCacheKey(workspaceManifest));
    if (cached && cached.expiresAt > now && cached.version) return cached.version;
  }

  return mod.version;
}

function matchSuiteModuleState(mod, entries) {
  const isMatch = (entry) => {
    const opts = entry?.options ?? {};
    if (mod.presetId) {
      return opts.id === mod.entryId
        || opts.id === 'better-presets'
        || opts.id === 'preset-collaboration-prompt'
        || (opts.name === '@deepseek-ai/dsh-agent-preset' && opts.config?.id === mod.presetId);
    }
    return opts.name === mod.packageName
      || (Array.isArray(mod.legacyNames) && mod.legacyNames.includes(opts.name));
  };

  const bundledRow = entries.find(e => e?.options?.id === mod.entryId);
  const standaloneActive = entries.find(e => e?.options?.id !== mod.entryId && !e?.disabled && isMatch(e));

  let state = 'disabled';
  let activeEntryId = null;
  let activeEntry = bundledRow ?? null;
  if (standaloneActive) {
    state = 'standalone';
    activeEntryId = standaloneActive.options?.id ?? null;
    activeEntry = standaloneActive;
  } else if (bundledRow && !bundledRow.disabled) {
    state = 'bundled';
    activeEntryId = mod.entryId;
    activeEntry = bundledRow;
  }

  return { state, activeEntryId, activeEntry };
}

function buildEntriesFingerprint(entries) {
  return entries.map((e) => {
    const opts = e?.options ?? {};
    return [
      opts.id ?? '',
      opts.name ?? '',
      e?.disabled ? '1' : '0',
      readDirectEntryVersion(e) ?? '',
      readEntryDir(e) ?? '',
      opts.config?.id ?? '',
    ].join('|');
  }).join('\n');
}

export function inspectSuiteEntries(loaderEntries) {
  const entries = Array.isArray(loaderEntries) ? loaderEntries : [...(loaderEntries ?? [])];
  return SUITE_MODULES.map((mod) => {
    const { state, activeEntryId, activeEntry } = matchSuiteModuleState(mod, entries);
    const version = resolveCachedModuleVersionSync(mod, activeEntry);
    return {
      ...mod,
      version,
      state,
      activeEntryId,
    };
  });
}

export async function inspectSuiteEntriesAsync(loaderEntries, {
  forceRefresh = false,
  ttlMs = STATUS_CACHE_TTL_MS,
  readFileFn = readFile,
  now = Date.now(),
} = {}) {
  const entries = Array.isArray(loaderEntries) ? loaderEntries : [...(loaderEntries ?? [])];
  const fingerprint = buildEntriesFingerprint(entries);
  if (
    !forceRefresh
    && statusSnapshotCache
    && statusSnapshotCache.fingerprint === fingerprint
    && statusSnapshotCache.expiresAt > now
  ) {
    return statusSnapshotCache.modules;
  }

  if (statusSnapshotCache && statusSnapshotCache.fingerprint !== fingerprint) {
    // Entries changed (plugin toggled/installed/removed) -> drop stale snapshot & path cache.
    statusSnapshotCache = null;
    resolvedPackagePathCache.clear();
  }

  const readOpts = { readFileFn, now, ttlMs, forceRefresh };
  const modules = await Promise.all(SUITE_MODULES.map(async (mod) => {
    const { state, activeEntryId, activeEntry } = matchSuiteModuleState(mod, entries);
    const version = await resolveActiveModuleVersionAsync(mod, activeEntry, readOpts);
    return {
      ...mod,
      version,
      state,
      activeEntryId,
    };
  }));

  statusSnapshotCache = {
    fingerprint,
    modules,
    expiresAt: now + ttlMs,
  };
  return modules;
}

export function apply(ctx, rawConfig) {
  const getCfg = () => readSuiteConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  const invalidationDisposers = [];
  if (typeof ctx.on === 'function') {
    for (const evName of ['internal/update', 'config', 'fork', 'dispose']) {
      try {
        const off = ctx.on(evName, () => { invalidateSuiteStatusCache(); });
        if (typeof off === 'function') invalidationDisposers.push(off);
      } catch {
        // Optional Cordis lifecycle event unavailable in mock context.
      }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const off of invalidationDisposers.splice(0)) {
        try { off(); } catch {}
      }
      invalidateSuiteStatusCache();
    }, 'dsh-better-experience: status cache lifecycle');
  }

  ctx.inject(['webServer', 'connection'], (webScope) => {
    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/better-experience/api/status',
      handler: async (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET' && req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        }
        try {
          const rawEntries = typeof webScope.loader?.entries === 'function'
            ? [...webScope.loader.entries()]
            : [];
          const modules = await inspectSuiteEntriesAsync(rawEntries);
          return sendJson(res, 200, { ok: true, config: getCfg(), modules });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });
    if (typeof webScope.effect === 'function') {
      webScope.effect(() => dispose, 'dsh-better-experience: status route');
    }
  });
}
