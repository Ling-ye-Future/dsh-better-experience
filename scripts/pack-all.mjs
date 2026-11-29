import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'dist');

const TARGETS = [
  { dir: path.join(repoRoot, 'packages', 'dsh-better-grill'), outName: 'dsh-better-grill-0.2.0.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-view'), outName: 'dsh-better-view-0.1.2.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-plan'), outName: 'dsh-better-plan-0.1.14.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-ssh'), outName: 'dsh-better-ssh-0.6.3.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-git'), outName: 'dsh-better-git-0.4.6.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-notice'), outName: 'dsh-better-notice-0.1.0.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-presets'), outName: 'dsh-better-presets-1.0.0.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-toolkit'), outName: 'dsh-better-toolkit-0.2.0.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-automation'), outName: 'dsh-better-automation-0.2.10.tgz' },
  { dir: path.join(repoRoot, 'packages', 'dsh-better-experience'), outName: 'dsh-better-experience-0.2.10.tgz' },
];

async function packPackage(pkgDir, destDir, desiredName) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const packArgs = ['pack', '--json', '--ignore-scripts', '--pack-destination', path.resolve(destDir)];
  const { stdout } = existsSync(npmCli)
    ? await execFileAsync(process.execPath, [npmCli, ...packArgs], {
      cwd: path.resolve(pkgDir),
      maxBuffer: 10 * 1024 * 1024,
    })
    : await execFileAsync(
      'cmd.exe',
      ['/d', '/s', '/c', `npm pack --json --ignore-scripts --pack-destination "${path.resolve(destDir)}"`],
      { cwd: path.resolve(pkgDir), windowsVerbatimArguments: true, maxBuffer: 10 * 1024 * 1024 },
    );
  const parsed = JSON.parse(stdout.trim());
  const rawName = path.basename(parsed?.[0]?.filename ?? '');
  if (!rawName) throw new Error(`Failed to pack ${pkgDir}`);
  const rawPath = path.join(destDir, rawName);
  const finalPath = path.join(destDir, desiredName);
  if (rawPath !== finalPath) {
    await rename(rawPath, finalPath);
  }
  return finalPath;
}

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

const checksumLines = [];
for (const target of TARGETS) {
  const packedPath = await packPackage(target.dir, distDir, target.outName);
  const bytes = await readFile(packedPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  checksumLines.push(`${sha256}  ${target.outName}`);
}

await writeFile(path.join(distDir, 'SHA256SUMS.txt'), checksumLines.join('\n') + '\n');
console.log('Packed 10 release tarballs into dist/:\n' + checksumLines.map(l => '  ' + l).join('\n'));
