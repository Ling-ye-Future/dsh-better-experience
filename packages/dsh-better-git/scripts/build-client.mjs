#!/usr/bin/env node
/**
 * Client & Host bundle builder for @local/dsh-better-git.
 *
 * Emits:
 * 1. `lib/client.js`: ultra-thin DSH boot shell registering the sidebar tab & locales (~45 KB)
 * 2. `lib/client.panel.js`: lazy Source Control UI + Store + Diff + History chunk (~265 KB)
 * 3. `lib/index.js` & `lib/shared/index.js`: minified single-file ESM Host bundles (eliminates
 *    30+ scattered ESM file imports on Node startup and strips `.d.ts` from published tarballs).
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build, transformSync } from 'esbuild'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))
const srcDir = join(root, 'src')

const BUNDLE_ID = '@local/dsh-better-git'
const EXTERNALS = new Map([['react', '__ext_react']])

const BOOT_MODULES = [
  'shared/index.ts',
  'client/locales.ts',
  'client/better-sidebar.ts',
  'client/icons.ts',
  'client-entry.ts',
]

const PANEL_MODULES = [
  'shared/index.ts',
  'client/locales.ts',
  'client/errors.ts',
  'client/generation.ts',
  'client/changes.ts',
  'client/better-sidebar.ts',
  'client/diff.ts',
  'client/diff-view.ts',
  'client/history.ts',
  'client/commit-files.ts',
  'client/diagnostics.ts',
  'client/http.ts',
  'client/watch.ts',
  'client/interval.ts',
  'client/store-types.ts',
  'client/store-state.ts',
  'client/store-requests.ts',
  'client/store-mutations.ts',
  'client/store.ts',
  'client/styles.ts',
  'client/icons.ts',
  'client/error-boundary.ts',
  'client/dialogs.ts',
  'client/browse.ts',
  'client/component-common.ts',
  'client/component-controls.ts',
  'client/component-title.ts',
  'client/component-commit.ts',
  'client/component-changes.ts',
  'client/component-diff-rows.ts',
  'client/component-diff-select.ts',
  'client/component-diff.ts',
  'client/components.ts',
  'client-panel-entry.ts',
]

function keyOf(file) {
  return file.replace(/\.tsx?$/, '')
}

function buildModule(file, moduleList) {
  const fileName = join(srcDir, file)
  const emitted = ts.transpileModule(readFileSync(fileName, 'utf8'), {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      isolatedModules: true,
      removeComments: false,
    },
  })

  if (emitted.diagnostics !== undefined && emitted.diagnostics.length > 0) {
    throw new Error(
      `build-client: ${file} failed to transpile\n` +
        ts.formatDiagnostics(emitted.diagnostics, {
          getCanonicalFileName: (name) => name,
          getCurrentDirectory: () => root,
          getNewLine: () => '\n',
        }),
    )
  }

  const key = keyOf(file)
  const usesExternal = new Set()
  const source = ts.createSourceFile(fileName, emitted.outputText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)

  const result = ts.transform(source, [
    (context) => {
      const { factory } = context
      const visit = (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require' &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const specifier = node.arguments[0].text
          if (specifier.startsWith('.')) {
            const resolved = keyOf(
              relative(srcDir, join(dirname(fileName), specifier)).split(sep).join('/').replace(/\.js$/, '.ts'),
            )
            if (!moduleList.some((module) => keyOf(module) === resolved)) {
              throw new Error(
                `build-client: ${file} requires "${specifier}", which resolves to "${resolved}" and is not in ` +
                  `the target module list.`,
              )
            }
            return factory.createCallExpression(factory.createIdentifier('__load'), undefined, [
              factory.createStringLiteral(resolved),
            ])
          }
          const mapped = EXTERNALS.get(specifier)
          if (mapped === undefined) {
            throw new Error(
              `build-client: ${file} requires "${specifier}". Allowed externals: ${[...EXTERNALS.keys()].join(', ')}.`,
            )
          }
          usesExternal.add(specifier)
          return factory.createIdentifier(mapped)
        }
        return ts.visitEachChild(node, visit, context)
      }
      return (node) => ts.visitNode(node, visit)
    },
  ])

  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed })
  const transformed = result.transformed[0]
  if (transformed === undefined) throw new Error(`build-client: transform produced no tree for ${file}`)
  const rawCode = printer.printFile(transformed)
  result.dispose()

  const minified = transformSync(rawCode, {
    loader: 'js',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
  }).code

  return { key, code: minified, usesExternal }
}

function emitClientBundle({ outRel, chunkName, moduleList, entryFile }) {
  const built = moduleList.map((file) => buildModule(file, moduleList))
  const entry = built.find((module) => module.key === keyOf(entryFile))
  if (entry === undefined) throw new Error(`build-client: entry module ${entryFile} was not compiled`)

  const externalsUsed = [...EXTERNALS.keys()].filter((specifier) =>
    built.some((module) => module.usesExternal.has(specifier)),
  )
  if (!externalsUsed.includes('react')) {
    throw new Error('build-client: bundle must require baseline react.')
  }

  const out = []
  out.push('// Generated by scripts/build-client.mjs — do not edit.')
  out.push('window.__ModuleLoader__.load({')
  out.push(`id:${JSON.stringify(BUNDLE_ID)},`)
  if (chunkName) out.push(`chunk:${JSON.stringify(chunkName)},`)
  out.push('factory:(require)=>{')
  out.push('const __dshLoadChunk=typeof require?.async==="function"?s=>require.async(s):undefined;')
  out.push('var __modules={},__loaded={};')
  out.push('function __load(k){if(k in __loaded)return __loaded[k];var m={exports:{}};__modules[k](m,m.exports);__loaded[k]=m.exports;return m.exports;}')
  for (const module of built) {
    out.push(`__modules[${JSON.stringify(module.key)}]=(module,exports)=>{${module.code.trim()}};`)
  }
  for (const specifier of externalsUsed) {
    out.push(`var ${EXTERNALS.get(specifier)}=require(${JSON.stringify(specifier)});`)
  }
  out.push(`return __load(${JSON.stringify(entry.key)});`)
  out.push('}});')
  out.push('')

  const outFile = join(root, outRel)
  mkdirSync(dirname(outFile), { recursive: true })
  const text = out.join('\n')
  writeFileSync(outFile, text, 'utf8')
  process.stdout.write(
    `build-client: ${outRel} ← ${built.length} modules, ${text.split('\n').length} lines, externals: ${externalsUsed.join(', ')}\n`,
  )
}

emitClientBundle({
  outRel: 'lib/client.js',
  chunkName: undefined,
  moduleList: BOOT_MODULES,
  entryFile: 'client-entry.ts',
})

emitClientBundle({
  outRel: 'lib/client.panel.js',
  chunkName: 'client.panel.js',
  moduleList: PANEL_MODULES,
  entryFile: 'client-panel-entry.ts',
})

// Bundle minified single-file Host entry & shared export (eliminates 30+ scattered ESM reads on startup).
await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ['src/index.ts'],
    outfile: 'lib/index.js',
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    external: ['node:*', '@deepseek-ai/*'],
    minify: true,
    legalComments: 'eof',
    banner: { js: '// @generated by scripts/build-client.mjs - DO NOT EDIT' },
  }),
  build({
    absWorkingDir: root,
    entryPoints: ['src/shared/index.ts'],
    outfile: 'lib/shared/index.js',
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    external: ['node:*', '@deepseek-ai/*'],
    minify: true,
    legalComments: 'eof',
    banner: { js: '// @generated by scripts/build-client.mjs - DO NOT EDIT' },
  }),
])

rmSync(join(root, 'lib', 'client-entry.js'), { force: true })
rmSync(join(root, 'lib', 'client-panel-entry.js'), { force: true })
