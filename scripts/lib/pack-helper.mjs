import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const distDir = path.join(repoRoot, 'dist');

export const SUBPACKAGE_DIRS = [
  'dsh-better-view',
  'dsh-better-latex',
  'dsh-better-plan',
  'dsh-better-ssh',
  'dsh-better-git',
  'dsh-better-notice',
  'dsh-better-presets',
  'dsh-better-toolkit',
  'dsh-better-tools-ctrl',
  'dsh-better-automation',
];

export const ALL_RELEASE_DIRS = [
  ...SUBPACKAGE_DIRS,
  'dsh-better-experience',
];

export async function readPackageMeta(dirName) {
  const pkgDir = path.join(repoRoot, 'packages', dirName);
  const pkgJson = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const unscoped = String(pkgJson.name).replace(/^@[^/]+\//, '');
  const outName = `${unscoped}-${pkgJson.version}.tgz`;
  return {
    dirName,
    pkgDir,
    pkgName: pkgJson.name,
    version: pkgJson.version,
    outName,
  };
}

export async function packWorkspacePackage(pkgDir, destDir) {
  const meta = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const unscoped = String(meta.name).replace(/^@[^/]+\//, '');
  const desiredName = `${unscoped}-${meta.version}.tgz`;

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
    await rm(finalPath, { force: true });
    await rename(rawPath, finalPath);
  }
  return {
    pkgName: meta.name,
    version: meta.version,
    outName: desiredName,
    tgzPath: finalPath,
  };
}

export async function sha256OfFile(filePath) {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}
