"""Fixed Linux helper; argv contains only a base64-encoded JSON request."""
import base64
import codecs
import contextlib
import ctypes
import errno
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import time

PRIVATE = '.dsh-better-ssh'
PAGE = 256 * 1024
TRANSFER_LIMIT = 100 * 1024 * 1024
SEARCH_BYTES = 64 * 1024 * 1024
SEARCH_FILES = 5000
SEARCH_RESULTS = 200
SCAN_LIMIT = 10_000
LIST_LIMIT = 1024
# Leave room below the upstream cap for framing. All wire data is ASCII so
# splitting arbitrary SSH chunks never splits an encoded code point.
WIRE_BUDGET = 1900 * 1024
RECORD_LIMIT = 80 * 1024
MAX_RECORD_ITEMS = 200
MAX_TRASH_ITEMS = 100
RECORD_TTL_SECONDS = 30 * 24 * 60 * 60
TRASH_TTL_SECONDS = 30 * 24 * 60 * 60
JOURNAL_TTL_SECONDS = 60 * 60
IS_LINUX = sys.platform.startswith('linux')
if IS_LINUX:
    import fcntl
    DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
RULES = {
    'stat': ((), ()), 'list': ((), ()), 'read': ((), ('offset', 'expectedVersion')),
    'search': (('query', 'searchMode'), ()), 'create': (('kind', 'operationId'), ()),
    'move': (('destination', 'expectedVersion', 'operationId'), ()),
    'trash': (('expectedVersion', 'operationId'), ()),
    'deletePermanent': (('expectedVersion', 'operationId'), ()),
    'restore': (('trashId', 'operationId'), ()),
    'prepareUpload': (('operationId', 'size'), ('expectedVersion',)),
    'commitUpload': (('operationId', 'size'), ('expectedVersion',)),
    'prepareDownload': (('operationId',), ('maxBytes',)), 'discardStage': (('operationId', 'stage'), ()),
}


class Problem(Exception):
    pass


def require(condition, code='invalid'):
    if not condition:
        raise Problem(code)


def os_code(exc):
    return {
        errno.ENOENT: 'not_found', errno.ENOTDIR: 'invalid', errno.ELOOP: 'denied',
        errno.EACCES: 'denied', errno.EPERM: 'denied', errno.EROFS: 'denied',
        errno.EEXIST: 'conflict', errno.ENOTEMPTY: 'conflict', errno.EBUSY: 'conflict',
        errno.EXDEV: 'cross_device', errno.ENAMETOOLONG: 'invalid', errno.EFBIG: 'too_large',
    }.get(exc.errno, 'unavailable')


def wire(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True, sort_keys=True)


def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def path_parts(path):
    require(isinstance(path, str) and path.startswith('/') and '\x00' not in path)
    require(len(path.encode('utf-8')) <= 4095)
    parts = [] if path == '/' else path[1:].split('/')
    require(len(parts) <= 128)
    for part in parts:
        require(part != PRIVATE, 'denied')
        require(part and part not in ('.', '..') and len(part.encode('utf-8')) <= 255)
    return parts


def validate(request):
    require(isinstance(request, dict) and isinstance(request.get('action'), str))
    require(request['action'] in RULES)
    required, optional = RULES[request['action']]
    needed = {'action', 'root', 'path', *required}
    require(needed <= request.keys() <= needed.union(optional))
    root = path_parts(request['root'])
    for field in ('path', 'destination'):
        if field in request:
            parts = path_parts(request[field])
            require(parts[:len(root)] == root, 'denied')
    if 'operationId' in request:
        require(isinstance(request['operationId'], str) and re.fullmatch(r'[A-Za-z0-9_.:-]{1,128}', request['operationId']))
        require(request['path'] != request['root'], 'denied')
    for field in ('expectedVersion', 'trashId'):
        if field in request:
            require(isinstance(request[field], str) and re.fullmatch(r'[0-9a-f]{64}', request[field]))
    if 'size' in request:
        require(type(request['size']) is int and request['size'] >= 0)
        require(request['size'] <= TRANSFER_LIMIT, 'too_large')
    if 'maxBytes' in request:
        require(type(request['maxBytes']) is int and 0 < request['maxBytes'] <= TRANSFER_LIMIT)
    if 'offset' in request:
        require(type(request['offset']) is int and 0 <= request['offset'] <= 2**53 - 1)
    if 'destination' in request:
        require(request['destination'] != request['root'], 'denied')
        require(request['destination'] != request['path'], 'conflict')
    if 'kind' in request:
        require(request['kind'] in ('file', 'dir'))
    if 'stage' in request:
        require(request['stage'] in ('upload', 'download'))
    if 'searchMode' in request:
        require(request['searchMode'] in ('name', 'content'))
        query = request['query']
        require(isinstance(query, str) and 0 < len(query.encode('utf-8')) <= 1024 and '\x00' not in query)
    return root


def child_path(parent, name):
    return parent.rstrip('/') + '/' + name


def trusted_transfer_parent(parent_stat, child_stat):
    # SFTP receives an absolute filename, not a descriptor. An unrelated user
    # must not be able to replace a pathname component between exec and SFTP.
    require(parent_stat.st_uid in (0, os.geteuid()) and child_stat.st_uid in (0, os.geteuid()), 'denied')
    require(not parent_stat.st_mode & 0o022 or parent_stat.st_mode & stat.S_ISVTX, 'denied')


def open_dir(fd, name):
    try:
        return os.open(name, DIR_FLAGS, dir_fd=fd)
    except OSError as exc:
        if exc.errno == errno.ENOTDIR:
            item = lstat(fd, name)
            if item is not None and stat.S_ISLNK(item.st_mode):
                raise Problem('denied') from None
        raise


@contextlib.contextmanager
def directory(fd, parts, transfer=False):
    current = os.dup(fd)
    try:
        for name in parts:
            previous, current = current, open_dir(current, name)
            try:
                if transfer:
                    trusted_transfer_parent(os.fstat(previous), os.fstat(current))
            finally:
                os.close(previous)
        yield current
    finally:
        os.close(current)


def lstat(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def kind(st):
    if stat.S_ISREG(st.st_mode):
        return 'file'
    if stat.S_ISDIR(st.st_mode):
        return 'dir'
    return 'other'


def supported(st, required_kind=None):
    require(st is not None, 'not_found')
    require(not stat.S_ISLNK(st.st_mode), 'denied')
    require(kind(st) != 'other' and (not required_kind or kind(st) == required_kind))
    return st


def identity(st):
    return [st.st_dev, st.st_ino, kind(st)]


def version(st):
    return digest(wire([*identity(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_mode]))


def meta(st):
    return {'kind': kind(st), 'size': st.st_size, 'version': version(st)}


def check_version(st, expected):
    require(version(st) == expected, 'conflict')


@contextlib.contextmanager
def reader(parent, name):
    # Open the name without performing file/device I/O. The procfs reopen
    # references this pinned regular inode, not any replacement at `name`.
    pinned = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
    try:
        supported(os.fstat(pinned), 'file')
        try:
            fd = os.open('/proc/self/fd/' + str(pinned), os.O_RDONLY)
        except FileNotFoundError:
            raise Problem('unavailable') from None
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(pinned)


def read_up_to(fd, size, offset=0):
    chunks = bytearray()
    while len(chunks) < size:
        chunk = os.pread(fd, min(size - len(chunks), PAGE), offset + len(chunks))
        if not chunk:
            break
        chunks.extend(chunk)
    return chunks


def write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def copy_exact(src, dst, original):
    size = original.st_size
    require(size <= TRANSFER_LIMIT, 'too_large')
    remaining = size
    while remaining:
        data = os.read(src, min(PAGE, remaining))
        require(data, 'conflict')
        write_all(dst, data)
        remaining -= len(data)
    # Do not probe beyond the absolute transfer limit (check fstat for growth).
    check_version(os.fstat(src), version(original))
    os.fsync(dst)


def discover(fd, path):
    with os.scandir(fd) as scan:
        for entry in scan:
            if entry.name == PRIVATE:
                continue
            try:
                # Non-UTF-8 Linux names are not representable at this JSON API.
                entry.name.encode('utf-8')
                yield entry.name, child_path(path, entry.name), lstat(fd, entry.name)
            except UnicodeEncodeError:
                yield None, None, None


def bounded_append(items, value, remaining):
    weight = len(wire(value)) + 1
    if weight > remaining:
        return -1
    items.append(value)
    return remaining - weight


def list_dir(fd, path):
    entries, remaining, truncated = [], WIRE_BUDGET, False
    with contextlib.closing(discover(fd, path)) as scan:
        for count, (name, _, st) in enumerate(scan, 1):
            if len(entries) >= LIST_LIMIT or count > SCAN_LIMIT:
                truncated = True
                break
            if st is None:
                truncated = True
                continue
            remaining = bounded_append(entries, {'name': name, **meta(st)}, remaining)
            if remaining < 0:
                truncated = True
                break
    entries.sort(key=lambda entry: entry['name'])
    return {'entries': entries, 'truncated': truncated}


def read_page(fd, request):
    st = os.fstat(fd)
    size, token = st.st_size, version(st)
    if 'expectedVersion' in request:
        check_version(st, request['expectedVersion'])
    offset = request.get('offset', 0)
    require(offset <= size)
    raw = read_up_to(fd, min(PAGE, size - offset), offset)
    check_version(os.fstat(fd), token)
    require(len(raw) == min(PAGE, size - offset), 'conflict')
    require(b'\0' not in raw, 'binary')
    require(not (offset and raw and raw[0] & 0xc0 == 0x80))
    try:
        decoder = codecs.getincrementaldecoder('utf-8')()
        text = decoder.decode(raw, final=offset + len(raw) == size)
    except UnicodeDecodeError:
        raise Problem('binary') from None
    next_offset = offset + len(raw) - len(decoder.getstate()[0])
    return {'text': text, 'offset': offset, 'nextOffset': next_offset, 'size': size,
            'version': token, 'eof': next_offset == size}


def utf8_data(raw):
    if b'\0' in raw:
        return False
    try:
        decoder = codecs.getincrementaldecoder('utf-8')()
        for start in range(0, len(raw), PAGE):
            decoder.decode(raw[start:start + PAGE], final=False)
        decoder.decode(b'', final=True)
        return True
    except UnicodeDecodeError:
        return False


def lines_matching(raw, query):
    if b'\n' in query or not utf8_data(raw):
        return
    start, line = 0, 1
    # Skip nonmatching lines in C; do not allocate one object per line.
    while True:
        pos = raw.find(query, start)
        if pos < 0:
            return
        line += raw.count(b'\n', start, pos)
        left = raw.rfind(b'\n', start, pos) + 1
        end = raw.find(b'\n', pos)
        if end < 0:
            end = len(raw)
        excerpt = raw[max(start, left, pos - 64):min(end, pos + 240)].decode('utf-8', 'ignore').rstrip('\r')
        yield line, excerpt
        start, line = end + 1, line + 1


def search(fd, path, depth, query, content):
    results, truncated = [], False
    entries, files, bytes_left, wire_left = 0, 0, SEARCH_BYTES, WIRE_BUDGET
    needle = query.encode('utf-8')

    def emit(value):
        nonlocal wire_left
        wire_left = bounded_append(results, value, wire_left)
        return wire_left >= 0 and len(results) < SEARCH_RESULTS

    def walk(folder, where, level):
        nonlocal entries, files, bytes_left, truncated
        with contextlib.closing(discover(folder, where)) as scan:
            for name, full, st in scan:
                entries += 1
                if entries > SCAN_LIMIT:
                    return False
                if st is None or level >= 128 or len(full.encode('utf-8')) > 4095:
                    truncated = True
                    continue
                item_kind = kind(st)
                if item_kind == 'file':
                    files += 1
                    if files > SEARCH_FILES:
                        return False
                if not content and query in name and not emit({'path': full, 'kind': item_kind}):
                    return False
                try:
                    if item_kind == 'dir':
                        with directory(folder, [name]) as child:
                            if not walk(child, full, level + 1):
                                return False
                    elif content and item_kind == 'file':
                        with reader(folder, name) as source:
                            before = os.fstat(source)
                            if before.st_size > bytes_left:
                                truncated = True
                                continue
                            raw = read_up_to(source, before.st_size)
                            bytes_left -= len(raw)
                            check_version(os.fstat(source), version(before))
                        for line, excerpt in lines_matching(raw, needle):
                            if not emit({'path': full, 'kind': 'file', 'line': line, 'excerpt': excerpt}):
                                return False
                except (Problem, OSError):
                    truncated = True
        return True

    complete = walk(fd, path, depth)
    return {'results': results, 'truncated': truncated or not complete}


@contextlib.contextmanager
def private_dir(parent, create=True, transfer=False):
    made = False
    if transfer:
        st = os.fstat(parent)
        trusted_transfer_parent(st, st)
    if create:
        try:
            os.mkdir(PRIVATE, 0o700, dir_fd=parent)
            made = True
        except FileExistsError:
            pass
    item = lstat(parent, PRIVATE)
    require(item is None or kind(item) == 'dir', 'denied')
    with directory(parent, [PRIVATE], transfer) as fd:
        st = os.fstat(fd)
        require(st.st_uid == os.geteuid(), 'denied')
        # Linux may inherit the setgid bit from the parent on mkdir.
        if made and stat.S_IMODE(st.st_mode) == 0o2700:
            os.fchmod(fd, 0o700)
            st = os.fstat(fd)
        require(stat.S_IMODE(st.st_mode) == 0o700, 'denied')
        if made:
            os.fsync(parent)
        yield fd


def private_file(st, mode=0o600):
    require(st is not None, 'not_found')
    require(kind(st) == 'file' and st.st_uid == os.geteuid() and st.st_nlink == 1, 'denied')
    require(mode is None or stat.S_IMODE(st.st_mode) == mode, 'denied')
    return st


def exclusive(fd, name):
    return os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)


def noreplace(src, name, dst, target):
    try:
        renameat2 = ctypes.CDLL(None, use_errno=True).renameat2
    except AttributeError:
        raise Problem('unavailable') from None
    renameat2.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    renameat2.restype = ctypes.c_int
    if renameat2(src, os.fsencode(name), dst, os.fsencode(target), 1) != 0:  # RENAME_NOREPLACE
        error = ctypes.get_errno()
        if error in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
            # EINVAL also denotes trying to move a parent into its descendant;
            # that case is rejected by callers before invoking renameat2.
            raise Problem('unavailable')
        raise OSError(error, 'renameat2 failed')


def read_record(fd, key):
    name = 'record-' + key
    st = lstat(fd, name)
    if st is None:
        return None
    private_file(st)
    try:
        with reader(fd, name) as file_fd:
            opened = private_file(os.fstat(file_fd))
            require(identity(st) == identity(opened) and opened.st_size <= RECORD_LIMIT, 'unknown_outcome')
            value = json.loads(read_up_to(file_fd, opened.st_size))
        require(isinstance(value, dict), 'unknown_outcome')
        require(value.get('status') in ('pending', 'done', 'error'), 'unknown_outcome')
        return value
    except (UnicodeError, ValueError):
        raise Problem('unknown_outcome') from None


def save_record(fd, key, record):
    name = 'record-' + key
    temp = 'journal-' + secrets.token_hex(16)
    raw = wire(record).encode('ascii')
    require(len(raw) <= RECORD_LIMIT, 'unknown_outcome')
    opened = exclusive(fd, temp)
    try:
        try:
            write_all(opened, raw)
            os.fsync(opened)
        finally:
            os.close(opened)
        os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
    finally:
        try:
            os.unlink(temp, dir_fd=fd)
        except FileNotFoundError:
            pass


def remove_entry_nofollow(parent_fd, name, depth=0):
    if depth > 128:
        return
    st = lstat(parent_fd, name)
    if st is None:
        return
    if stat.S_ISDIR(st.st_mode):
        child_fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
        try:
            with os.scandir(child_fd) as scan:
                names = [entry.name for entry in scan]
            for child_name in names:
                remove_entry_nofollow(child_fd, child_name, depth + 1)
        finally:
            os.close(child_fd)
        os.rmdir(name, dir_fd=parent_fd)
    else:
        os.unlink(name, dir_fd=parent_fd)


def prune_private_dir(private_fd, active_key=None, *,
                      max_records=MAX_RECORD_ITEMS, max_trash=MAX_TRASH_ITEMS,
                      record_ttl=RECORD_TTL_SECONDS, trash_ttl=TRASH_TTL_SECONDS,
                      journal_ttl=JOURNAL_TTL_SECONDS, now_ns=None):
    now = time.time_ns() if now_ns is None else now_ns
    record_cutoff = now - int(record_ttl * 1_000_000_000) if record_ttl is not None else None
    trash_cutoff = now - int(trash_ttl * 1_000_000_000) if trash_ttl is not None else None
    journal_cutoff = now - int(journal_ttl * 1_000_000_000) if journal_ttl is not None else None

    records = []
    trashes = []
    journals = []
    pinned_keys = set()
    if active_key:
        pinned_keys.add(active_key)

    with os.scandir(private_fd) as scan:
        names = [entry.name for entry in scan]

    for name in names:
        if name.startswith('upload-'):
            pinned_keys.add(name[7:])
            continue
        if name.startswith('download-'):
            pinned_keys.add(name[9:])
            continue
        if name.startswith('delete-'):
            pinned_keys.add(name[7:])
            continue
        st = lstat(private_fd, name)
        if st is None:
            continue
        mtime_ns = st.st_mtime_ns
        if name.startswith('trash-'):
            trashes.append((mtime_ns, name, name[6:]))
        elif name.startswith('record-'):
            records.append((mtime_ns, name, name[7:]))
        elif name.startswith('journal-'):
            journals.append((mtime_ns, name))

    removed = 0

    if journal_cutoff is not None:
        for mtime_ns, name in journals:
            if mtime_ns < journal_cutoff:
                try:
                    os.unlink(name, dir_fd=private_fd)
                    removed += 1
                except OSError:
                    pass

    trashes.sort(key=lambda item: (item[0], item[1]))
    trash_remaining = len(trashes)
    for mtime_ns, name, key in trashes:
        expired = trash_cutoff is not None and mtime_ns < trash_cutoff
        over_cap = max_trash is not None and trash_remaining > max_trash
        if key != active_key and (expired or over_cap):
            try:
                remove_entry_nofollow(private_fd, name)
                trash_remaining -= 1
                removed += 1
                continue
            except OSError:
                pass
        pinned_keys.add(key)

    records.sort(key=lambda item: (item[0], item[1]))
    record_remaining = len(records)
    for mtime_ns, name, key in records:
        expired = record_cutoff is not None and mtime_ns < record_cutoff
        over_cap = max_records is not None and record_remaining > max_records
        if not (expired or over_cap):
            break
        if key in pinned_keys:
            continue
        try:
            rec = read_record(private_fd, key)
            if rec is not None and rec.get('status') == 'pending':
                continue
        except (Problem, OSError):
            continue
        try:
            os.unlink(name, dir_fd=private_fd)
            record_remaining -= 1
            removed += 1
        except OSError:
            pass

    if removed:
        os.fsync(private_fd)
    return removed


class Transaction:
    def __init__(self, fd, key, record):
        self.fd, self.key, self.record = fd, key, record
        self.changed = False

    def run(self, phase, do):
        prior = self.record.get(phase)
        if prior is not None:
            if prior.get('status') == 'done':
                return prior['result']
            if prior.get('status') == 'error':
                raise Problem(prior['code'])
            raise Problem('unknown_outcome')
        self.record[phase] = {'status': 'pending'}
        self.record['status'] = 'pending'
        save_record(self.fd, self.key, self.record)
        try:
            result = do()
        except (Problem, OSError) as exc:
            if self.changed:
                raise Problem('unknown_outcome') from None
            code = exc.args[0] if isinstance(exc, Problem) else os_code(exc)
            terminal = {'status': 'error', 'code': code}
        else:
            terminal = {'status': 'done', 'result': result}
        self.record[phase] = terminal
        self.record['status'] = terminal['status']
        try:
            save_record(self.fd, self.key, self.record)
        except OSError:
            raise Problem('unknown_outcome') from None
        if 'code' in terminal:
            raise Problem(terminal['code'])
        return terminal['result']


class Engine:
    def __init__(self, request, root_fd, root_parts):
        self.request, self.root_fd, self.root_parts = request, root_fd, root_parts
        self.path, self.root = request['path'], request['root']
        self.parts = path_parts(self.path)[len(root_parts):]

    @contextlib.contextmanager
    def parent(self, path):
        parts = path_parts(path)[len(self.root_parts):]
        require(parts, 'denied')
        with directory(self.root_fd, parts[:-1]) as fd:
            yield fd, parts[-1]

    def read_action(self, action):
        if action == 'stat':
            if not self.parts:
                return meta(os.fstat(self.root_fd))
            with self.parent(self.path) as (fd, name):
                return meta(supported(lstat(fd, name)))
        if action == 'read':
            require(self.parts)
            with self.parent(self.path) as (fd, name), reader(fd, name) as source:
                return read_page(source, self.request)
        with directory(self.root_fd, self.parts) as fc:
            if action == 'list':
                return list_dir(fc, self.path)
            return search(fc, self.path, len(self.parts) + len(self.root_parts), self.request['query'],
                          self.request['searchMode'] == 'content')

    def mutation(self, action, private):
        q = self.request
        key = digest(q['operationId'])
        family = {'prepareUpload': 'upload', 'commitUpload': 'upload',
                  'prepareDownload': 'download'}.get(action, q.get('stage', action))
        # Serialize this engine's mutations per root (including journal replay).
        # This is not a lock on writes made by other programs on the host.
        fcntl.flock(private, fcntl.LOCK_EX)
        current = read_record(private, key)
        binding = digest(wire({k: v for k, v in q.items() if k != 'action'}))
        if current is None:
            if action == 'discardStage':
                return {'path': self.path}
            current = {'family': family, 'path': self.path, 'binding': binding}
        else:
            require(current.get('family') == family and current.get('path') == self.path, 'conflict')
            if action != 'discardStage':
                require(current.get('binding') == binding, 'conflict')
        tx = Transaction(private, key, current)
        if action in ('prepareUpload', 'prepareDownload'):
            require('discardStage' not in current and 'commitUpload' not in current, 'conflict')
            stage_name = family + '-' + key
            result = tx.run(action, lambda: self.prepare(tx, private, stage_name, action))
            staged = private_file(lstat(private, stage_name))
            require(identity(staged) == current.get('stageIdentity'), 'unknown_outcome')
            if action == 'prepareDownload':
                require(version(staged) == current.get('stageVersion'), 'unknown_outcome')
            self._maybe_prune(private, key)
            return result
        if action == 'commitUpload':
            # Return a durable commit receipt even after the consumed stage was discarded.
            if 'commitUpload' not in current:
                phase = current.get('prepareUpload')
                if phase and phase['status'] == 'pending':
                    raise Problem('unknown_outcome')
                require('discardStage' not in current and phase and phase['status'] == 'done', 'conflict')
            result = tx.run(action, lambda: self.commit(tx, private, 'upload-' + key))
            self._maybe_prune(private, key)
            return result
        if action == 'discardStage':
            result = tx.run(action, lambda: self.discard(tx, private, family, key))
            self._maybe_prune(private, key)
            return result
        result = tx.run(action, lambda: self.change(tx, private, action))
        self._maybe_prune(private, key)
        return result

    def _maybe_prune(self, private, active_key):
        try:
            prune_private_dir(private, active_key=active_key)
        except Exception:
            pass

    def change(self, tx, private, action):
        q = self.request
        with self.parent(self.path) as (parent, name):
            if action == 'create':
                if q['kind'] == 'dir':
                    os.mkdir(name, 0o700, dir_fd=parent)
                    tx.changed = True
                else:
                    fd = exclusive(parent, name)
                    tx.changed = True
                    try:
                        os.fsync(fd)
                    finally:
                        os.close(fd)
                os.fsync(parent)
                return {'path': self.path, 'version': version(supported(lstat(parent, name), q['kind']))}
            if action == 'restore':
                trash_id = q['trashId']
                receipt = read_record(private, trash_id)
                require(receipt and receipt.get('family') == 'trash', 'not_found')
                prior = receipt.get('trash', {})
                if prior.get('status') == 'pending':
                    raise Problem('unknown_outcome')
                require(prior.get('status') == 'done', 'not_found')
                item = 'trash-' + trash_id
                original = supported(lstat(private, item))
                require(identity(original) == receipt.get('trashedIdentity'), 'unknown_outcome')
                return self.relocate(tx, private, item, parent, name, self.path, original)
            original = supported(lstat(parent, name))
            check_version(original, q['expectedVersion'])
            if action == 'trash':
                tx.record['trashedIdentity'] = identity(original)
                result = self.relocate(tx, parent, name, private, 'trash-' + tx.key, self.path, original)
                return {'path': result['path'], 'trashId': tx.key}
            if action == 'deletePermanent':
                supported(original, 'file')
                # Isolate the checked inode before unlinking. A concurrent
                # replacement at the public name must not be deleted.
                staged = 'delete-' + tx.key
                self.relocate(tx, parent, name, private, staged, self.path, original)
                isolated = supported(lstat(private, staged), 'file')
                require(identity(isolated) == identity(original) and
                        (isolated.st_size, isolated.st_mtime_ns, isolated.st_mode) ==
                        (original.st_size, original.st_mtime_ns, original.st_mode), 'unknown_outcome')
                os.unlink(staged, dir_fd=private)
                os.fsync(private)
                return {'path': self.path}
            dst = q['destination']
            require(not (kind(original) == 'dir' and dst.startswith(self.path + '/')), 'invalid')
            with self.parent(dst) as (dest, leaf):
                return self.relocate(tx, parent, name, dest, leaf, dst, original)

    def relocate(self, tx, src, name, dst, target, path, original):
        check_version(supported(lstat(src, name)), version(original))
        noreplace(src, name, dst, target)
        tx.changed = True
        os.fsync(src)
        if src != dst:
            os.fsync(dst)
        moved = supported(lstat(dst, target))
        require(identity(moved) == identity(original), 'unknown_outcome')
        return {'path': path, 'version': version(moved)}

    def upload_target(self, fd, name):
        st = lstat(fd, name)
        expected = self.request.get('expectedVersion')
        if st is not None:
            supported(st, 'file')
            require(expected is not None, 'conflict')
            check_version(st, expected)
        elif expected is not None:
            raise Problem('conflict')
        return st

    def prepare(self, tx, private, stage, action):
        result = {'remotePath': child_path(child_path(self.root, PRIVATE), stage)}
        require(len(result['remotePath'].encode('utf-8')) <= 4095)
        with self.parent(self.path) as (parent, name):
            if action == 'prepareUpload':
                original = self.upload_target(parent, name)
                require(os.fstat(parent).st_dev == os.fstat(private).st_dev and
                        (original is None or original.st_dev == os.fstat(private).st_dev), 'cross_device')
                fd = exclusive(private, stage)
                tx.changed = True
                try:
                    os.fsync(fd)
                    tx.record['stageIdentity'] = identity(os.fstat(fd))
                finally:
                    os.close(fd)
            else:
                with reader(parent, name) as source:
                    before = os.fstat(source)
                    require(before.st_size <= self.request.get('maxBytes', TRANSFER_LIMIT), 'too_large')
                    fd = exclusive(private, stage)
                    tx.changed = True
                    try:
                        copy_exact(source, fd, before)
                        copied = os.fstat(fd)
                        tx.record['stageIdentity'] = identity(copied)
                        tx.record['stageVersion'] = version(copied)
                    finally:
                        os.close(fd)
                    result.update(size=before.st_size, version=version(before))
        os.fsync(private)
        return result

    def commit(self, tx, private, stage):
        size = self.request['size']
        tmp = 'replace-' + tx.key
        with self.parent(self.path) as (parent, name), reader(private, stage) as source:
            stage_stat = private_file(os.fstat(source))
            require(identity(stage_stat) == tx.record.get('stageIdentity'), 'unknown_outcome')
            require(stage_stat.st_size <= TRANSFER_LIMIT, 'too_large')
            require(stage_stat.st_size == size, 'conflict')
            existing = self.upload_target(parent, name)
            require(stage_stat.st_dev == os.fstat(parent).st_dev and
                    (existing is None or existing.st_dev == stage_stat.st_dev), 'cross_device')
            if existing is None:
                os.fsync(source)
                return self.relocate(tx, private, stage, parent, name, self.path, stage_stat)
            # Keep the replacement on the target filesystem and protected under
            # the destination parent's reserved directory, even during copying.
            with private_dir(parent) as temp_dir:
                require(os.fstat(temp_dir).st_dev == stage_stat.st_dev, 'cross_device')
                out = exclusive(temp_dir, tmp)
                try:
                    try:
                        copy_exact(source, out, stage_stat)
                        os.fchmod(out, stat.S_IMODE(existing.st_mode) & 0o777)
                        os.fsync(out)
                        target_identity = identity(os.fstat(out))
                    finally:
                        os.close(out)
                    self.upload_target(parent, name)
                    os.replace(tmp, name, src_dir_fd=temp_dir, dst_dir_fd=parent)
                    tx.changed = True
                    os.fsync(parent)
                    os.fsync(temp_dir)
                    installed = supported(lstat(parent, name), 'file')
                    require(identity(installed) == target_identity, 'unknown_outcome')
                finally:
                    if not tx.changed:
                        os.unlink(tmp, dir_fd=temp_dir)
                os.unlink(stage, dir_fd=private)
                os.fsync(private)
                return {'path': self.path, 'version': version(installed)}

    def discard(self, tx, private, family, key):
        stage = family + '-' + key
        item = lstat(private, stage)
        if item is not None:
            private_file(item)
            if 'stageIdentity' in tx.record:
                require(identity(item) == tx.record['stageIdentity'], 'unknown_outcome')
            os.unlink(stage, dir_fd=private)
            tx.changed = True
            os.fsync(private)
        if family == 'upload' and 'commitUpload' in tx.record:
            try:
                with self.parent(self.path) as (parent, _), private_dir(parent, create=False) as temp_dir:
                    tmp = 'replace-' + key
                    orphan = lstat(temp_dir, tmp)
                    if orphan is not None:
                        private_file(orphan, mode=None)
                        os.unlink(tmp, dir_fd=temp_dir)
                        tx.changed = True
                        os.fsync(temp_dir)
            except FileNotFoundError:
                pass
        return {'path': self.path}


def main(request):
    root = validate(request)
    require(IS_LINUX, 'unavailable')
    action = request['action']
    transfer = action in ('prepareUpload', 'prepareDownload')
    slash = os.open('/', DIR_FLAGS)
    try:
        with directory(slash, root, transfer) as root_fd:
            engine = Engine(request, root_fd, root)
            if 'operationId' not in request:
                return engine.read_action(action)
            if action == 'discardStage' and lstat(root_fd, PRIVATE) is None:
                return {'path': request['path']}
            with private_dir(root_fd, transfer=transfer) as private:
                return engine.mutation(action, private)
    finally:
        os.close(slash)


def _ensure_private_subdir(parent_fd, name, euid):
    made = False
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
        made = True
    except FileExistsError:
        pass
    dir_fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    try:
        st = os.fstat(dir_fd)
        if st.st_uid != euid:
            os.close(dir_fd)
            return None
        if made and stat.S_IMODE(st.st_mode) == 0o2700:
            os.fchmod(dir_fd, 0o700)
            st = os.fstat(dir_fd)
        if stat.S_IMODE(st.st_mode) != 0o700:
            os.close(dir_fd)
            return None
        return dir_fd
    except Exception:
        os.close(dir_fd)
        raise


def _open_helper_cache_dir(euid):
    xdg = os.environ.get('XDG_RUNTIME_DIR', '')
    if xdg.startswith('/'):
        try:
            base_fd = os.open(xdg, DIR_FLAGS)
            try:
                st = os.fstat(base_fd)
                if st.st_uid == euid and not (st.st_mode & 0o022):
                    sub = _ensure_private_subdir(base_fd, 'dsh-better-ssh', euid)
                    if sub is not None:
                        return sub
            finally:
                os.close(base_fd)
        except OSError:
            pass

    home = os.environ.get('HOME', '')
    if home.startswith('/'):
        try:
            home_fd = os.open(home, DIR_FLAGS)
            try:
                hst = os.fstat(home_fd)
                if hst.st_uid in (0, euid) and not (hst.st_mode & 0o022):
                    try:
                        os.mkdir('.cache', 0o700, dir_fd=home_fd)
                    except FileExistsError:
                        pass
                    cache_fd = os.open('.cache', DIR_FLAGS, dir_fd=home_fd)
                    try:
                        cst = os.fstat(cache_fd)
                        if cst.st_uid == euid and not (cst.st_mode & 0o022):
                            sub = _ensure_private_subdir(cache_fd, 'dsh-better-ssh', euid)
                            if sub is not None:
                                return sub
                    finally:
                        os.close(cache_fd)
            finally:
                os.close(home_fd)
        except OSError:
            pass

    try:
        tmp_fd = os.open('/tmp', DIR_FLAGS)
        try:
            tst = os.fstat(tmp_fd)
            if not (tst.st_mode & 0o022) or (tst.st_mode & stat.S_ISVTX):
                sub = _ensure_private_subdir(tmp_fd, 'dsh-better-ssh-' + str(euid), euid)
                if sub is not None:
                    return sub
        finally:
            os.close(tmp_fd)
    except OSError:
        pass
    return None


def cache_self(raw_self):
    if not IS_LINUX:
        return False
    euid = os.geteuid()
    helper_hash = hashlib.sha256(raw_self).hexdigest()
    fname = 'helper-' + helper_hash[:16] + '.py'
    dir_fd = _open_helper_cache_dir(euid)
    if dir_fd is None:
        return False
    try:
        existing = lstat(dir_fd, fname)
        if existing is not None:
            if (stat.S_ISREG(existing.st_mode) and existing.st_uid == euid
                    and stat.S_IMODE(existing.st_mode) == 0o600
                    and existing.st_nlink == 1 and existing.st_size == len(raw_self)):
                try:
                    check_fd = os.open(fname, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
                    try:
                        data = read_up_to(check_fd, len(raw_self) + 1)
                    finally:
                        os.close(check_fd)
                    if hashlib.sha256(data).hexdigest() == helper_hash:
                        return True
                except OSError:
                    pass
            if existing.st_uid != euid or not stat.S_ISREG(existing.st_mode):
                return False
        temp_name = fname + '.' + secrets.token_hex(8)
        fd = os.open(temp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
        try:
            try:
                write_all(fd, raw_self)
            finally:
                os.close(fd)
            os.replace(temp_name, fname, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        finally:
            try:
                os.unlink(temp_name, dir_fd=dir_fd)
            except FileNotFoundError:
                pass
        verified = lstat(dir_fd, fname)
        return (verified is not None and stat.S_ISREG(verified.st_mode)
                and verified.st_uid == euid and stat.S_IMODE(verified.st_mode) == 0o600
                and verified.st_nlink == 1 and verified.st_size == len(raw_self))
    except Exception:
        return False
    finally:
        os.close(dir_fd)


def cli():
    os.umask(0o077)
    cached = None
    try:
        require(len(sys.argv) in (2, 3))
        encoded = sys.argv[-1]
        require(len(encoded) <= 44 * 1024)
        if len(sys.argv) == 3:
            try:
                cached = cache_self(base64.b64decode(sys.argv[1], validate=True))
            except Exception:
                cached = False
        payload = base64.b64decode(encoded, validate=True)
        request = json.loads(payload.decode('utf-8'))
        result = {'ok': True, 'result': main(request)}
        if cached is False:
            result['cached'] = False
    except Problem as exc:
        result = {'ok': False, 'code': exc.args[0]}
    except OSError as exc:
        result = {'ok': False, 'code': os_code(exc)}
    except (ValueError, UnicodeError, AttributeError, TypeError):
        result = {'ok': False, 'code': 'invalid'}
    except Exception:
        result = {'ok': False, 'code': 'unavailable'}
    print('DSH_REMOTE_1\n' + wire(result), flush=True)


if __name__ == '__main__':
    cli()
