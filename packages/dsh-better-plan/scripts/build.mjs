import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRichDocPlugin } from '../../../scripts/lib/build-helpers.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await buildRichDocPlugin({
  pkgRoot,
  scopeSelector: '.dbp-preview',
  noticeTitle: 'Third-party notices for the bundled Better Plan Preview client and host.',
  clientChunks: [{ entry: 'src/client-panel.jsx', fileName: 'client.panel.js' }],
});
