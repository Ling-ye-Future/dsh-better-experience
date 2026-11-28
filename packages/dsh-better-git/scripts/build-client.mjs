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
  'client/store.ts',
  'client/styles.ts',
  'client/icons.ts',
  'client/error-boundary.ts',
  'client/dialogs.ts',
  'client/browse.ts',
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
  const code = printer.printFile(transformed)
  result.dispose()

  return { key, code, usesExternal }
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
out.push(`// Sources: ${MODULES.map((file) => `src/${file}`).join(', ')}`)
out.push('window.__ModuleLoader__.load({')
out.push(`\tid: ${JSON.stringify(BUNDLE_ID)},`)
out.push('\tfactory: (require) => {')
out.push('\t\tvar __modules = {};')
out.push('\t\tvar __loaded = {};')
out.push('')

// The table and the loader are declared BEFORE anything can run, so registering
// the factory has no dependency on the module table being ready, and the entry
// body runs last.
out.push('\t\tfunction __load(key) {')
out.push('\t\t\tif (key in __loaded) return __loaded[key];')
out.push('\t\t\tvar module = { exports: {} };')
out.push('\t\t\t__modules[key](module, module.exports);')
out.push('\t\t\t__loaded[key] = module.exports;')
out.push('\t\t\treturn module.exports;')
out.push('\t\t}')
out.push('')

// One closure per module. Every body is registered before any of them runs, so
// declaration order inside the bundle cannot produce a half-initialized sibling.
for (const module of built) {
  out.push(`\t\t__modules[${JSON.stringify(module.key)}] = (module, exports) => {`)
  out.push(module.code.replace(/^\n+|\n+$/g, ''))
  out.push('\t\t};')
  out.push('')
}

// External requires run before any module body, so every module can read its
// externals from the factory scope. Resolving them here — after the table is
// registered but before the entry runs — keeps registration independent of the
// module table's own readiness.
for (const specifier of externalsUsed) {
  out.push(`\t\tvar ${EXTERNALS.get(specifier)} = require(${JSON.stringify(specifier)});`)
}
out.push('')

// The entry runs last; every sibling it needs is already in the table.
out.push(`\t\treturn __load(${JSON.stringify(entry.key)});`)
out.push('\t}')
out.push('});')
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
