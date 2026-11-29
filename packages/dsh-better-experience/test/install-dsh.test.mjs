import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { installSuiteInProfile } from '../../../scripts/install-dsh.mjs';

const execFileAsync = promisify(execFile);
const name = '@local/dsh-better-experience';
const oldVersion = '1.0.0';
const newVersion = '2.0.0';
const scopedMeta = { pkgName: name, version: newVersion };
const patch = '# old and active rows are user data\r\n- id: local-dsh-better-ssh\r\n  config: { roots: { lab: [/srv] } }\r\n- id: exp-better-ssh\r\n  config: {}\r\n';

async function fixture(t, { fresh = false, previousSpec, oldArchiveVersion = oldVersion, targetName = name, targetVersion = newVersion } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-suite-install-'));
  const profile = 'sandbox-profile';
  const dir = path.join(home, 'profiles', profile);
  const installDir = path.join(dir, 'node_modules', name);
  const patchPath = path.join(dir, 'cordis.patch.yml');
  await mkdir(dir, { recursive: true });
  t.after(async () => {
    try { assert.equal(await readFile(patchPath, 'utf8'), patch); }
    finally { await rm(home, { recursive: true, force: true }); }
  });
  await writeFile(patchPath, patch);

  async function archive(filename, name, version) {
    const archive = path.join(home, filename);
    const staging = await mkdtemp(path.join(home, 'staging-'));
    await mkdir(path.join(staging, 'package'));
    await writeFile(path.join(staging, 'package', 'package.json'), JSON.stringify({ name, version }));
    await execFileAsync('tar', ['-czf', archive, '-C', staging, 'package']);
    return archive;
  }
  const target = await archive('target suite.tgz', targetName, targetVersion);
  const prev = await archive('old suite.tgz', name, oldArchiveVersion);
  const spec = file => 'file:' + path.relative(dir, file).split(path.sep).join('/');
  const previousRef = previousSpec === 'same' ? spec(target) : previousSpec ?? spec(prev);
  const manifestFile = path.join(dir, 'package.json');
  const packageFile = path.join(installDir, 'package.json');
  async function state(ref, version, installedName = name) {
    await mkdir(installDir, { recursive: true });
    await writeFile(manifestFile, JSON.stringify({ dependencies: { [name]: ref } }));
    await writeFile(packageFile, JSON.stringify({ name: installedName, version }));
  }
  if (!fresh) await state(previousRef, oldVersion);
  const calls = [];
  const install = (run, dshHome = home) => installSuiteInProfile({ dshHome, profile, archivePath: target, suiteMeta: scopedMeta, runCli: async (args, options) => {
    assert.equal(options.dshHome, home);
    assert.deepEqual(args.slice(0, 5), ['plugin', '--profile', profile, 'add', '--force']);
    calls.push(path.basename(args[5]));
    await run(args[5]);
    return {};
  } });
  const installedVersion = async () => JSON.parse(await readFile(packageFile, 'utf8')).version;
  const dependency = async () => JSON.parse(await readFile(manifestFile, 'utf8')).dependencies[name];
  return { home, install, calls, target, spec, previousRef, state, installedVersion, dependency };
}

for (const fresh of [true, false]) {
  test(fresh ? 'fresh suite install is verified' : 'suite upgrade adds in place without remove', async t => {
    const f = await fixture(t, { fresh });
    const result = await f.install(file => f.state(f.spec(file), newVersion));
    assert.equal(result.name, name);
    assert.equal(result.version, newVersion);
    assert.deepEqual(f.calls, ['target suite.tgz']);
    assert.equal(await f.dependency(), f.spec(f.target));
  });
}

test('preflight and the CLI use the same expanded DSH home', async t => {
  const f = await fixture(t);
  const relative = path.relative(os.homedir(), f.home);
  const configured = path.isAbsolute(relative) ? relative : '~/' + relative.split(path.sep).join('/');
  await f.install(file => f.state(f.spec(file), newVersion), configured);
  assert.deepEqual(f.calls, ['target suite.tgz']);
});

for (const [label, options, expected] of [
  ['wrong target version', { targetVersion: '0.0.0' }, /Target archive could not be verified/],
  ['wrong target name', { targetName: '@local/other' }, /Target archive could not be verified/],
  ['missing prior archive', { previousSpec: 'file:../../missing.tgz' }, /Previous archive could not be verified/],
  ['nonlocal prior spec', { previousSpec: 'https://example.invalid/suite.tgz' }, /no verifiable local archive reference/],
  ['wrong prior archive', { oldArchiveVersion: '9.9.9' }, /Previous archive could not be verified/],
  ['prior path overwritten with the new archive', { previousSpec: 'same' }, /Previous archive could not be verified/],
]) {
  test('refuses ' + label + ' before mutating', async t => {
    const f = await fixture(t, options);
    await assert.rejects(f.install(() => assert.fail('unexpected mutation')), expected);
    assert.deepEqual(f.calls, []);
    assert.equal(await f.installedVersion(), oldVersion);
  });
}

test('refuses same-file upgrade at the same version with no independent rollback archive', async t => {
  const f = await fixture(t);
  await f.state(f.spec(f.target), newVersion);
  await assert.rejects(f.install(() => assert.fail('unexpected mutation')), /same file; no independent rollback archive/);
  assert.deepEqual(f.calls, []);
});

test('refuses an unreadable target archive before mutating', async t => {
  const f = await fixture(t);
  await writeFile(f.target, 'not a tarball');
  await assert.rejects(f.install(() => assert.fail('unexpected mutation')), /Target archive could not be verified/);
  assert.deepEqual(f.calls, []);
});

test('CLI failure leaves an intact previous install untouched and reports failure', async t => {
  const f = await fixture(t);
  await assert.rejects(f.install(() => { throw new Error('fixture install failed'); }), /fixture install failed\s+Previous suite and dependency reference are unchanged/);
  assert.deepEqual(f.calls, ['target suite.tgz']);
});

test('fresh CLI failure has no previous suite and never attempts to remove anything', async t => {
  const f = await fixture(t, { fresh: true });
  await assert.rejects(f.install(() => { throw new Error('fixture install failed'); }), /No previous suite to restore/);
  assert.deepEqual(f.calls, ['target suite.tgz']);
});

for (const mode of ['throw after write', 'unexpected installed package', 'unexpected dependency reference', 'rollback command fails', 'rollback leaves wrong dependency']) {
  test('handles suite installation failure: ' + mode, async t => {
    const f = await fixture(t);
    await assert.rejects(f.install(async file => {
      if (path.basename(file) === path.basename(f.target)) {
        if (mode === 'unexpected dependency reference') {
          await f.state(f.previousRef, newVersion);
        } else if (mode === 'unexpected installed package') {
          await f.state(f.spec(file), newVersion, '@local/other');
        } else {
          await f.state(f.spec(file), newVersion);
          throw new Error('failed after mutation');
        }
      } else if (mode === 'rollback command fails') {
        throw new Error('rollback install failed');
      } else {
        await f.state(mode === 'rollback leaves wrong dependency' ? f.spec(f.target) : f.previousRef, oldVersion);
      }
    }), mode.startsWith('rollback') ? /Could not restore the previous suite/ : /Previous suite and dependency reference restored/);
    assert.deepEqual(f.calls, ['target suite.tgz', 'old suite.tgz']);
    if (!mode.startsWith('rollback')) {
      assert.equal(await f.installedVersion(), oldVersion);
      assert.equal(await f.dependency(), f.previousRef);
    }
  });
}
