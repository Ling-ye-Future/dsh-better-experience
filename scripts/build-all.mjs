import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { repoRoot } from './lib/pack-helper.mjs';

function runStep(args, cwd, label, capture = false) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
    });
    if (capture) {
      child.stdout.on('data', d => chunks.push(d));
      child.stderr.on('data', d => chunks.push(d));
    }
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        if (capture && chunks.length) {
          process.stdout.write(Buffer.concat(chunks));
        }
        resolve();
      } else {
        if (capture && chunks.length) {
          process.stderr.write(Buffer.concat(chunks));
        }
        reject(new Error(`[${label}] exited with code ${code}`));
      }
    });
  });
}

const PARALLEL_BUILD_TARGETS = [
  { name: 'dsh-better-view', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-latex', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-plan', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-ssh', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-git', script: null },
  { name: 'dsh-better-toolkit', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-tools-ctrl', script: ['scripts/build.mjs'] },
  { name: 'dsh-better-automation', script: ['scripts/build.mjs'] },
].filter(t => t.script);

async function buildGitPackage() {
  const gitRoot = path.join(repoRoot, 'packages', 'dsh-better-git');
  const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tscBin)) throw new Error(`TypeScript compiler not found at ${tscBin}`);
  await runStep(['scripts/clean.mjs', 'lib'], gitRoot, 'dsh-better-git:clean', true);
  await runStep([tscBin, '-p', 'tsconfig.build.json'], gitRoot, 'dsh-better-git:tsc', true);
  await runStep(['scripts/build-client.mjs'], gitRoot, 'dsh-better-git:client', true);
}

console.log('=== [1/4] Building 8 independent sub-packages in parallel ===');
await Promise.all([
  ...PARALLEL_BUILD_TARGETS.map(t =>
    runStep(t.script, path.join(repoRoot, 'packages', t.name), t.name, true),
  ),
  buildGitPackage(),
]);

console.log('=== [2/4] Packing 10 sub-packages & staging suite bundled modules ===');
await runStep(['scripts/stage-vendors.mjs'], repoRoot, 'stage:vendors');

console.log('=== [3/4] Building @local/dsh-better-experience suite ===');
await runStep(['scripts/build.mjs'], path.join(repoRoot, 'packages', 'dsh-better-experience'), 'build:suite');

console.log('=== [4/4] Finalizing release tarballs & SHA256SUMS ===');
await runStep(['scripts/pack-all.mjs', '--reuse-staged'], repoRoot, 'pack:all');
