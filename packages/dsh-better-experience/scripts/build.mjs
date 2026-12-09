import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStandardPlugin, buildSuiteSharedChunks } from '../../../scripts/lib/build-helpers.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.resolve(pkgRoot, '..');

async function readWorkspacePkgVersions() {
  const versions = {};
  try {
    const entries = await readdir(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'dsh-better-experience' || entry.name === 'dsh-better-shared') {
        continue;
      }
      try {
        const raw = await readFile(path.join(packagesDir, entry.name, 'package.json'), 'utf8');
        const pkg = JSON.parse(raw);
        if (
          typeof pkg?.name === 'string'
          && pkg.name.startsWith('@local/dsh-better-')
          && typeof pkg?.version === 'string'
          && pkg.version.trim()
        ) {
          versions[pkg.name] = pkg.version.trim();
        }
      } catch {
        // Fall back to catalog defaults if an individual package manifest cannot be read.
      }
    }
  } catch {
    // Fall back cleanly when built outside the workspace directory layout.
  }
  return versions;
}

const workspaceVersions = await readWorkspacePkgVersions();

await buildStandardPlugin({
  pkgRoot,
  clientLazyChunks: true,
  clientChunks: [
    { entry: 'src/client-settings.jsx', fileName: 'client.settings.js' },
  ],
  clientDefine: {
    __WORKSPACE_PKG_VERSIONS__: JSON.stringify(workspaceVersions),
  },
});

await buildSuiteSharedChunks({ pkgRoot });
