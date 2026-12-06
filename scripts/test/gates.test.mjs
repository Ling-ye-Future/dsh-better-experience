import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareLocales, measureBudget, privacyFindings } from '../check-gates.mjs';

const exec = promisify(execFile);
const runner = fileURLToPath(new URL('../run-tests.mjs', import.meta.url));

test('compares locale keys and named placeholders without depending on translation order', () => {
  const en = { ui: { name: '{min} of {max}', onlyEn: 'Only EN', same: '{name}' } };
  const zh = { ui: { name: '共 {max} 项，当前 {min}', onlyZh: '仅中文', same: '{title}' } };
  assert.deepEqual(compareLocales(en, zh), ['zh missing /ui/onlyEn', 'en missing /ui/onlyZh', 'placeholder mismatch at /ui/same']);
  assert.throws(() => compareLocales({ bad: ['text'] }, {}), /Expected a locale object or string/);
});

test('privacy reports only locations and categories and does not exempt credentials in tests', () => {
  const winPath = ['Q:', 'company-data', 'reports', 'today.txt'].join('\\');
  const key = '-----BEGIN ' + 'PRIVATE KEY-----';
  const token = 'ghp_' + 'x'.repeat(36);
  const fixture = 'packages/demo/test/path.test.mjs';
  assert.deepEqual(privacyFindings(fixture, [winPath, key, token].join('\n')), [
    fixture + ':1: possible machine-specific absolute path',
    fixture + ':2: possible embedded credential',
    fixture + ':3: possible embedded credential',
  ]);
  const fake = ['C:', 'project', 'fixture.txt'].join('/');
  assert.deepEqual(privacyFindings(fixture, fake), []);
  assert.equal(privacyFindings('packages/demo/src/runtime.js', fake).length, 1);
  const example = ['', 'home', 'user', 'project'].join('/');
  assert.deepEqual(privacyFindings('packages/dsh-better-ssh/locale/en.json', example + '. Use this example.'), []);
  assert.equal(privacyFindings('packages/dsh-better-ssh/locale/en.json', example + '/machine').length, 1);
});

test('size gates reject missing artifacts and enforce the inclusive byte limit', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-gates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'plugin.tgz');
  assert.match((await measureBudget(archive, 5)).error, /missing/);
  await writeFile(archive, '12345');
  assert.deepEqual(await measureBudget(archive, 5), { size: 5 });
  assert.deepEqual(await measureBudget(archive, 4), { size: 5, error: 'exceeds limit by 1 bytes' });
});

test('workspace test runner supports independent package workers and rejects unknown filters', async () => {
  const { stdout } = await exec(process.execPath, [runner, '--filter', 'shared', '--filter', '@local/dsh-better-presets']);
  assert.match(stdout, /2 suite\(s\) with [12] worker\(s\)/);
  for (const name of ['shared', 'presets']) assert.match(stdout, new RegExp('dsh-better-' + name + ' · .* passed'));
  assert.doesNotMatch(stdout, /dsh-better-git/);
  const serial = await exec(process.execPath, [runner, '--serial', '--filter', 'shared']);
  assert.match(serial.stdout, /1 suite\(s\) with 1 worker\(s\)/);
  await assert.rejects(exec(process.execPath, [runner, '--filter', 'not-a-package']), error => {
    assert.equal(error.code, 1);
    return /Unknown test suite: dsh-better-not-a-package/.test(error.stderr);
  });
});
