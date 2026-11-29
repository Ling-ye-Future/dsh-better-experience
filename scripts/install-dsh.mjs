import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { distDir, readPackageMeta } from './lib/pack-helper.mjs';

const execFileAsync = promisify(execFile);
const maxBuffer = 10 * 1024 * 1024;
const validProfile = name => typeof name === 'string' && name.length > 0 && name === name.trim()
  && name !== '.' && name !== '..' && !/[/\\:\x00-\x1f\x7f]/.test(name)
  && (process.platform !== 'win32' || !/[<>"|?*]|[. ]$/.test(name));

function resolveDshHome(value) {
  if (!value?.trim()) return path.join(os.homedir(), '.dsh');
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

function parseProfilesArg(argv) {
  const idx = argv.indexOf('--profile');
  if (idx === -1) return ['desktop'];
  const profiles = (argv[idx + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!profiles.length || !profiles.every(validProfile)) throw new Error('Expected profile names separated by commas');
  return profiles;
}

async function runDshCli(args, { dshHome }) {
  const env = { ...process.env, DSH_HOME: dshHome };
  if (process.platform === 'win32') {
    // dsh is distributed as a .cmd shim on Windows. Keep path data out of
    // the shell command itself; percent signs in the path are not expanded twice.
    return execFileAsync('cmd.exe', ['/d', '/v:off', '/s', '/c', '"dsh plugin --profile "%DSH_BE_INSTALL_PROFILE%" add --force "%DSH_BE_INSTALL_ARCHIVE%""'], {
      env: { ...env, DSH_BE_INSTALL_PROFILE: args[2], DSH_BE_INSTALL_ARCHIVE: args[5] },
      windowsVerbatimArguments: true,
      maxBuffer,
    });
  }
  return execFileAsync('dsh', args, { env, maxBuffer });
}

function archiveFromSpec(profileDir, spec) {
  if (typeof spec !== 'string') return undefined;
  try {
    let local = spec;
    if (spec.startsWith('file://')) {
      const url = new URL(spec);
      if (url.hostname || url.search || url.hash) return undefined;
      local = fileURLToPath(url);
    } else if (spec.startsWith('file:')) {
      local = spec.slice(5);
    }
    if (!/\.(tgz|tar\.gz)$/i.test(local) || /^[\\/]{2}/.test(local)) return undefined;
    const drivePath = process.platform === 'win32' && /^[a-z]:[\\/]/i.test(local);
    if (!drivePath && local.includes(':')) return undefined;
    return path.resolve(profileDir, local);
  } catch {
    return undefined;
  }
}

async function readManifest(file) {
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const manifest = JSON.parse(raw);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid package manifest: ' + file);
  return manifest;
}

async function readProfileState(profileDir, name) {
  const [manifest, installed] = await Promise.all([
    readManifest(path.join(profileDir, 'package.json')),
    readManifest(path.join(profileDir, 'node_modules', name, 'package.json')),
  ]);
  const dependencies = manifest?.dependencies;
  if (dependencies !== undefined && (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))) {
    throw new Error('Invalid direct dependencies in ' + path.join(profileDir, 'package.json'));
  }
  const spec = dependencies && Object.hasOwn(dependencies, name) ? dependencies[name] : undefined;
  return { spec, installed };
}

const matchesPackage = (manifest, expected) => manifest?.name === expected.name && manifest?.version === expected.version;
const sameArchive = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

async function verifyArchive(archive, expected, label) {
  try {
    const resolved = await realpath(archive);
    const { stdout } = await execFileAsync('tar', ['-xOzf', resolved, 'package/package.json'], { maxBuffer: 1024 * 1024 });
    const manifest = JSON.parse(stdout);
    if (!matchesPackage(manifest, expected)) {
      throw new Error('Expected ' + expected.name + '@' + expected.version + ', found ' + manifest?.name + '@' + manifest?.version);
    }
    return resolved;
  } catch (error) {
    throw new Error(label + ' archive could not be verified (' + archive + '): ' + error.message, { cause: error });
  }
}

export async function installSuiteInProfile({ dshHome, profile, archivePath, suiteMeta, runCli = runDshCli }) {
  if (!validProfile(profile)) throw new Error('Invalid DSH profile: ' + profile);
  const profileName = profile.toLowerCase() === 'desktop' ? 'desktop' : profile;
  const home = resolveDshHome(dshHome);
  const profileDir = path.join(home, 'profiles', profileName);
  const expected = { name: suiteMeta.pkgName, version: suiteMeta.version };
  const archive = await verifyArchive(archivePath, expected, 'Target');
  const readState = () => readProfileState(profileDir, expected.name);
  const previous = await readState();
  let previousArchive;
  if (previous.spec !== undefined || previous.installed !== undefined) {
    if (previous.installed?.name !== expected.name || typeof previous.installed?.version !== 'string' || !previous.installed.version) {
      throw new Error('Cannot verify the installed suite in profile "' + profile + '"; no changes made');
    }
    const source = archiveFromSpec(profileDir, previous.spec);
    if (!source) throw new Error('Installed suite has no verifiable local archive reference; no changes made');
    previousArchive = await verifyArchive(source, previous.installed, 'Previous');
    if (sameArchive(previousArchive, archive)) {
      throw new Error('Target and previous archive resolve to the same file; no independent rollback archive, no changes made');
    }
  }

  const add = async file => {
    const { stdout, stderr } = await runCli(['plugin', '--profile', profileName, 'add', '--force', file], { dshHome: home });
    if (stdout?.trim()) process.stdout.write(stdout);
    if (stderr?.trim()) process.stderr.write(stderr);
  };
  const isPrevious = state => state?.spec === previous.spec && matchesPackage(state?.installed, previous.installed);
  try {
    await add(archive);
    const current = await readState();
    const referenced = archiveFromSpec(profileDir, current.spec);
    if (!matchesPackage(current.installed, expected) || !referenced || !sameArchive(await realpath(referenced), archive)) {
      throw new Error('Installed suite or direct dependency does not match the target archive');
    }
    return { profileDir, name: current.installed.name, version: current.installed.version };
  } catch (error) {
    const fail = message => new Error('Installation failed in profile "' + profile + '": ' + error.message + '\n' + message, { cause: error });
    if (!previousArchive) throw fail('No previous suite to restore; inspect the profile before retrying.');
    if (isPrevious(await readState().catch(() => undefined))) {
      throw fail('Previous suite and dependency reference are unchanged.');
    }
    try {
      await add(await verifyArchive(previousArchive, previous.installed, 'Previous'));
      if (!isPrevious(await readState())) throw new Error('Restored suite or direct dependency does not match the previous installation');
    } catch (restoreError) {
      throw fail('Could not restore the previous suite: ' + restoreError.message);
    }
    throw fail('Previous suite and dependency reference restored.');
  }
}

async function main() {
  const profiles = parseProfilesArg(process.argv.slice(2));
  const suiteMeta = await readPackageMeta('dsh-better-experience');
  const archivePath = path.join(distDir, suiteMeta.outName);
  const dshHome = resolveDshHome(process.env.DSH_HOME);
  for (const profile of profiles) {
    console.log('\n=== Installing ' + suiteMeta.pkgName + '@' + suiteMeta.version + ' into DSH profile "' + profile + '" ===');
    const installed = await installSuiteInProfile({ dshHome, profile, archivePath, suiteMeta });
    console.log('✓ Successfully installed ' + installed.name + '@' + installed.version + ' into profile "' + profile + '" (' + installed.profileDir + ')');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
