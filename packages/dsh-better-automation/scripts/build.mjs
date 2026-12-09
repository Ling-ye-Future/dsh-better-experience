import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStandardPlugin } from '../../../scripts/lib/build-helpers.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(pkgRoot, 'lib'), { recursive: true });

await buildStandardPlugin({
  pkgRoot,
  clientChunks: [
    { entry: 'src/client-panel.jsx', fileName: 'client.panel.js' },
  ],
});
