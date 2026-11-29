#!/usr/bin/env node
/**
 * Pack check: run the real `npm pack --dry-run` and assert the package contents.
 *
 * This script deliberately does not model npm's packing rules itself — it asks
 * npm and checks the answer. `npm pack --dry-run --json` prints the exact
 * file list a publish would carry, after `files`, `.npmignore`, and the
 * always-included defaults have been applied. `prepack` runs first, so the
 * check runs against a freshly built `lib/`.
 *
 * It fails when npm cannot be run, when the pack reports no files, when a path
 * that must ship is absent, or when something that must never ship (source,
 * tests, build tooling, scratch files) would be included.
 *
 * Run it with `npm run pack:check`. Pass `--json` for machine-readable output.
 * @module @local/dsh-git-scm/scripts/pack-check
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const asJson = process.argv.includes('--json')

/** Files that must be present in a pack, as package-relative POSIX paths. */
const REQUIRED = [
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'locale/en.json',
  'locale/zh.json',
  'lib/index.js',
  'lib/index.d.ts',
  'lib/service.js',
  'lib/service.d.ts',
  'lib/shared/index.js',
  'lib/shared/index.d.ts',
  'lib/client.js',
  'lib/client-entry.d.ts',
]

/**
 * Prefixes that must never be present in a pack. `lib/client.js` is the built
 * browser bundle and is expected; the `src/` tree it came from is not.
 */
const FORBIDDEN_PREFIXES = [
  'src/',
  'test/',
  'scripts/',
  'tsconfig',
  '.test-build/',
  '.dsh-probe',
  'node_modules/',
  'pnpm-lock.yaml',
  'lib/client/',
]

/**
 * `dsh.client` fields the 0.2.0-rc.1 `DshClientManifest` actually defines. The
 * browser artifact is located through `exports["./client"]`, so a hand-written
 * `entry` field would be an unknown key the manifest validator may reject.
 */
const CLIENT_FIELDS = new Set(['platform', 'inject', 'immediately', 'external'])

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/** Ask the real packer what it would publish. */
function runPacker() {
  try {
    // `npm.cmd` cannot be spawned directly on Windows: Node refuses to run a
    // `.cmd` shim without a shell (EINVAL, a deliberate command-injection
    // guard), and using `shell: true` would reintroduce shell parsing. Running
    // npm's real CLI entry point through the current Node executable avoids both
    // — it is the same program `npm.cmd` would have launched, with argv intact.
    const npmCli = process.env.npm_execpath
    const [command, args] =
      npmCli !== undefined && npmCli.endsWith('.js')
        ? [process.execPath, [npmCli, 'pack', '--dry-run', '--json']]
        : ['npm', ['pack', '--dry-run', '--json']]
    const result = spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) {
      throw new Error(
        `${command} exited ${String(result.status)}: ${(result.stderr || result.stdout).trim()}`,
      )
    }
    // `npm pack` runs the `prepack` lifecycle first, and that script's own
    // stdout (e.g. "clean: removed lib/") shares this pipe with the JSON
    // report. Parse from the first `[` instead of assuming stdout is pure JSON.
    const start = result.stdout.indexOf('[')
    if (start < 0) {
      return { available: false, reason: `npm pack --json printed no JSON: ${result.stdout.trim()}` }
    }
    const parsed = JSON.parse(result.stdout.slice(start))
    const entry = Array.isArray(parsed) ? parsed[0] : undefined
    if (entry === undefined || !Array.isArray(entry.files)) {
      return { available: false, reason: 'npm pack --json returned no file list' }
    }
    const files = entry.files.map((file) => String(file.path).split('\\').join('/')).sort()
    return {
      available: true,
      count: files.length,
      files,
      filename: entry.filename,
      unpackedSize: entry.unpackedSize,
    }
  } catch (error) {
    return { available: false, reason: String(error?.message ?? error) }
  }
}

const packer = runPacker()

const files = packer.available ? packer.files : []
const missingRequired = REQUIRED.filter((file) => !files.includes(file))
const forbidden = files.filter((file) => FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)))

// React is part of the Client platform baseline, so the bundle requires it from
// the module table but does not list it as a non-baseline `dsh.client.external`.
const declaredClient = manifest.dsh?.client ?? {}
const declaredExternal = declaredClient.external ?? []
const unknownClientFields = Object.keys(declaredClient).filter((key) => !CLIENT_FIELDS.has(key))
const exportTargets = Object.entries(manifest.exports ?? {}).flatMap(([subpath, value]) =>
  typeof value === 'object' && value !== null && 'types' in value && 'default' in value
    ? [{ subpath, types: String(value.types).replace(/^\.\//, ''), main: String(value.default).replace(/^\.\//, '') }]
    : [],
)
const missingExportTargets = exportTargets
  .flatMap((target) => [target.types, target.main])
  .filter((file) => !files.includes(file))

const problems = []
if (!packer.available) problems.push(`npm pack --dry-run could not run: ${packer.reason}`)
if (packer.available && files.length === 0) problems.push('npm pack --dry-run reported zero files')
if (missingRequired.length > 0) problems.push(`required files missing from the pack: ${missingRequired.join(', ')}`)
if (forbidden.length > 0) problems.push(`forbidden files present in the pack: ${forbidden.join(', ')}`)
if (declaredClient.platform !== 'web') {
  problems.push(`dsh.client.platform must be 'web', got ${String(declaredClient.platform)}`)
}
if (unknownClientFields.length > 0) {
  problems.push(`dsh.client declares fields outside DshClientManifest: ${unknownClientFields.join(', ')}`)
}
if (declaredExternal.includes('react')) problems.push("react is a baseline Client module and must not be listed in dsh.client.external")
if (!files.includes('lib/client.js')) problems.push('lib/client.js (the browser bundle) must ship')
if (missingExportTargets.length > 0) {
  problems.push(`exports targets that the pack does not contain: ${missingExportTargets.join(', ')}`)
}

const report = {
  package: manifest.name,
  version: manifest.version,
  private: manifest.private === true,
  packer,
  fileCount: files.length,
  files,
  missingRequired,
  forbidden,
  declaredExternal,
  unknownClientFields,
  exportTargets,
  missingExportTargets,
  problems,
  ok: problems.length === 0,
}

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} else {
  process.stdout.write(`${report.package}@${report.version} — pack:check\n`)
  if (packer.available) {
    process.stdout.write(`npm pack --dry-run would publish ${packer.count} files:\n`)
    for (const file of files) process.stdout.write(`  ${file}\n`)
    process.stdout.write(`dsh.client = ${JSON.stringify(declaredClient)}\n`)
    for (const target of exportTargets) {
      process.stdout.write(`exports["${target.subpath}"] → ${target.main} (types ${target.types})\n`)
    }
  } else {
    process.stdout.write(`npm pack --dry-run FAILED: ${packer.reason}\n`)
  }
  for (const problem of problems) process.stdout.write(`PROBLEM: ${problem}\n`)
  process.stdout.write(report.ok ? 'pack:check OK\n' : 'pack:check FAILED\n')
}

process.exit(report.ok ? 0 : 1)
