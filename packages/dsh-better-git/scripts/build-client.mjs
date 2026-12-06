#!/usr/bin/env node
/**
 * Client bundle builder: turn the browser half's TypeScript into the one file
 * DSH's client module system can load.
 *
 * DSH registers browser code exclusively through
 * `window.__ModuleLoader__.load({ id, factory })`. A factory's `require` can
 * only resolve specifiers present in the client module table, so a plugin's
 * browser half must ship as one self-contained bundle. Plain `tsc` cannot emit
 * that shape, and textually patching built ESM output would be fragile.
 *
 * This script therefore links the real compiled output in two steps, using only
 * the TypeScript compiler already installed as a devDependency:
 *
 * 1. `ts.transpileModule` each client source to CommonJS. Each compiled module
 *    gets its own `module`/`exports` pair, exactly as a bundler's module record
 *    would provide.
 * 2. Rewrite each `require(...)` call that targets a sibling source module into
 *    a lookup in the local module table (a real AST transform over the emitted
 *    JS, not a string substitution), and leave every external `require` alone.
 * 3. Emit one `window.__ModuleLoader__.load({ id, factory })` wrapper that
 *    declares the module table, requires only the externals the sources use,
 *    runs the modules in dependency order, and returns the entry's exports.
 *
 * The output therefore contains exactly one runtime request — `react` — which
 * comes from DSH's implicit Client platform baseline and stays external to the
 * bundle; only non-baseline requests belong in `dsh.client.external`.
 * @module @local/dsh-git-scm/scripts/build-client
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { transformSync } from 'esbuild'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))
const srcDir = join(root, 'src')

/** Registration id: must equal the package name the boot graph executes under. */
const BUNDLE_ID = '@local/dsh-better-git'

/**
 * Module specifiers the bundle leaves to the client module table, mapped to the
 * identifier the generated prologue binds. `react` is the only one and is part
 * of the implicit Client platform baseline, so it is not declared in
 * `dsh.client.external`.
 *
 * The bound identifier is prefixed so it cannot collide with a name in the
 * emitted module bodies.
 */
const EXTERNALS = new Map([['react', '__ext_react']])

/** Output path, relative to the package root. */
const OUT = 'lib/client.js'

/**
 * The bundle's modules, in dependency order: each module's dependencies must
 * already be registered in the table before its factory runs.
 *
 * `__load` is a hoisted function declaration and every body is registered before
 * any of them runs, so this order is not load-bearing; it is kept accurate so the
 * list reads as the module graph it describes, and so a reader can see at a
 * glance that every client source is linked in. Adding a file under `src/client/`
 * without listing it here fails the build with `not in the bundle`, which is the
 * intended fail-loud behavior.
 */
const MODULES = [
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
  'client-entry.ts',
]

/** The module whose exports become the bundle's exports. */
const ENTRY = 'client-entry.ts'

/** Module-table key for a source file: its path without the extension. */
function keyOf(file) {
  return file.replace(/\.tsx?$/, '')
}

/**
 * Compile one source to CommonJS and rewrite its sibling requires onto the
 * generated module table.
 * @param {string} file - source file name relative to `src/`.
 * @returns {{ key: string; code: string; usesExternal: Set<string> }}
 */
function buildModule(file) {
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

  // A real AST transform: only genuine call expressions named `require` with a
  // literal argument are considered, so a string or a comment can never be
  // mistaken for an import.
  const result = ts.transform(source, [
    (context) => {
      const { factory } = context
      /** @param {ts.Node} node */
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
            // Resolve exactly as the browser module graph would: relative to the
            // requiring file, with the compiled `.js` extension mapped back onto
            // the TypeScript source that produced it.
            const resolved = keyOf(
              relative(srcDir, join(dirname(fileName), specifier)).split(sep).join('/').replace(/\.js$/, '.ts'),
            )
            if (!MODULES.some((module) => keyOf(module) === resolved)) {
              throw new Error(
                `build-client: ${file} requires "${specifier}", which resolves to "${resolved}" and is not in ` +
                  `the bundle. Add it to MODULES in this script.`,
              )
            }
            // The rewrite must yield the sibling's *exports*, not its factory:
            // `__load(key)` runs the factory once and memoizes the exports, so
            // `tsc`'s `const x = require("./sibling.js")` binds the same object
            // the sibling populated. `__load` is a hoisted function declaration,
            // so a module may name a sibling declared later in MODULES.
            return factory.createCallExpression(factory.createIdentifier('__load'), undefined, [
              factory.createStringLiteral(resolved),
            ])
          }
          const mapped = EXTERNALS.get(specifier)
          if (mapped === undefined) {
            throw new Error(
              `build-client: ${file} requires "${specifier}". The client bundle may only require ` +
                `${[...EXTERNALS.keys()].join(', ')}; add a non-baseline request here AND to ` +
                `dsh.client.external in package.json, or inline it into the bundle instead.`,
            )
          }
          usesExternal.add(specifier)
          // Rewrite the request onto the prologue's binding instead of leaving
          // `require("react")` in place. Leaving it would make every module that
          // uses React call `require` again, so the bundle would request the
          // module once per using module rather than once in total — and a
          // stricter host could count those requests as separate dependencies.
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

//#region compile
const built = MODULES.map((file) => buildModule(file))
const entry = built.find((module) => module.key === keyOf(ENTRY))
if (entry === undefined) throw new Error(`build-client: entry module ${ENTRY} was not compiled`)

const externalsUsed = [...EXTERNALS.keys()].filter((specifier) =>
  built.some((module) => module.usesExternal.has(specifier)),
)
if (!externalsUsed.includes('react')) {
  throw new Error(
    'build-client: the client half no longer requires the baseline react module. Update the bundle policy.',
  )
}
//#endregion

//#region emit
const out = []
out.push('// Generated by scripts/build-client.mjs — do not edit.')
out.push('window.__ModuleLoader__.load({')
out.push(`id:${JSON.stringify(BUNDLE_ID)},`)
out.push('factory:(require)=>{')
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

const outFile = join(root, OUT)
mkdirSync(dirname(outFile), { recursive: true })
const text = out.join('\n')
writeFileSync(outFile, text, 'utf8')

// `tsc` also emits `lib/client-entry.js` because the entry participates in the
// build for its declarations. That JavaScript is the plain ESM build of the
// browser half, which the client module system would never load (it only
// materializes `window.__ModuleLoader__.load` registrations), so leaving it
// would put a second, misleading client artifact in the package. The bundle
// written above replaces it; `lib/client-entry.d.ts` is kept, because it is the
// target of the './client' export's `types` condition.
const staleJs = join(root, 'lib', `${keyOf(ENTRY)}.js`)
rmSync(staleJs, { force: true })

process.stdout.write(
  `build-client: ${OUT} ← ${built.length} modules, ${text.split('\n').length} lines, ` +
    `externals: ${externalsUsed.join(', ')}\n`,
)
//#endregion
