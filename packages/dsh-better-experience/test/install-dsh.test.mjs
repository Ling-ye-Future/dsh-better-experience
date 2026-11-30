import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { REQUIRED_SUITE_FILES, installSuiteInProfile } from '../../../scripts/install-dsh.mjs';

const execFileAsync = promisify(execFile);
const name = '@local/dsh-better-experience';
const oldVersion = '1.0.0';
const newVersion = '2.0.0';
const scopedMeta = { pkgName: name, version: newVersion };
const patch = '# old and active rows are user data\r\n- id: local-dsh-better-ssh\r\n  config: { roots: { lab: [/srv] } }\r\n- id: exp-better-ssh\r\n  config: {}\r\n';

async function writeSuitePayload(rootDir, pkgName, version, { omitFiles = [], marker = version } = {}) {
  const omit = new Set(omitFiles);
  for (const rel of REQUIRED_SUITE_FILES) {
    if (omit.has(rel)) continue;
    const full = path.join(rootDir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    if (rel === 'package.json') {
      await writeFile(full, JSON.stringify({ name: pkgName, version, dsh: { bundle: { patch: './cordis.patch.yml' } } }));
    } else if (rel === 'cordis.patch.yml') {
      await writeFile(full, `# patch ${marker}\n[]\n`);
    } else {
      await writeFile(full, `// ${rel} ${marker}\nexport {};\n`);
    }
  }
}

async function fixture(t, {
  fresh = false,
  previousSpec,
  targetName = name,
  targetVersion = newVersion,
  targetOmitFiles = [],
  corrupted = false,
} = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-suite-install-'));
  const profile = 'sandbox-profile';
  const dir = path.join(home, 'profiles', profile);
  const installDir = path.join(dir, 'node_modules', ...name.split('/'));
  const patchPath = path.join(dir, 'cordis.patch.yml');
  const lockPath = path.join(dir, 'pnpm-lock.yaml');
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    try { assert.equal(await readFile(patchPath, 'utf8'), patch); }
    finally { await rm(home, { recursive: true, force: true }); }
  });
  await writeFile(patchPath, patch);
  await writeFile(lockPath, 'lockfileVersion: 9.0\n');

  async function buildArchive(filename, pkgName, version, opts = {}) {
    const out = path.join(home, filename);
    const staging = await mkdtemp(path.join(home, 'staging-'));
    const pkgRoot = path.join(staging, 'package');
    await mkdir(pkgRoot, { recursive: true });
    await writeSuitePayload(pkgRoot, pkgName, version, opts);
    await execFileAsync('tar', ['-czf', out, '-C', staging, 'package']);
    return out;
  }

  const target = await buildArchive('target suite.tgz', targetName, targetVersion, { omitFiles: targetOmitFiles });
  const prev = await buildArchive('old suite.tgz', name, oldVersion);
  const spec = file => 'file:' + path.relative(dir, file).split(path.sep).join('/');
  const previousRef = previousSpec === 'same' ? spec(target) : previousSpec ?? spec(prev);
  const manifestFile = path.join(dir, 'package.json');
  const packageFile = path.join(installDir, 'package.json');

  async function state(ref, version, { installedName = name, omitFiles = [], marker = version } = {}) {
    await rm(installDir, { recursive: true, force: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(manifestFile, JSON.stringify({
      dsh: { profile: { bundles: [name] } },
      dependencies: { [name]: ref },
    }));
    await writeSuitePayload(installDir, installedName, version, { omitFiles, marker });
  }

  if (!fresh) {
    if (corrupted) {
      // Simulate the exact half-deleted Windows upgrade state: manifest points to target,
      // while installDir only has old package.json, README.md, and empty nested dsh-better-view dir (no cordis.patch.yml).
      await mkdir(path.join(installDir, 'node_modules', '@local', 'dsh-better-view'), { recursive: true });
      await writeFile(manifestFile, JSON.stringify({
        dsh: { profile: { bundles: [name] } },
        dependencies: { [name]: spec(target) },
      }));
      await writeFile(packageFile, JSON.stringify({ name, version: oldVersion, dsh: { bundle: { patch: './cordis.patch.yml' } } }));
      await writeFile(path.join(installDir, 'README.md'), '# leftover\n');
    } else {
      await state(previousRef, oldVersion, { marker: 'old-marker' });
    }
  }

  const calls = [];
  const install = (run, { dshHome = home, probeUnlocked, checkDesktopRunning = async () => false } = {}) =>
    installSuiteInProfile({
      dshHome,
      profile,
      archivePath: target,
      suiteMeta: scopedMeta,
      ...(probeUnlocked ? { probeUnlocked } : {}),
      checkDesktopRunning,
      runCli: async (args, options) => {
        assert.equal(options.dshHome, home);
        assert.deepEqual(args.slice(0, 5), ['plugin', '--profile', profile, 'add', '--force']);
        calls.push(path.basename(args[5]));
        await run(args[5]);
        return {};
      },
    });

  const installedVersion = async () => JSON.parse(await readFile(packageFile, 'utf8')).version;
  const dependency = async () => JSON.parse(await readFile(manifestFile, 'utf8')).dependencies[name];
  return { home, dir, installDir, prev, target, spec, previousRef, state, install, calls, installedVersion, dependency };
}

for (const fresh of [true, false]) {
  test(fresh ? 'fresh suite install verifies all required files' : 'suite upgrade adds in place and preserves cordis.patch.yml', async t => {
    const f = await fixture(t, { fresh });
    const result = await f.install(file => f.state(f.spec(file), newVersion), {
      checkDesktopRunning: async () => true,
    });
    assert.equal(result.name, name);
    assert.equal(result.version, newVersion);
    assert.equal(result.repaired, false);
    assert.equal(result.desktopRunning, true);
    assert.deepEqual(f.calls, ['target suite.tgz']);
    assert.equal(await f.dependency(), f.spec(f.target));
    await access(path.join(f.installDir, 'cordis.patch.yml'));
  });
}

test('upgrades cleanly even after npm run build deleted the previous dist tarball', async t => {
  const f = await fixture(t);
  await rm(f.prev, { force: true });
  const result = await f.install(file => f.state(f.spec(file), newVersion));
  assert.equal(result.version, newVersion);
  assert.deepEqual(f.calls, ['target suite.tgz']);
  assert.equal(await f.dependency(), f.spec(f.target));
});

test('reinstalls same-version rebuild at the same archive path and rolls back to snapshot if CLI fails', async t => {
  const f = await fixture(t);
  await f.state(f.spec(f.target), newVersion, { marker: 'build-1' });

  // First simulate a failed same-version reinstall that partially deletes cordis.patch.yml
  await assert.rejects(
    f.install(async () => {
      await rm(path.join(f.installDir, 'cordis.patch.yml'), { force: true });
      throw new Error('pnpm interrupted mid-extract');
    }),
    /Previous suite \(2\.0\.0\) and dependency reference restored from snapshot/,
  );
  assert.match(await readFile(path.join(f.installDir, 'cordis.patch.yml'), 'utf8'), /# patch build-1/);

  // Now succeed and replace with build-2
  const result = await f.install(file => f.state(f.spec(file), newVersion, { marker: 'build-2' }));
  assert.equal(result.version, newVersion);
  assert.match(await readFile(path.join(f.installDir, 'cordis.patch.yml'), 'utf8'), /# patch build-2/);
});

test('self-heals a half-deleted installation missing cordis.patch.yml', async t => {
  const f = await fixture(t, { corrupted: true });
  let sawCleanSlateBeforeCli = false;
  const result = await f.install(async (file) => {
    await assert.rejects(access(f.installDir));
    sawCleanSlateBeforeCli = true;
    await f.state(f.spec(file), newVersion);
  });
  assert.equal(sawCleanSlateBeforeCli, true);
  assert.equal(result.repaired, true);
  assert.equal(result.version, newVersion);
  await access(path.join(f.installDir, 'cordis.patch.yml'));
});

test('aborts with zero changes when plugin directory is locked by a running process (EPERM)', async t => {
  const f = await fixture(t);
  await assert.rejects(
    f.install(
      () => assert.fail('CLI must not run when directory is locked'),
      {
        probeUnlocked: async (dir) => {
          const err = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          throw new Error(`Plugin directory is locked by a running process (${dir}): ${err.code}. Close DSH Desktop or any process using this profile and retry; no changes made.`);
        },
      },
    ),
    /Plugin directory is locked by a running process.*no changes made/,
  );
  assert.deepEqual(f.calls, []);
  assert.equal(await f.installedVersion(), oldVersion);
  await access(path.join(f.installDir, 'cordis.patch.yml'));
});

test('preflight and the CLI use the same expanded DSH home', async t => {
  const f = await fixture(t);
  const relative = path.relative(os.homedir(), f.home);
  const configured = path.isAbsolute(relative) ? relative : '~/' + relative.split(path.sep).join('/');
  await f.install(file => f.state(f.spec(file), newVersion), { dshHome: configured });
  assert.deepEqual(f.calls, ['target suite.tgz']);
});

for (const [label, options, expected] of [
  ['wrong target version', { targetVersion: '0.0.0' }, /Target archive could not be verified/],
  ['wrong target name', { targetName: '@local/other' }, /Target archive could not be verified/],
  ['target archive missing cordis.patch.yml', { targetOmitFiles: ['cordis.patch.yml'] }, /Missing required file in archive: package\/cordis\.patch\.yml/],
]) {
  test('refuses ' + label + ' before mutating', async t => {
    const f = await fixture(t, options);
    await assert.rejects(f.install(() => assert.fail('unexpected mutation')), expected);
    assert.deepEqual(f.calls, []);
    assert.equal(await f.installedVersion(), oldVersion);
  });
}

test('refuses an unreadable target archive before mutating', async t => {
  const f = await fixture(t);
  await writeFile(f.target, 'not a tarball');
  await assert.rejects(f.install(() => assert.fail('unexpected mutation')), /Target archive could not be verified/);
  assert.deepEqual(f.calls, []);
});

test('fresh CLI failure cleans up partial directory and leaves no broken overlay entry', async t => {
  const f = await fixture(t, { fresh: true });
  await assert.rejects(
    f.install(async (file) => {
      await f.state(f.spec(file), newVersion, { omitFiles: ['cordis.patch.yml'] });
      throw new Error('fixture install failed');
    }),
    /No previous suite was installed; cleaned up partial files/,
  );
  assert.deepEqual(f.calls, ['target suite.tgz']);
  await assert.rejects(access(f.installDir));
  await assert.rejects(access(path.join(f.dir, 'package.json')));
});

for (const mode of ['throw after partial delete', 'missing cordis.patch.yml after exit 0', 'unexpected installed package', 'unexpected dependency reference']) {
  test('restores offline snapshot when upgrade fails: ' + mode, async t => {
    const f = await fixture(t);
    await rm(f.prev, { force: true }); // Even without old .tgz on disk!
    await assert.rejects(
      f.install(async (file) => {
        if (mode === 'unexpected dependency reference') {
          await f.state('file:../../other.tgz', newVersion);
        } else if (mode === 'unexpected installed package') {
          await f.state(f.spec(file), newVersion, { installedName: '@local/other' });
        } else if (mode === 'missing cordis.patch.yml after exit 0') {
          await f.state(f.spec(file), newVersion, { omitFiles: ['cordis.patch.yml'] });
        } else {
          await rm(path.join(f.installDir, 'cordis.patch.yml'), { force: true });
          throw new Error('failed mid-delete');
        }
      }),
      /Previous suite \(1\.0\.0\) and dependency reference restored from snapshot/,
    );
    assert.deepEqual(f.calls, ['target suite.tgz']);
    assert.equal(await f.installedVersion(), oldVersion);
    assert.equal(await f.dependency(), f.previousRef);
    await access(path.join(f.installDir, 'cordis.patch.yml'));
  });
}
