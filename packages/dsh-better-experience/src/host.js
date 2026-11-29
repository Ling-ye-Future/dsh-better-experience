import { readFileSync } from 'node:fs';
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

function readJsonVersionAt(manifestPath) {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function resolvePackageMetadataVersion(packageName) {
  if (typeof packageName !== 'string' || !packageName || packageName.startsWith('@deepseek-ai/')) {
    return null;
  }
  if (packageName.startsWith('@local/dsh-better-')) {
    const shortName = packageName.slice('@local/'.length);
    const workspaceManifest = path.resolve(hostDir, '..', '..', shortName, 'package.json');
    const workspaceVer = readJsonVersionAt(workspaceManifest);
    if (workspaceVer) return workspaceVer;
  }
  try {
    const resolvedPath = require.resolve(`${packageName}/package.json`);
    return readJsonVersionAt(resolvedPath);
  } catch {
    return null;
  }
}

function resolveActiveModuleVersion(mod, activeEntry) {
  const direct = activeEntry?.options?.version
    ?? activeEntry?.manifest?.version
    ?? activeEntry?.package?.version
    ?? activeEntry?.pkg?.version
    ?? activeEntry?.options?.manifest?.version
    ?? activeEntry?.options?.pkg?.version;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }

  const entryDir = activeEntry?.baseDir
    ?? activeEntry?.dir
    ?? activeEntry?.options?.baseDir
    ?? activeEntry?.options?.dir;
  if (typeof entryDir === 'string' && entryDir.trim()) {
    const fromEntryDir = readJsonVersionAt(path.join(entryDir.trim(), 'package.json'));
    if (fromEntryDir) return fromEntryDir;
  }

  const candidateNames = [
    activeEntry?.options?.name,
    mod.packageName,
  ];
  for (const name of candidateNames) {
    const resolved = resolvePackageMetadataVersion(name);
    if (resolved) return resolved;
  }

  return mod.version;
}

export function inspectSuiteEntries(loaderEntries) {
  const entries = Array.isArray(loaderEntries) ? loaderEntries : [...(loaderEntries ?? [])];
  return SUITE_MODULES.map((mod) => {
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

    const version = resolveActiveModuleVersion(mod, activeEntry);

    return {
      ...mod,
      version,
      state,
      activeEntryId,
    };
  });
}

export function apply(ctx, rawConfig) {
  const getCfg = () => readSuiteConfig(rawConfig);
  if (typeof ctx?.inject !== 'function') return;

  ctx.inject(['webServer', 'connection'], (webScope) => {
    const dispose = webScope.webServer.register({
      kind: 'exact',
      path: '/better-experience/api/status',
      handler: (req, res) => {
        const rejection = checkAdmission(readService(webScope, 'connection'), req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET' && req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        }
        try {
          const rawEntries = typeof webScope.loader?.entries === 'function'
            ? [...webScope.loader.entries()]
            : [];
          const modules = inspectSuiteEntries(rawEntries);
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
