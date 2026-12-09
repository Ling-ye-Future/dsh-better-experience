import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStandardPlugin } from '../../../scripts/lib/build-helpers.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await buildStandardPlugin({
  pkgRoot,
  hostEntry: 'src/host/index.ts',
  clientEntry: 'src/client/index.tsx',
  clientChunks: [
    { entry: 'src/client/panel.tsx', fileName: 'client.panel.js' },
  ],
});
