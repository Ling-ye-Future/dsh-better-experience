import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCachedCommand, cachedBoot, helperCachePath, helperHash, helperSha256, runRemote } from '../remote/index.js';

const helperPath = fileURLToPath(new URL('../remote/helper.py', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const requested = { action: 'stat', root: '/tmp/root', path: "/tmp/root/' ; $:(a)\n文件" };
const success = result => ({ exitCode: 0, stdout: `DSH_REMOTE_1\n${JSON.stringify({ ok: true, result })}\n` });
const decode = command => {
  const match = command.match(/^python3 -I -B -c '([^']+)' ([A-Za-z0-9+/=]+) ([A-Za-z0-9+/=]+)$/);
  assert.ok(match, 'only the fixed bootstrap and two base64 arguments are permitted');
  return match.slice(1);
};
const expectedFailure = code => ({ code });

// The installed service crops stdout without reporting that fact. A response
// with a valid JSON prefix but missing the frame terminator must fail closed.
test('Node uses one fixed exec with opaque args and returns only the action result', async () => {
  const result = { kind: 'file', size: 0, version: 'v' };
  const signal = new AbortController().signal;
  let calls = 0;
  const ssh = { async exec(alias, command, options) {
    calls++;
    assert.equal(alias, 'fixture');
    assert.equal(options.signal, signal);
    assert.ok(options.timeoutMs > 0);
    const [, helper, encoded] = decode(command);
    assert.equal(Buffer.from(helper, 'base64').toString(), await readFile(helperPath, 'utf8'));
    assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64')), requested);
    assert.ok(!command.includes(requested.path));
    return success(result);
  } };
  assert.deepEqual(await runRemote(ssh, 'fixture', requested, signal), result);
  assert.equal(calls, 1);
  for (const input of [{ ...requested, action: 'constructor' }, { ...requested, command: 'not accepted' },
    { ...requested, root: {} }, { ...requested, path: '\uD800' }, { ...requested, path: 'a'.repeat(100_000) }]) {
    await assert.rejects(runRemote(ssh, 'fixture', input, signal), expectedFailure('invalid'));
  }
  assert.equal(calls, 1);
});

test('Node sanitizes denied, timeout, malformed, signal, dropped, and clipped exec results', async () => {
  const statResponse = success({ kind: 'file', size: 0, version: 'v' });
  const mutation = { ...requested, action: 'create', operationId: 'try', kind: 'file' };
  const check = async (response, code, request = requested) => {
    const ssh = { async exec() {
      if (response instanceof Error) throw response;
      return { ...response, stderr: 'PRIVATE-STDERR' };
    } };
    await assert.rejects(runRemote(ssh, 'fixture', request), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(String(error), /PRIVATE|python3/);
      assert.equal(error.cause, undefined);
      return true;
    });
  };
  await check({ exitCode: 0, stdout: 'DSH_REMOTE_1\n{"ok":false,"code":"denied","message":"PRIVATE"}\n' }, 'denied');
  await check({ timedOut: true, exitCode: null }, 'timeout');
  await check({ signal: 'KILL', exitCode: null, stdout: '' }, 'unknown_outcome', mutation);
  await check({ exitCode: 127, stdout: '' }, 'unavailable', mutation);
  await check(new Error('PRIVATE command'), 'unknown_outcome', mutation);
  await check(new Error('PRIVATE command'), 'unavailable');
  await check({ ...statResponse, truncated: true }, 'too_large');
  await check({ ...statResponse, stdout: 'x'.repeat(2 * 1024 * 1024) }, 'too_large');
  await check({ ...statResponse, stdout: statResponse.stdout.trimEnd() }, 'unavailable');
  await check({ ...statResponse, stdout: statResponse.stdout.trimEnd() }, 'unknown_outcome', mutation);
  await check({ ...statResponse, stdout: statResponse.stdout + 'PRIVATE' }, 'unavailable');
  await check({ exitCode: 0, stdout: 'DSH_REMOTE_1\n{"ok":false,"code":"constructor"}\n' }, 'unavailable');
  await check({ exitCode: 0, stdout: 'DSH_REMOTE_1\n{"ok":false,"code":{"toString":null}}\n' }, 'unavailable');
  await check({ exitCode: null, error: 'command cancelled by the caller' }, 'cancelled');
  const ctrl = new AbortController();
  ctrl.abort('PRIVATE cancellation');
  await assert.rejects(runRemote({ exec() { assert.fail('called exec after abort'); } }, 'fixture', requested, ctrl.signal),
    expectedFailure('cancelled'));
});

test('real SSH sessions use per-user verified helper cache after bootstrap and fall back cleanly when wiped or read-only', async () => {
  assert.ok(!helperCachePath.startsWith('/tmp/.dsh-better-ssh-helper-'), 'must never use shared UID-less /tmp path');
  assert.ok(helperCachePath.includes(`dsh-better-ssh/helper-${helperHash}.py`));
  assert.ok(!cachedBoot.includes('\n') && !cachedBoot.includes("'"), 'cachedBoot must be single-line and single-quote-free');

  const result = { kind: 'file', size: 12, version: 'v1' };
  const commands = [];
  let failCachedOnce = false;
  const cachedPrefix = `python3 -I -B -c '${cachedBoot}' ${helperSha256} `;
  const ssh = {
    apiVersion: 1,
    async exec(alias, command) {
      commands.push([alias, command]);
      if (command.startsWith(cachedPrefix)) {
        if (failCachedOnce) {
          failCachedOnce = false;
          return { exitCode: 2, stdout: '', stderr: '' };
        }
        const encoded = command.slice(cachedPrefix.length);
        assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64')), requested);
        return success(result);
      }
      const [, , encoded] = decode(command);
      assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64')), requested);
      return success(result);
    },
  };
  assert.deepEqual(await runRemote(ssh, 'gpu-1', requested), result);
  assert.equal(commands.length, 1);
  assert.ok(!commands[0][1].startsWith(cachedPrefix));
  assert.ok(commands[0][1].startsWith("python3 -I -B -c '"));

  assert.deepEqual(await runRemote(ssh, 'gpu-1', requested), result);
  assert.equal(commands.length, 2);
  assert.equal(commands[1][1], buildCachedCommand(Buffer.from(JSON.stringify(requested)).toString('base64')));

  // Simulated cache eviction or rejected ownership/mode mid-session transparently re-bootstraps in the same call.
  failCachedOnce = true;
  assert.deepEqual(await runRemote(ssh, 'gpu-1', requested), result);
  assert.equal(commands.length, 4);
  assert.ok(commands[2][1].startsWith(cachedPrefix));
  assert.ok(!commands[3][1].startsWith(cachedPrefix));
  assert.ok(commands[3][1].startsWith("python3 -I -B -c '"));

  // Read-only cache reporting cached:false disables cached path for that host immediately.
  const roCommands = [];
  const roSsh = {
    apiVersion: 1,
    async exec(_alias, command) {
      roCommands.push(command);
      return { exitCode: 0, stdout: `DSH_REMOTE_1\n${JSON.stringify({ ok: true, result, cached: false })}\n` };
    },
  };
  assert.deepEqual(await runRemote(roSsh, 'ro-host', requested), result);
  assert.deepEqual(await runRemote(roSsh, 'ro-host', requested), result);
  assert.equal(roCommands.length, 2);
  assert.ok(roCommands.every(cmd => !cmd.startsWith(cachedPrefix) && cmd.startsWith("python3 -I -B -c '")));
});

test('fixed helper parses with local Python 3', t => {
  const p = spawnSync(python, ['-I', '-B', '-c', 'import ast,pathlib,sys; ast.parse(pathlib.Path(sys.argv[1]).read_bytes())', helperPath], { encoding: 'utf8' });
  if (p.error?.code === 'ENOENT') return t.skip('Python 3 not installed');
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
});

test('helper request validation, UTF-8 paging, and text matching run with portable Python', t => {
  const script = String.raw`
import os, runpy, sys, tempfile
module = runpy.run_path(sys.argv[1])
validate, read = module['validate'], module['read_page']
Problem, page = module['Problem'], module['PAGE']
def error(code, func, *args):
    try:
        func(*args)
    except Problem as exc:
        assert exc.args == (code,), exc.args
    else:
        raise AssertionError('request did not fail: ' + code)
base = dict(action='stat', root='/root', path='/root/valid')
assert validate(base) == ['root']
error('invalid', validate, dict(base, command='bad'))
error('invalid', validate, dict(base, path='/root//broken'))
error('invalid', validate, dict(base, path='/root/../outside'))
error('denied', validate, dict(base, path='/root-suffix/file'))
error('denied', validate, dict(base, path='/root/.dsh-better-ssh/file'))
error('invalid', validate, dict(base, action='move', destination='/root/foo', operationId='one'))
error('too_large', validate, dict(base, action='prepareUpload', operationId='one', size=100 * 1024 * 1024 + 1))
if not hasattr(os, 'pread'):
    def pread(fd, count, offset):
        os.lseek(fd, offset, os.SEEK_SET)
        return os.read(fd, count)
    os.pread = pread
with tempfile.TemporaryFile() as f:
    f.write(b'x' * (page - 1) + bytes.fromhex('f09f9982') + b'end')
    f.flush()
    first = read(f.fileno(), {})
    assert first['nextOffset'] == page - 1 and not first['eof']
    second = read(f.fileno(), dict(offset=page - 1, expectedVersion=first['version']))
    assert second['text'] == '\U0001f642end' and second['eof']
    error('invalid', read, f.fileno(), dict(offset=page))
    error('conflict', read, f.fileno(), dict(expectedVersion='0' * 64))
    f.seek(0)
    f.write(b'\0')
    f.flush()
    error('binary', read, f.fileno(), {})
assert list(module['lines_matching'](b'a\nneedle test\nmore\nneedle', b'needle')) == [(2, 'needle test'), (4, 'needle')]
assert list(module['lines_matching'](b'needle\xff', b'needle')) == []
`;
  const p = spawnSync(python, ['-I', '-B', '-c', script, helperPath], { encoding: 'utf8' });
  if (p.error?.code === 'ENOENT') return t.skip('Python 3 not installed');
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
});

test('portable Python deletion never unlinks a directory, stale version or replaced inode', t => {
  const script = String.raw`
import contextlib, os, runpy, stat, sys
from types import SimpleNamespace as Object
from unittest.mock import Mock, patch
m = runpy.run_path(sys.argv[1])
engine_type, version, problem = m['Engine'], m['version'], m['Problem']
def file(inode, mode=stat.S_IFREG | 0o600):
    return Object(st_ino=inode, st_dev=1, st_size=12, st_mtime_ns=12, st_ctime_ns=13, st_mode=mode)
original = file(4)
path = '/root/report'
req = dict(path=path, root='/root', expectedVersion=version(original))
engine = engine_type(req, 1, ['root'])
engine.parent = lambda p: contextlib.nullcontext((1, 'report'))
engine.relocate = Mock()
tx = Object(key='receipt')
def check(before, after, error=None):
    with patch.dict(engine_type.change.__globals__, {'lstat': lambda fd, name: before if fd == 1 else after}), patch.object(os, 'unlink') as unlink, patch.object(os, 'fsync'):
        try:
            result = engine.change(tx, 2, 'deletePermanent')
        except problem as exc:
            assert exc.args == (error,), exc.args
            unlink.assert_not_called()
        else:
            assert error is None and result == {'path': path}
            unlink.assert_called_once_with('delete-receipt', dir_fd=2)
check(file(5), original, 'conflict')
check(original, file(5), 'unknown_outcome')
dir_info = file(4, stat.S_IFDIR | 0o700)
req['expectedVersion'] = version(dir_info)
check(dir_info, original, 'invalid')
req['expectedVersion'] = version(original)
check(original, original)
`;
  const p = spawnSync(python, ['-I', '-B', '-c', script, helperPath], { encoding: 'utf8' });
  if (p.error?.code === 'ENOENT') return t.skip('Python 3 not installed');
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
});

test('portable Python verifies cached helper ownership/mode/hash and prunes .dsh-better-ssh records & trash', t => {
  const script = String.raw`
import contextlib, hashlib, io, os, runpy, stat, sys
from types import SimpleNamespace as Obj
from unittest.mock import patch

helper_path, cached_boot_code = sys.argv[1], sys.argv[2]
m = runpy.run_path(helper_path)

# 1. Verify cachedBoot rejects wrong UID, group/world-writable modes, hardlinks, and hash mismatches,
#    and accepts only owner-only 0700 dir + 0600 regular file with matching SHA-256.
payload_src = b'import sys; print("EXECUTED:" + sys.argv[1])'
good_hash = hashlib.sha256(payload_src).hexdigest()
good_fname = 'helper-' + good_hash[:16] + '.py'

def run_cached_boot(dir_st, file_st, file_bytes, expect_code):
    opened_fds = {10: dir_st, 11: file_st}
    def fake_open(path, flags, *args, **kwargs):
        if kwargs.get('dir_fd') == 10 and path == good_fname:
            return 11
        if path == '/run/user/1000/dsh-better-ssh':
            return 10
        raise FileNotFoundError(path)
    def fake_fstat(fd):
        return opened_fds[fd]
    class FakeFile(io.BytesIO):
        def fileno(self): return 11
    def fake_fdopen(fd, mode):
        assert fd == 11
        return FakeFile(file_bytes)
    buf = io.StringIO()
    with patch.dict(os.environ, {'XDG_RUNTIME_DIR': '/run/user/1000', 'HOME': '/home/user'}, clear=True), \
         patch.object(os, 'geteuid', create=True, return_value=1000), \
         patch.object(os, 'O_DIRECTORY', create=True, new=0), \
         patch.object(os, 'O_NOFOLLOW', create=True, new=0), \
         patch.object(os, 'open', side_effect=fake_open), \
         patch.object(os, 'fstat', side_effect=fake_fstat), \
         patch.object(os, 'fdopen', side_effect=fake_fdopen), \
         patch.object(os, 'close'), \
         patch.object(sys, 'argv', ['-c', good_hash, 'ARG_PAYLOAD']), \
         contextlib.redirect_stdout(buf):
        try:
            exec(compile(cached_boot_code, '<cached-boot>', 'exec'), {})
        except SystemExit as exc:
            assert exc.code == expect_code, (exc.code, expect_code, buf.getvalue())
        else:
            raise AssertionError('cachedBoot must exit explicitly')
    return buf.getvalue()

good_dir = Obj(st_uid=1000, st_mode=stat.S_IFDIR | 0o700)
good_file = Obj(st_uid=1000, st_mode=stat.S_IFREG | 0o600, st_nlink=1)
assert run_cached_boot(good_dir, good_file, payload_src, 0).strip() == 'EXECUTED:ARG_PAYLOAD'
# Wrong owner on dir or file
assert run_cached_boot(Obj(st_uid=0, st_mode=stat.S_IFDIR | 0o700), good_file, payload_src, 2) == ''
assert run_cached_boot(good_dir, Obj(st_uid=999, st_mode=stat.S_IFREG | 0o600, st_nlink=1), payload_src, 2) == ''
# Group/world readable or writable dir/file rejected
assert run_cached_boot(Obj(st_uid=1000, st_mode=stat.S_IFDIR | 0o755), good_file, payload_src, 2) == ''
assert run_cached_boot(good_dir, Obj(st_uid=1000, st_mode=stat.S_IFREG | 0o644, st_nlink=1), payload_src, 2) == ''
assert run_cached_boot(good_dir, Obj(st_uid=1000, st_mode=stat.S_IFREG | 0o666, st_nlink=1), payload_src, 2) == ''
# Hardlink (st_nlink > 1) rejected
assert run_cached_boot(good_dir, Obj(st_uid=1000, st_mode=stat.S_IFREG | 0o600, st_nlink=2), payload_src, 2) == ''
# Tampered bytes (SHA-256 mismatch) rejected
assert run_cached_boot(good_dir, good_file, b'print("PWNED")', 2) == ''

# 2. Verify prune_private_dir enforces record/trash caps, TTL expiry, and preserves active/pending/pinned entries.
prune = m['prune_private_dir']
NOW = 1_000_000 * 1_000_000_000
DAY = 86_400 * 1_000_000_000
entries = {
    'record-old1': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 10 * DAY),
    'record-old2': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 9 * DAY),
    'record-pend': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 8 * DAY),
    'record-stage1': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 7 * DAY),
    'record-tr_keep': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 6 * DAY),
    'record-tr_drop': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 5 * DAY),
    'record-new1': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 2 * DAY),
    'record-active': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 1 * DAY),
    'trash-tr_drop': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 5 * DAY),
    'trash-tr_keep': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 1 * DAY),
    'upload-stage1': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 7 * DAY),
    'journal-stale': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 7200 * 1_000_000_000),
    'journal-fresh': Obj(st_mode=stat.S_IFREG | 0o600, st_mtime_ns=NOW - 60 * 1_000_000_000),
}
rec_states = {'pend': {'status': 'pending'}}

@contextlib.contextmanager
def fake_scandir(fd):
    yield [Obj(name=n) for n in list(entries.keys())]

def fake_lstat(fd, name):
    return entries.get(name)

def fake_unlink(name, dir_fd=None):
    del entries[name]

def fake_read_record(fd, key):
    return rec_states.get(key, {'status': 'done'})

with patch.object(os, 'scandir', side_effect=fake_scandir), \
     patch.object(os, 'unlink', side_effect=fake_unlink), \
     patch.object(os, 'fsync') as fsync_mock, \
     patch.dict(prune.__globals__, {'lstat': fake_lstat, 'read_record': fake_read_record}):
    removed = prune(99, active_key='active', max_records=5, max_trash=1, now_ns=NOW)

assert removed == 5, removed
assert 'journal-stale' not in entries and 'journal-fresh' in entries
assert 'trash-tr_drop' not in entries and 'trash-tr_keep' in entries
assert 'record-old1' not in entries and 'record-old2' not in entries and 'record-tr_drop' not in entries
assert 'record-pend' in entries, 'pending record must never be pruned'
assert 'record-stage1' in entries, 'active upload stage record must never be pruned'
assert 'record-tr_keep' in entries, 'surviving trash receipt must never be pruned'
assert 'record-active' in entries and 'record-new1' in entries
fsync_mock.assert_called_once_with(99)
`;
  const p = spawnSync(python, ['-I', '-B', '-c', script, helperPath, cachedBoot], { encoding: 'utf8' });
  if (p.error?.code === 'ENOENT') return t.skip('Python 3 not installed');
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
});

const canRunLinux = process.platform === 'linux' && spawnSync(python, ['-V']).status === 0;
const linux = options => ({ skip: !canRunLinux && 'requires local Linux and Python 3', ...options });
const versionPattern = /^[a-f0-9]{64}$/;

async function fixture(t) {
  // Use a trusted sticky parent when exercising absolute SFTP stage paths.
  const parent = await mkdtemp(join('/tmp', 'dsh-better-ssh-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  await mkdir(root);
  const item = leaf => join(root, leaf);
  const ssh = { exec(alias, command) {
    assert.equal(alias, 'fixture');
    const process = spawnSync(python, ['-I', '-B', '-c', ...decode(command)], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
    assert.ifError(process.error);
    assert.equal(process.stderr, '');
    return { exitCode: process.status, stdout: process.stdout, signal: process.signal };
  } };
  const call = (action, path = root, fields) => runRemote(ssh, 'fixture', { action, root, path, ...fields });
  return { call, parent, root, item };
}

test('Linux paths stay beneath root, hide private names, reject symlinks/special files, and page UTF-8', linux(), async t => {
  const { call, parent, root, item } = await fixture(t);
  const external = join(parent, 'external');
  const text = item("q' # $; 文件.txt");
  const prefix = 'a'.repeat(256 * 1024 - 1);
  await writeFile(text, prefix + '好🙂end');
  await mkdir(external);
  await writeFile(join(external, 'target'), 'outside');
  await symlink(external, item('dirlink'));
  await symlink(text, item('filelink'));
  await mkdir(item('.dsh-better-ssh'), { mode: 0o700 });
  const mkfifo = spawnSync('mkfifo', [item('fifo')]);
  assert.equal(mkfifo.status, 0);
  const listing = await call('list');
  assert.deepEqual(listing.entries.map(e => [e.name, e.kind]), [
    ['dirlink', 'other'], ['fifo', 'other'], ['filelink', 'other'], ["q' # $; 文件.txt", 'file'],
  ]);
  assert.equal(listing.truncated, false);
  assert.equal((await call('stat')).kind, 'dir');
  await assert.rejects(call('read', item('filelink')), expectedFailure('denied'));
  await assert.rejects(call('read', item('fifo')), expectedFailure('invalid'));
  await assert.rejects(call('stat', item('dirlink/target')), expectedFailure('denied'));
  await assert.rejects(call('stat', item('dirlink'), { root: item('dirlink') }), expectedFailure('denied'));
  await assert.rejects(call('stat', external), expectedFailure('denied'));
  await assert.rejects(call('stat', `${root}/../external`), expectedFailure('invalid'));
  await assert.rejects(call('stat', `${root}//file`), expectedFailure('invalid'));
  await assert.rejects(call('stat', item('.dsh-better-ssh')), expectedFailure('denied'));
  const page = await call('read', text, { offset: 0 });
  assert.equal(page.text, prefix);
  assert.equal(page.nextOffset, 256 * 1024 - 1);
  assert.match(page.version, versionPattern);
  assert.equal(page.eof, false);
  const next = await call('read', text, { offset: page.nextOffset, expectedVersion: page.version });
  assert.equal(next.text, '好🙂end');
  assert.equal(next.eof, true);
  await assert.rejects(call('read', text, { offset: page.nextOffset + 1 }), expectedFailure('invalid'));
  await writeFile(text, 'changed');
  await assert.rejects(call('read', text, { offset: 0, expectedVersion: page.version }), expectedFailure('conflict'));
  await writeFile(text, Buffer.from([0xff]));
  await assert.rejects(call('read', text), expectedFailure('binary'));
  await writeFile(text, Buffer.from([0]));
  await assert.rejects(call('read', text), expectedFailure('binary'));
});

test('Linux mutation receipts survive retry and interrupted operations are not executed again', linux(), async t => {
  const { call, item } = await fixture(t);
  const a = item('a'), b = item('b'), c = item('c');
  const create = { kind: 'file', operationId: 'new-file' };
  const created = await call('create', a, create);
  assert.deepEqual(await call('create', a, create), created);
  await assert.rejects(call('create', b, create), expectedFailure('conflict'));
  await assert.rejects(call('create', a, { ...create, operationId: 'not-overwrite' }), expectedFailure('conflict'));
  await writeFile(b, 'untouched');
  const move = { destination: b, expectedVersion: created.version, operationId: 'move-taken' };
  await assert.rejects(call('move', a, move), expectedFailure('conflict'));
  assert.equal(await readFile(b, 'utf8'), 'untouched');
  await rm(b);
  await assert.rejects(call('move', a, move), expectedFailure('conflict'));
  const moveFresh = { ...move, operationId: 'move-new' };
  const moved = await call('move', a, moveFresh);
  assert.equal(moved.path, b);
  assert.deepEqual(await call('move', a, moveFresh), moved);
  await assert.rejects(call('trash', b, { expectedVersion: created.version, operationId: 'stale' }), expectedFailure('conflict'));
  const trash = { expectedVersion: moved.version, operationId: 'trash-it' };
  const trashed = await call('trash', b, trash);
  assert.deepEqual(await call('trash', b, trash), trashed);
  assert.match(trashed.trashId, versionPattern);
  const restore = { operationId: 'restore-it', trashId: trashed.trashId };
  const restored = await call('restore', c, restore);
  assert.equal(restored.path, c);
  assert.deepEqual(await call('restore', c, restore), restored);
  const remove = { expectedVersion: restored.version, operationId: 'permanent-file' };
  await assert.rejects(call('deletePermanent', c, { ...remove, expectedVersion: '0'.repeat(64), operationId: 'stale-delete' }), expectedFailure('conflict'));
  assert.deepEqual(await call('deletePermanent', c, remove), { path: c });
  await assert.rejects(call('stat', c), expectedFailure('not_found'));
  await writeFile(c, 'same name, new file');
  assert.deepEqual(await call('deletePermanent', c, remove), { path: c });
  assert.equal(await readFile(c, 'utf8'), 'same name, new file');
  const directory = await call('create', item('dir'), { kind: 'dir', operationId: 'new-dir' });
  await assert.rejects(call('deletePermanent', directory.path, { expectedVersion: directory.version, operationId: 'deny-directory' }), expectedFailure('invalid'));
  const recordFiles = await readdir(item('.dsh-better-ssh'));
  assert.ok(recordFiles.every(name => !name.startsWith('delete-')));
  for (const name of recordFiles.filter(name => name.startsWith('record-'))) {
    const path = item(`.dsh-better-ssh/${name}`);
    const record = JSON.parse(await readFile(path, 'utf8'));
    if (record.family === 'move' && record.move.status === 'done') {
      record.status = 'pending';
      record.move = { status: 'pending' };
      await writeFile(path, JSON.stringify(record));
    }
  }
  await writeFile(a, 'do not move again');
  await assert.rejects(call('move', a, moveFresh), expectedFailure('unknown_outcome'));
  assert.equal(await readFile(a, 'utf8'), 'do not move again');
  await assert.rejects(call('stat', b), expectedFailure('not_found'));
});

test('Linux SFTP stage paths, isolation checks, size limits, and upload/download receipts', linux(), async t => {
  const { call, root, item } = await fixture(t);
  const path = item('payload');
  const change = { operationId: 'upload-new', size: 4 };
  const prepared = await call('prepareUpload', path, change);
  assert.match(prepared.remotePath, /\/\.dsh-better-ssh\/upload-[a-f0-9]{64}$/);
  assert.deepEqual(await call('prepareUpload', path, change), prepared);
  assert.equal((await stat(prepared.remotePath)).mode & 0o777, 0o600);
  assert.equal((await stat(item('.dsh-better-ssh'))).mode & 0o777, 0o700);
  await writeFile(prepared.remotePath, 'test');
  const committed = await call('commitUpload', path, change);
  assert.deepEqual(await call('commitUpload', path, change), committed);
  assert.equal(await readFile(path, 'utf8'), 'test');
  await assert.rejects(call('prepareUpload', path, change), expectedFailure('conflict'));
  assert.deepEqual(await call('discardStage', path, { operationId: 'upload-new', stage: 'upload' }), { path });
  assert.deepEqual(await call('commitUpload', path, change), committed);
  assert.deepEqual(await call('discardStage', path, { operationId: 'never-prepared', stage: 'download' }), { path });
  await assert.rejects(call('prepareUpload', path, { operationId: 'no-ver', size: 0 }), expectedFailure('conflict'));
  await chmod(path, 0o640);
  const before = await call('stat', path);
  const replacement = { operationId: 'upload-replace', size: 5, expectedVersion: before.version };
  const next = await call('prepareUpload', path, replacement);
  await writeFile(next.remotePath, 'hello');
  const replaced = await call('commitUpload', path, replacement);
  assert.deepEqual(await call('commitUpload', path, replacement), replaced);
  assert.equal(await readFile(path, 'utf8'), 'hello');
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  const stale = { operationId: 'upload-stale', size: 1, expectedVersion: replaced.version };
  const staleStage = await call('prepareUpload', path, stale);
  await writeFile(staleStage.remotePath, 'x');
  await writeFile(path, 'changed');
  await assert.rejects(call('commitUpload', path, stale), expectedFailure('conflict'));
  assert.equal(await readFile(path, 'utf8'), 'changed');
  const download = { operationId: 'download' };
  const snapshot = await call('prepareDownload', path, download);
  await writeFile(path, 'newer');
  assert.equal(await readFile(snapshot.remotePath, 'utf8'), 'changed');
  assert.equal(snapshot.size, 7);
  assert.deepEqual(await call('prepareDownload', path, download), snapshot);
  const discard = { ...download, stage: 'download' };
  assert.deepEqual(await call('discardStage', path, discard), { path });
  assert.deepEqual(await call('discardStage', path, discard), { path });
  await assert.rejects(lstat(snapshot.remotePath), { code: 'ENOENT' });
  await assert.rejects(call('prepareDownload', path, download), expectedFailure('conflict'));
  await truncate(path, 100 * 1024 * 1024 + 1);
  await assert.rejects(call('prepareDownload', path, { operationId: 'too-big' }), expectedFailure('too_large'));
  await assert.rejects(call('prepareUpload', item('big'), { operationId: 'too-big', size: 100 * 1024 * 1024 + 1 }), expectedFailure('too_large'));
  // Plain engine stat is fd-based and does not need the stricter SFTP pathname audit.
  await chmod(root, 0o777);
  assert.equal((await call('stat', path)).kind, 'file');
  await assert.rejects(call('prepareDownload', path, { operationId: 'unsafe-root' }), expectedFailure('denied'));
  await chmod(root, 0o755);
  await chmod(item('.dsh-better-ssh'), 0o755);
  await assert.rejects(call('discardStage', path, { operationId: 'upload-stale', stage: 'upload' }), expectedFailure('denied'));
});

test('Linux name/content search respects no-follow, private paths, byte cap, and result cap', linux(), async t => {
  const { call, root, item } = await fixture(t);
  await mkdir(item('sub'));
  await writeFile(item('sub/needle.txt'), 'one\nsecond needle\nthird needle123\n');
  await writeFile(item('needle-binary'), Buffer.from([0, ...Buffer.from('needle')]));
  await symlink(item('sub'), item('alias'));
  await mkdir(item('.dsh-better-ssh'), { mode: 0o700 });
  await writeFile(item('.dsh-better-ssh/needle-secret'), 'needle');
  const content = { query: 'needle', searchMode: 'content' };
  const matched = await call('search', root, content);
  assert.deepEqual(matched.results.map(entry => [entry.path, entry.line]), [[item('sub/needle.txt'), 2], [item('sub/needle.txt'), 3]]);
  assert.equal(matched.truncated, false);
  const names = await call('search', root, { query: 'needle', searchMode: 'name' });
  assert.equal(names.results.length, 2);
  await writeFile(item('oversize-sparse'), '');
  await truncate(item('oversize-sparse'), 64 * 1024 * 1024 + 1);
  assert.equal((await call('search', root, content)).truncated, true);
  await writeFile(item('many'), 'needle\n'.repeat(205));
  const capped = await call('search', root, content);
  assert.equal(capped.truncated, true);
  assert.equal(capped.results.length, 200);
  for (let i = 0; i < 5001; i++) await writeFile(item(`item-${i}`), '');
  assert.equal((await call('search', root, { query: 'no-match', searchMode: 'name' })).truncated, true);
  const listed = await call('list', root);
  assert.equal(listed.entries.length, 1024);
  assert.equal(listed.truncated, true);
});
