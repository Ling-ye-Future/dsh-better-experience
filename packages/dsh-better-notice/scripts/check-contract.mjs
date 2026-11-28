#!/usr/bin/env node
/**
 * Contract check: verify this package declares the plugin shape DSH loads.
 *
 * Two kinds of assertion run here:
 *
 *   1. MANIFEST assertions mirror the observed contract of a working
 *      third-party DSH plugin (an ESM package whose `dsh.bundle.patch` names a
 *      cordis patch file and whose `.` / `./client` exports resolve to real
 *      files whose contents match the declared platform).
 *   2. EXECUTION assertions actually load both halves. The client half is
 *      evaluated against a stub browser environment and its registered factory
 *      is RUN, because the real loader requires `typeof exports.apply ===
 *      'function'` (`isApplicable` in cordis) — a grep cannot establish that.
 *
 * Nothing here contacts DSH; it fails loudly so a broken manifest or a module
 * face that would fail to mount is caught before install.
 *
 * Exit codes: 0 all checks pass, 1 at least one check failed.
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const failures = []
const checks = []

const check = (name, condition, detail) => {
  checks.push({ name, ok: Boolean(condition), detail })
  if (!condition) failures.push(`${name}${detail ? `: ${detail}` : ''}`)
}

const pkgPath = join(root, 'package.json')
check('package.json exists', existsSync(pkgPath))
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

// --- identity and module format -------------------------------------------
check('name is @local/dsh-better-notice', pkg.name === '@local/dsh-better-notice', pkg.name)
check('type is module', pkg.type === 'module', pkg.type)
check('main resolves to a file', typeof pkg.main === 'string' && existsSync(join(root, pkg.main)), pkg.main)
check('declares an exports map', typeof pkg.exports === 'object' && pkg.exports !== null)

// --- the dsh manifest block ------------------------------------------------
const dsh = pkg.dsh
check('dsh block present', typeof dsh === 'object' && dsh !== null)
check('manifestVersion is 1', dsh?.manifestVersion === 1, String(dsh?.manifestVersion))
check('bundle.patch is declared', typeof dsh?.bundle?.patch === 'string', dsh?.bundle?.patch)
check('client.platform is web', dsh?.client?.platform === 'web', dsh?.client?.platform)
check('client.inject is an array', Array.isArray(dsh?.client?.inject))

const patchPath = dsh?.bundle?.patch ? join(root, dsh.bundle.patch) : undefined
check('the patch file exists', patchPath !== undefined && existsSync(patchPath), patchPath)

if (patchPath !== undefined && existsSync(patchPath)) {
  const patch = readFileSync(patchPath, 'utf8')
  // The patch must both insert a row and name this package, or DSH loads nothing.
  check('patch inserts a row', /^\s*-\s*insert:/m.test(patch))
  check('patch names this package', patch.includes(pkg.name), pkg.name)
}

// --- entry points ----------------------------------------------------------
const entry = pkg.exports?.['.']?.default ?? pkg.main
check('the host entry exists', typeof entry === 'string' && existsSync(join(root, entry)), entry)

const clientEntry = pkg.exports?.['./client']?.default
check('the client export exists', typeof clientEntry === 'string' && existsSync(join(root, clientEntry)), clientEntry)

// --- the published set is exactly what the package claims -------------------
const published = Array.isArray(pkg.files) ? pkg.files : []
check('files publishes lib', published.includes('lib'), published.join(', '))
check('files publishes the patch', published.includes('cordis.patch.yml'), published.join(', '))
check('files publishes README.md', published.includes('README.md'), published.join(', '))
// There is exactly one implementation; a second source tree must not ship.
check('files does not publish a second source tree', !published.includes('src'), published.join(', '))

// --- the client half is a real plugin, verified by RUNNING its factory ------
if (typeof clientEntry === 'string' && existsSync(join(root, clientEntry))) {
  const source = readFileSync(join(root, clientEntry), 'utf8')
  const registered = []
  let factoryError
  let api

  const window = {
    // The desktop shell origin the shipped preload keys its product bridge on.
    location: { protocol: 'dsh-app:', hostname: 'app', origin: 'dsh-app://app' },
    __ModuleLoader__: { load(registration) { registered.push(registration) } },
    focus() {},
  }
  const sandbox = {
    window,
    document: { hasFocus: () => false },
    EventSource: class {
      constructor(url) { this.url = url }
      addEventListener() {}
      close() {}
    },
    Notification: class { constructor() {} },
    dshDesktop: { protocolVersion: 1 },
    console: { warn() {} },
  }
  sandbox.globalThis = sandbox

  try {
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox)
  } catch (error) {
    factoryError = error
  }

  check('the client bundle evaluates without throwing', factoryError === undefined, factoryError?.message)
  check('the client registers with __ModuleLoader__.load', registered.length === 1, `registrations: ${registered.length}`)
  check('the client registers under this package name', registered[0]?.id === pkg.name, registered[0]?.id)
  check('the registration carries a factory', typeof registered[0]?.factory === 'function')

  if (typeof registered[0]?.factory === 'function') {
    try {
      // The real loader calls the factory to obtain the module exports.
      api = registered[0].factory()
    } catch (error) {
      api = undefined
      check('the client factory runs without throwing', false, error.message)
    }
  }

  check('the factory returns a module exports object', typeof api === 'object' && api !== null)
  // This is the exact check cordis performs before it mounts a plugin row:
  // `object && typeof object === 'object' && typeof object.apply === 'function'`.
  check('the exports expose a callable apply', typeof api?.apply === 'function', typeof api?.apply)
  check('the exports expose a dispose lifecycle hook', typeof api?.dispose === 'function', typeof api?.dispose)
}

// --- no forbidden runtime dependencies -------------------------------------
const runtimeDeps = Object.keys(pkg.dependencies ?? {})
check('declares no runtime dependencies', runtimeDeps.length === 0, runtimeDeps.join(', '))

// --- the host entry is importable ESM and exports a real apply --------------
try {
  const mod = await import(new URL(`../${entry.replace(/^\.\//, '')}`, import.meta.url).href)
  check('the host entry exports an apply', typeof (mod.apply ?? mod.default) === 'function')
} catch (error) {
  check('the host entry imports cleanly', false, error.message)
}

// --- report ----------------------------------------------------------------
for (const { name, ok, detail } of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? `  (${detail})` : ''}`)
}
console.log(`\n${checks.length - failures.length}/${checks.length} contract checks passed`)
if (failures.length > 0) {
  console.error('\ncontract check failed:')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
