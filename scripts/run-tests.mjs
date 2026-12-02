import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fastMode = process.argv.includes('--fast');

function runNode(args, cwd, label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`\n=== [${label}] ===\n`);
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`[${label}] exited with code ${code}`));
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
  { name: 'dsh-better-grill', dir: 'dsh-better-grill', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-view', dir: 'dsh-better-view', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-latex', dir: 'dsh-better-latex', testSubdir: 'test', suffix: '.test.mjs', typecheck: true },
  { name: 'dsh-better-plan', dir: 'dsh-better-plan', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-ssh', dir: 'dsh-better-ssh', testSubdir: 'tests', suffix: '.test.mjs' },
  { name: 'dsh-better-toolkit', dir: 'dsh-better-toolkit', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-automation', dir: 'dsh-better-automation', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-experience', dir: 'dsh-better-experience', testSubdir: 'test', suffix: '.test.mjs' },
];

const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

await verifyPresetsSync();

for (const suite of SUITES) {
  const pkgDir = path.join(repoRoot, 'packages', suite.dir);
  if (suite.typecheck) {
    await runNode([tscBin, '-p', 'tsconfig.json', '--noEmit'], pkgDir, `${suite.name}:typecheck`);
  }
  if (suite.preScript) {
    await runNode([suite.preScript], pkgDir, `${suite.name}:contract`);
  }
  const files = await collectTestFiles(path.join(pkgDir, suite.testSubdir), suite.suffix);
  await runNode(['--test', ...files], pkgDir, suite.name);
}

const gitPkgDir = path.join(repoRoot, 'packages', 'dsh-better-git');
await runNode(['scripts/clean.mjs', 'test'], gitPkgDir, 'dsh-better-git:clean-test');
await runNode([tscBin, '-p', 'tsconfig.test.json'], gitPkgDir, 'dsh-better-git:compile-test');
const allGitTestFiles = await collectTestFiles(path.join(gitPkgDir, '.test-build', 'test'), '.test.js');
const gitTestFiles = fastMode
  ? allGitTestFiles.filter(f => !f.replaceAll('\\', '/').includes('/test/host/'))
  : allGitTestFiles;
await runNode(['--test', ...gitTestFiles], gitPkgDir, fastMode ? 'dsh-better-git (fast: client+shared)' : 'dsh-better-git');

process.stdout.write('\n✓ All workspace test suites passed!\n');
