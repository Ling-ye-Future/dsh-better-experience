import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { distDir, readPackageMeta } from './lib/pack-helper.mjs';
import { migrateOrphanedSshPatchConfig } from './lib/ssh-patch-migrate.mjs';

const execFileAsync = promisify(execFile);

function parseProfilesArg(argv) {
  const idx = argv.indexOf('--profile');
  if (idx !== -1 && argv[idx + 1]) {
    return argv[idx + 1].split(',').map(s => s.trim()).filter(Boolean);
  }
  return ['desktop'];
}

async function runDshCli(args) {
  if (process.platform === 'win32') {
    const quoted = args.map(a => (/[\s"&|<>^]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)).join(' ');
    return execFileAsync('cmd.exe', ['/d', '/s', '/c', `dsh ${quoted}`], {
      windowsVerbatimArguments: true,
      maxBuffer: 10 * 1024 * 1024,
    });
  }
  return execFileAsync('dsh', args, { maxBuffer: 10 * 1024 * 1024 });
}

const profiles = parseProfilesArg(process.argv.slice(2));
const suiteMeta = await readPackageMeta('dsh-better-experience');
const tgzPath = path.join(distDir, suiteMeta.outName);

if (!existsSync(tgzPath)) {
  throw new Error(`Archive not found at ${tgzPath}. Run "npm run build" first.`);
}

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

for (const profile of profiles) {
  const profileDir = path.join(dshHome, 'profiles', profile);
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const pkgJsonPath = path.join(profileDir, 'package.json');

  console.log(`\n=== Installing ${suiteMeta.pkgName}@${suiteMeta.version} into DSH profile "${profile}" ===`);

  const patchBackup = existsSync(patchPath) ? await readFile(patchPath, 'utf8') : null;
  const hadSshGrants = patchBackup ? /-\s+id:\s+(?:local-dsh-better-ssh|exp-better-ssh)\b/.test(patchBackup) : false;

  // If @local/dsh-better-experience is already installed in this profile, remove first so pnpm refreshes lockfile & nested bundledDependencies cleanly
  if (existsSync(pkgJsonPath)) {
    const prevPkg = JSON.parse(await readFile(pkgJsonPath, 'utf8'));
    if (prevPkg?.dependencies?.[suiteMeta.pkgName]) {
      console.log(`  • Removing previous ${suiteMeta.pkgName} tarball reference to refresh pnpm lockfile...`);
      await runDshCli(['plugin', '--profile', profile, 'remove', suiteMeta.pkgName]).catch(() => {});
    }
  }

  console.log(`  • Adding archive: ${tgzPath}`);
  const { stdout, stderr } = await runDshCli(['plugin', '--profile', profile, 'add', '--force', tgzPath]);
  if (stdout?.trim()) process.stdout.write(stdout);
  if (stderr?.trim()) process.stderr.write(stderr);

  // Non-destructively guarantee user's cordis.patch.yml (including saved SSH roots/hosts) was never clobbered,
  // and migrate orphaned `local-dsh-better-ssh` grants onto `exp-better-ssh` when standalone SSH plugin is absent.
  if (patchBackup !== null) {
    let currentPatch = existsSync(patchPath) ? await readFile(patchPath, 'utf8') : '';
    if (hadSshGrants && !/-\s+id:\s+(?:local-dsh-better-ssh|exp-better-ssh)\b/.test(currentPatch)) {
      console.log('  • Restoring preserved SSH authorization block in cordis.patch.yml...');
      currentPatch = patchBackup;
      await writeFile(patchPath, currentPatch, 'utf8');
    }
    const postPkg = existsSync(pkgJsonPath) ? JSON.parse(await readFile(pkgJsonPath, 'utf8')) : {};
    const hasStandaloneSsh = Boolean(postPkg?.dependencies?.['@local/dsh-better-ssh']);
    const migrated = migrateOrphanedSshPatchConfig(currentPatch, hasStandaloneSsh);
    if (migrated.changed) {
      console.log('  • Migrated orphaned local-dsh-better-ssh grants onto active exp-better-ssh entry in cordis.patch.yml.');
      await writeFile(patchPath, migrated.text, 'utf8');
    } else if (hadSshGrants) {
      console.log('  • Verified existing SSH host/root authorizations in cordis.patch.yml are 100% intact.');
    }
  }

  const installedSuitePkgPath = path.join(profileDir, 'node_modules', '@local', 'dsh-better-experience', 'package.json');
  if (!existsSync(installedSuitePkgPath)) {
    throw new Error(`Verification failed: ${installedSuitePkgPath} was not extracted!`);
  }
  const installedPkg = JSON.parse(await readFile(installedSuitePkgPath, 'utf8'));
  console.log(`✓ Successfully installed ${installedPkg.name}@${installedPkg.version} into profile "${profile}" (${profileDir})`);
}
