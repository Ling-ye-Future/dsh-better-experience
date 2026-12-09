/**
 * Source-hygiene tests.
 *
 * These read the source and built output as text and assert the two rules that
 * are easy to break by accident and expensive to discover later: the browser
 * half must not reach into a DSH UI-primitive module path, and the built
 * JavaScript must not bundle React. Both are stated as greps over real files, so
 * a violation fails the suite rather than relying on review.
 * @module @local/dsh-git-scm/test/hygiene
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

/**
 * The package root.
 *
 * These tests are compiled into `.test-build/test/` before they run, so the
 * module's own URL is two levels below the package root rather than one.
 */
const root = fileURLToPath(new URL('../..', import.meta.url))

/** Every file under a directory, recursively. */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

/** Source files, excluding the ambient declaration that legitimately mentions DSH modules. */
function sourceFiles(): string[] {
  return walk(join(root, 'src')).filter(
    (file) => /\.tsx?$/.test(file) && !file.endsWith('dsh-ambient.d.ts'),
  )
}

test('no runtime source imports a DSH UI primitive path', () => {
  const offenders: string[] = []
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8')
    for (const line of text.split('\n')) {
      if (!/^\s*import\b/.test(line)) continue
      if (/dsh-client-ui-primitives|dsh-ui-primitives|\/ui-primitives/.test(line)) {
        offenders.push(`${relative(root, file)}: ${line.trim()}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `client code must not import DSH UI primitives:\n${offenders.join('\n')}`)
})

test('only the client half binds DSH sidebar and slot services', () => {
  const offenders = sourceFiles().filter((file) => {
    const posix = relative(root, file).split(sep).join('/')
    if (posix.startsWith('src/client/') || posix === 'src/client-entry.ts' || posix === 'src/client-panel-entry.ts') return false
    const text = readFileSync(file, 'utf8')
    return /sidebarRightTabs|sidebar\.right\.pane\.tab/.test(text)
  })
  assert.deepEqual(
    offenders.map((file) => relative(root, file)),
    [],
    'sidebar registration belongs to the client half only',
  )
})

test('the shipped client bundle is a __ModuleLoader__ registration', () => {
  const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

  // The DSH client module system only materializes plugins registered this way.
  assert.match(bundle, /window\.__ModuleLoader__\.load\(\{/, 'client.js must call window.__ModuleLoader__.load')
  assert.match(bundle, /id:\s*"@local\/dsh-better-git"/, 'the registration id must be the package name')
  assert.match(bundle, /factory:\s*\(require\)\s*=>/, 'the registration must carry a factory(require)')

  // React must stay external: requested from the module table, never inlined.
  // `tsc`'s CommonJS emit binds it through a helper (`react_1 = require("react")`),
  // so the assertion is on the request, not on the local binding's name.
  assert.match(bundle, /require\("react"\)/, 'react must be required as an external specifier')
  for (const marker of ['react.production.min', 'ReactCurrentOwner', '__SECRET_INTERNALS', 'SECRET_INTERNALS_DO_NOT_USE']) {
    assert.ok(!bundle.includes(marker), `the bundle looks like it inlined React: ${marker}`)
  }
  assert.ok(
    !/\bcreateElement\s*=\s*function/.test(bundle),
    'the bundle defines createElement, which means React was inlined',
  )

  // No DSH UI primitive may be reached at runtime.
  assert.ok(
    !/require\(["']@deepseek-ai\//.test(bundle),
    'the bundle must not require any @deepseek-ai package at runtime',
  )
})

test('the client bundle registers its sibling modules instead of requiring them', () => {
  const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

  // A relative `require` surviving into the artifact would mean the linker did
  // not resolve it: the client module table has no relative specifiers, so the
  // bundle would throw at materialization.
  const relative = [...bundle.matchAll(/require\((["'])(\.[^"']*)\1\)/g)].map((match) => match[2])
  assert.deepEqual(relative, [], `the bundle must inline its siblings, not require them:\n${relative.join('\n')}`)

  // The wire contract is always inlined; the entry and locale modules are too.
  // Asserting on the contract module pins the one module both halves must share
  // rather than on the client's own file layout, which is free to change.
  assert.match(bundle, /__modules\["shared\/index"\]/, 'the wire contract module must be in the table')
  assert.match(bundle, /__modules\["client-entry"\]/, 'the entry module must be in the table')
})

test('no built client module requires a DSH package at runtime', () => {
  const bundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  const offenders = [...bundle.matchAll(/require\(["'](@deepseek-ai\/[^"']+)["']\)/g)].map((match) => match[1])
  assert.deepEqual(offenders, [], `built client must not require DSH packages:\n${offenders.join('\n')}`)
})

test('the built Host reaches Host services through Context, not runtime imports', () => {
  const offenders: string[] = []
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.ok(manifest.dependencies?.['@deepseek-ai/schemastery'], 'the Host schema must be an installable runtime dependency')
  for (const file of walk(join(root, 'lib'))) {
    if (!file.endsWith('.js')) continue
    if (file.endsWith(`${sep}client.js`) || file.endsWith(`${sep}client.panel.js`)) continue
    const text = readFileSync(file, 'utf8')
    // The standalone schema package is explicitly installed, unlike Host services.
    // Exempt just that import at the Host entry point; keep blocking runtime service imports.
    for (const match of text.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+["'](@deepseek-ai\/[^"']+)["']/gm)) {
      if (file === join(root, 'lib', 'index.js') && match[1] === '@deepseek-ai/schemastery') continue
      offenders.push(`${relative(root, file)}: ${match[1]}`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `built Host output must not import a DSH runtime service by value:\n${offenders.join('\n')}`,
  )
})
