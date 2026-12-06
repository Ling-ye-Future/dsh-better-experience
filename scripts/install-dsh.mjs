import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { distDir, readPackageMeta } from './lib/pack-helper.mjs';

const execFileAsync = promisify(execFile);
const maxBuffer = 10 * 1024 * 1024;

export const REQUIRED_SUITE_FILES = [
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'lib/index.js',
  'lib/client.js',
];

const SNAPSHOT_PROFILE_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'cordis.patch.yml',
  path.join('node_modules', '.modules.yaml'),
];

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

async function defaultIsDshDesktopRunning() {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], { maxBuffer: 256 * 1024 });
      return /DeepSeek Harness\.exe/i.test(stdout);
    }
    await execFileAsync('pgrep', ['-f', 'DeepSeek Harness'], { maxBuffer: 64 * 1024 });
    return true;
  } catch {
    return false;
  }
}

export async function defaultProbeDirectoryUnlocked(installDir) {
  const probePath = path.join(
    path.dirname(installDir),
    `.${path.basename(installDir)}.lockcheck-${process.pid}-${Date.now()}`,
  );
  try {
    await rename(installDir, probePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES') {
      throw new Error(
        `Plugin directory is locked by a running process (${installDir}): ${error.code}. Close DSH Desktop or any process using this profile and retry; no changes made.`,
        { cause: error },
      );
    }
    throw error;
  }
  await rename(probePath, installDir);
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

async function readManifest(file, { lenient = false } = {}) {
  let raw;
  try { raw = await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      if (lenient) return undefined;
      throw new Error('Invalid package manifest: ' + file);
    }
    return manifest;
  } catch (error) {
    if (lenient) return undefined;
    throw error;
  }
}

async function hasAllSuiteFiles(installDir) {
  const checks = await Promise.all(REQUIRED_SUITE_FILES.map(async (rel) => {
    try { return (await stat(path.join(installDir, rel))).isFile(); }
    catch { return false; }
  }));
  return checks.every(Boolean);
}

async function readProfileState(profileDir, name) {
  const installDir = path.join(profileDir, 'node_modules', ...name.split('/'));
  let dirExists = false;
  try {
    dirExists = (await stat(installDir)).isDirectory();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const [manifest, installed] = await Promise.all([
    readManifest(path.join(profileDir, 'package.json')),
    dirExists ? readManifest(path.join(installDir, 'package.json'), { lenient: true }) : Promise.resolve(undefined),
  ]);
  const dependencies = manifest?.dependencies;
  if (dependencies !== undefined && (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies))) {
    throw new Error('Invalid direct dependencies in ' + path.join(profileDir, 'package.json'));
  }
  const spec = dependencies && Object.hasOwn(dependencies, name) ? dependencies[name] : undefined;
  let status = 'corrupted';
  if (!dirExists && spec === undefined) {
    status = 'absent';
  } else if (
    dirExists
    && installed?.name === name
    && typeof installed?.version === 'string'
    && installed.version.length > 0
    && await hasAllSuiteFiles(installDir)
  ) {
    status = 'intact';
  }
  return { status, spec, installed, dirExists, installDir };
}

const matchesPackage = (manifest, expected) => manifest?.name === expected.name && manifest?.version === expected.version;
const sameArchive = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

async function verifyArchive(archive, expected, label) {
  try {
    const resolved = await realpath(archive);
    const [{ stdout: listOut }, { stdout: pkgOut }] = await Promise.all([
      execFileAsync('tar', ['-tzf', resolved], { maxBuffer }),
      execFileAsync('tar', ['-xOzf', resolved, 'package/package.json'], { maxBuffer: 1024 * 1024 }),
    ]);
    const manifest = JSON.parse(pkgOut);
    if (!matchesPackage(manifest, expected)) {
      throw new Error('Expected ' + expected.name + '@' + expected.version + ', found ' + manifest?.name + '@' + manifest?.version);
    }
    const entries = new Set(
      listOut.split(/\r?\n/).map(line => line.trim().replace(/^\.\//, '')).filter(Boolean),
    );
    for (const rel of REQUIRED_SUITE_FILES) {
      if (!entries.has(`package/${rel}`)) {
        throw new Error(`Missing required file in archive: package/${rel}`);
      }
    }
    return resolved;
  } catch (error) {
    throw new Error(label + ' archive could not be verified (' + archive + '): ' + error.message, { cause: error });
  }
}

async function captureProfileMetadata(profileDir) {
  return Promise.all(SNAPSHOT_PROFILE_FILES.map(async (rel) => {
    const filePath = path.join(profileDir, rel);
    try {
      return { filePath, bytes: await readFile(filePath) };
    } catch (error) {
      if (error.code === 'ENOENT') return { filePath, bytes: undefined };
      throw error;
    }
  }));
}

async function restoreProfileMetadata(entries) {
  for (const { filePath, bytes } of entries) {
    if (bytes === undefined) {
      await rm(filePath, { force: true });
    } else {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, bytes);
    }
  }
}

export async function installSuiteInProfile({
  dshHome,
  profile,
  archivePath,
  suiteMeta,
  runCli = runDshCli,
  probeUnlocked = defaultProbeDirectoryUnlocked,
  checkDesktopRunning = defaultIsDshDesktopRunning,
}) {
  if (!validProfile(profile)) throw new Error('Invalid DSH profile: ' + profile);
  const profileName = profile.toLowerCase() === 'desktop' ? 'desktop' : profile;
  const home = resolveDshHome(dshHome);
  const profileDir = path.join(home, 'profiles', profileName);
  const expected = { name: suiteMeta.pkgName, version: suiteMeta.version };
  const archive = await verifyArchive(archivePath, expected, 'Target');
  const readState = () => readProfileState(profileDir, expected.name);
  const previous = await readState();

  if (previous.dirExists) {
    await probeUnlocked(previous.installDir);
  }

  const savedMetadata = await captureProfileMetadata(profileDir);
  const savedPatchEntry = savedMetadata.find(item => path.basename(item.filePath) === 'cordis.patch.yml');
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-be-snapshot-'));
  const backupSuiteDir = path.join(tempRoot, 'suite');

  try {
    if (previous.status === 'intact') {
      await cp(previous.installDir, backupSuiteDir, { recursive: true });
    } else if (previous.status === 'corrupted' && previous.dirExists) {
      await rm(previous.installDir, { recursive: true, force: true });
    }

    const { stdout, stderr } = await runCli(['plugin', '--profile', profileName, 'add', '--force', archive], { dshHome: home });
    if (stdout?.trim()) process.stdout.write(stdout);
    if (stderr?.trim()) process.stderr.write(stderr);

    // Guarantee user's cordis.patch.yml (e.g. SSH grants / custom overrides) was never altered
    if (savedPatchEntry) {
      await restoreProfileMetadata([savedPatchEntry]);
    }

    const current = await readState();
    const referenced = archiveFromSpec(profileDir, current.spec);
    if (
      current.status !== 'intact'
      || !matchesPackage(current.installed, expected)
      || !referenced
      || !sameArchive(await realpath(referenced), archive)
    ) {
      throw new Error('Installed suite, required overlay files, or direct dependency does not match the target archive');
    }

    return {
      profileDir,
      name: current.installed.name,
      version: current.installed.version,
      repaired: previous.status === 'corrupted',
      desktopRunning: await checkDesktopRunning(),
    };
  } catch (error) {
    const fail = message => new Error('Installation failed in profile "' + profile + '": ' + error.message + '\n' + message, { cause: error });
    if (previous.status === 'intact') {
      try {
        await restoreProfileMetadata(savedMetadata);
        await rm(previous.installDir, { recursive: true, force: true });
        await mkdir(path.dirname(previous.installDir), { recursive: true });
        await cp(backupSuiteDir, previous.installDir, { recursive: true });
        const restored = await readState();
        if (
          restored.status !== 'intact'
          || restored.spec !== previous.spec
          || !matchesPackage(restored.installed, previous.installed)
        ) {
          throw new Error('Restored suite or direct dependency does not match the previous snapshot');
        }
      } catch (restoreError) {
        throw fail('Could not restore the previous suite snapshot: ' + restoreError.message);
      }
      throw fail(`Previous suite (${previous.installed.version}) and dependency reference restored from snapshot.`);
    }

    try {
      await restoreProfileMetadata(savedMetadata);
      await rm(previous.installDir, { recursive: true, force: true });
    } catch (cleanupError) {
      throw fail('Could not clean up failed installation state: ' + cleanupError.message);
    }

    if (previous.status === 'corrupted') {
      throw fail('Previous installation was already incomplete; profile manifests were restored and partial files removed.');
    }
    throw fail('No previous suite was installed; cleaned up partial files.');
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup must not replace the install or rollback result.
    });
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
    if (installed.repaired) {
      console.log('• Repaired incomplete prior suite installation in profile "' + profile + '".');
    }
    console.log('✓ Successfully installed ' + installed.name + '@' + installed.version + ' into profile "' + profile + '" (' + installed.profileDir + ')');
    if (installed.desktopRunning) {
      console.log('! 提示：检测到 DSH 桌面端正在运行，请完全退出并重新打开 DSH 以加载最新插件产物。');
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
