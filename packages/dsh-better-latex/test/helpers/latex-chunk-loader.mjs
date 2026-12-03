import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { transform } from 'esbuild';

const require = createRequire(import.meta.url);
const source = new URL('../../src/client/sync-bus.ts', import.meta.url);
let transformed;

export async function createLatexChunkScope(registry = {}, loadModule, globals = {}) {
  transformed ??= readFile(source, 'utf8').then(text => transform(text, { loader: 'ts', format: 'cjs' }));
  const { code } = await transformed;
  const sandbox = {
    __dshBetterLatexChunks__: registry,
    __dshLoadChunk: loadModule,
    module: { exports: {} },
    require: spec => spec === './composer-bridge.js'
      ? { resolveLatexHostUrl: (_, name) => '/host/' + name }
      : require(spec),
    ...globals,
  };
  vm.runInNewContext(code, sandbox);
  return sandbox;
}
