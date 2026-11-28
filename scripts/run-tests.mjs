import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const SUITES = [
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
  { name: 'dsh-better-plan', dir: 'dsh-better-plan', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-ssh', dir: 'dsh-better-ssh', testSubdir: 'tests', suffix: '.test.mjs' },
  { name: 'dsh-better-toolkit', dir: 'dsh-better-toolkit', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-automation', dir: 'dsh-better-automation', testSubdir: 'test', suffix: '.test.mjs' },
  { name: 'dsh-better-experience', dir: 'dsh-better-experience', testSubdir: 'test', suffix: '.test.mjs' },
];

for (const suite of SUITES) {
  const pkgDir = path.join(repoRoot, 'packages', suite.dir);
  if (suite.preScript) {
    await runNode([suite.preScript], pkgDir, `${suite.name}:contract`);
  }
  const files = await collectTestFiles(path.join(pkgDir, suite.testSubdir), suite.suffix);
  await runNode(['--test', ...files], pkgDir, suite.name);
}

if (!fastMode) {
  const gitPkgDir = path.join(repoRoot, 'packages', 'dsh-better-git');
  const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  await runNode(['scripts/clean.mjs', 'test'], gitPkgDir, 'dsh-better-git:clean-test');
  await runNode([tscBin, '-p', 'tsconfig.test.json'], gitPkgDir, 'dsh-better-git:compile-test');
  const gitTestFiles = await collectTestFiles(path.join(gitPkgDir, '.test-build', 'test'), '.test.js');
  await runNode(['--test', ...gitTestFiles], gitPkgDir, 'dsh-better-git');
}

process.stdout.write('\n✓ All workspace test suites passed!\n');
