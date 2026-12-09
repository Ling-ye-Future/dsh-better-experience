import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStandardPlugin } from '../../../scripts/lib/build-helpers.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await buildStandardPlugin({
  pkgRoot,
  clientChunks: [
    { entry: 'src/client-panel.jsx', fileName: 'client.panel.js' },
  ],
});
