import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A runner invoked by node:test still needs independent reporters, not the parent IPC protocol.
const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
const { values } = parseArgs({ options: {
  fast: { type: 'boolean' },
  serial: { type: 'boolean' },
  filter: { type: 'string', multiple: true, default: [] },
} });

function runNode(args, cwd, label, output) {
  output.push('\n=== [' + label + '] ===\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
      windowsHide: true,
    });
    child.stdout.on('data', data => output.push(data));
    child.stderr.on('data', data => output.push(data));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error('[' + label + '] ' + (signal ? 'terminated by ' + signal : 'exited with code ' + code)));
    });
  });
}

async function collectTestFiles(dir, suffix) {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter(e => e.isFile() && e.name.endsWith(suffix))
    .map(e => path.join(e.parentPath ?? e.path, e.name))
    .sort();
}

async function verifyPresetsSync() {
  process.stdout.write('\n=== [presets-suite:sync-check] ===\n');
  const presetRaw = await readFile(path.join(repoRoot, 'packages', 'dsh-better-presets', 'cordis.patch.yml'), 'utf8');
  const suiteRaw = await readFile(path.join(repoRoot, 'packages', 'dsh-better-experience', 'cordis.patch.yml'), 'utf8');
  const yamlOpts = { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: str => str }] };
  const presetCfg = YAML.parse(presetRaw, yamlOpts)?.[0]?.insert?.[0]?.config;
  const suiteEntries = YAML.parse(suiteRaw, yamlOpts)?.[0]?.insert ?? [];
  const suitePreset = suiteEntries.find(e => e?.id === 'exp-preset-collaboration-prompt');
  assert.ok(presetCfg, 'Missing config in dsh-better-presets/cordis.patch.yml');
  assert.ok(suitePreset?.config, 'Missing exp-preset-collaboration-prompt config in dsh-better-experience/cordis.patch.yml');
  assert.deepEqual(suitePreset.config, presetCfg, 'Suite cordis.patch.yml collaboration-prompt config drifted from dsh-better-presets!');
  process.stdout.write('✓ Collaboration preset YAML matches suite bundle patch\n');
}

const SUITES = [
  { name: 'dsh-better-shared', dir: 'dsh-better-shared', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-presets', dir: 'dsh-better-presets', testSubdir: 'test', suffix: '.test.mjs' },
  {
    name: 'dsh-better-notice',
    dir: 'dsh-better-notice',
    preScript: 'scripts/check-contract.mjs',
    testSubdir: 'tests',
    suffix: '.test.mjs',
  },
  { name: 'dsh-better-view', dir: 'dsh-better-view', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-latex', dir: 'dsh-better-latex', testSubdir: 'test', suffix: '.test.mjs', typecheck: true },
  { name: 'dsh-better-plan', dir: 'dsh-better-plan', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-ssh', dir: 'dsh-better-ssh', testSubdir: 'tests', suffix: '.test.mjs' },
  { name: 'dsh-better-toolkit', dir: 'dsh-better-toolkit', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-tools-ctrl', dir: 'dsh-better-tools-ctrl', testSubdir: 'test', suffix: '.test.mjs', typecheck: true },
  { name: 'dsh-better-automation', dir: 'dsh-better-automation', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-experience', dir: 'dsh-better-experience', testSubdir: 'test', suffix: '.test.mjs' },
];

const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const cpuCount = availableParallelism();

function testArgs(files, maxConcurrency = 2) {
  // Workspace workers already provide parallelism. Bound the nested process
  // fan-out so subprocess-heavy tests stay within their real runtime deadlines.
  if (values.serial) return ['--test', ...files];
  const perSuite = Math.max(1, Math.min(maxConcurrency, Math.floor(cpuCount / workers)));
  return ['--test', '--test-concurrency=' + perSuite, ...files];
}

function normalizedName(value) {
  const name = value.replace(/^@local\//, '');
  return name.startsWith('dsh-better-') ? name : 'dsh-better-' + name;
}

async function runSuite(suite, output) {
  const pkgDir = path.join(repoRoot, 'packages', suite.dir);
  if (suite.typecheck) {
    await runNode([tscBin, '-p', 'tsconfig.json', '--noEmit'], pkgDir, suite.name + ':typecheck', output);
  }
  if (suite.preScript) {
    await runNode([suite.preScript], pkgDir, suite.name + ':contract', output);
  }
  const files = await collectTestFiles(path.join(pkgDir, suite.testSubdir), suite.suffix);
  if (!files.length) throw new Error('No test files for ' + suite.name);
  await runNode(testArgs(files), pkgDir, suite.name, output);
}

async function runGit(output) {
  const pkgDir = path.join(repoRoot, 'packages', 'dsh-better-git');
  await runNode(['scripts/clean.mjs', 'test'], pkgDir, 'dsh-better-git:clean-test', output);
  await runNode([tscBin, '-p', 'tsconfig.test.json'], pkgDir, 'dsh-better-git:compile-test', output);
  const all = await collectTestFiles(path.join(pkgDir, '.test-build', 'test'), '.test.js');
  const files = values.fast ? all.filter(file => !file.replaceAll('\\', '/').includes('/test/host/')) : all;
  if (!files.length) throw new Error('No compiled tests for dsh-better-git');
  const label = values.fast ? 'dsh-better-git (fast: client+shared)' : 'dsh-better-git';
  // Git accounts for most test files; let it use its share of CPU slots.
  await runNode(testArgs(files, 4), pkgDir, label, output);
}

function testSummary(log) {
  const counts = {};
  for (const match of log.matchAll(/^(?:ℹ |# )(tests|pass|fail|skipped) (\d+)\s*$/gm)) {
    counts[match[1]] = Number(match[2]);
  }
  return Object.hasOwn(counts, 'tests') ? ' · ' + (counts.pass ?? 0) + ' passed, ' + (counts.skipped ?? 0) + ' skipped' : '';
}

const tasks = [
  // Start the longest suite first; a single worker still uses the original order.
  ...(values.serial ? [] : [{ name: 'dsh-better-git', run: runGit }]),
  ...SUITES.map(suite => ({ name: suite.name, run: output => runSuite(suite, output) })),
  ...(values.serial ? [{ name: 'dsh-better-git', run: runGit }] : []),
];
const requested = new Set(values.filter.map(normalizedName));
for (const name of requested) {
  if (!tasks.some(task => task.name === name)) throw new Error('Unknown test suite: ' + name);
}
const selected = requested.size ? tasks.filter(task => requested.has(task.name)) : tasks;
await verifyPresetsSync();

const wallStart = performance.now();
const results = [];
let next = 0;
async function worker() {
  for (let index = next++; index < selected.length; index = next++) {
    const task = selected[index];
    const output = [];
    const start = performance.now();
    let error;
    try { await task.run(output); } catch (e) { error = e; }
    const log = Buffer.concat(output.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).toString('utf8');
    results.push({ name: task.name, elapsed: performance.now() - start, error, summary: testSummary(log), log: error ? log : '' });
  }
}

const workers = values.serial ? 1 : Math.min(4, cpuCount, selected.length);
console.log('\nRunning ' + selected.length + ' suite(s) with ' + workers + ' worker(s)');
await Promise.all(Array.from({ length: workers }, worker));
results.sort((a, b) => b.elapsed - a.elapsed || a.name.localeCompare(b.name));
for (const item of results) {
  const seconds = (item.elapsed / 1000).toFixed(2);
  console.log((item.error ? '✗ ' : '✓ ') + item.name + ' · ' + seconds + 's' + item.summary);
  if (item.error) process.stderr.write(item.log + '\n' + item.error.message + '\n');
}
const total = ((performance.now() - wallStart) / 1000).toFixed(2);
const failed = results.filter(item => item.error).length;
console.log('\n' + (failed ? failed + ' workspace suite(s) failed.' : '✓ All selected workspace test suites passed!') + ' · ' + total + 's');
process.exitCode = failed ? 1 : 0;
