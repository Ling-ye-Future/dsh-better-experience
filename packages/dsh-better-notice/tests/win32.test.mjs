/**
 * Win32 flashing tests.
 *
 * The native binding is never loaded here: the flasher takes its Win32 seat and
 * window resolver as injectable seams, so the failure policy, the one-shot
 * warning, and the call sequence are all verifiable without touching a real
 * taskbar.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  TaskbarFlasher,
  FLASHW_ALL,
  FLASHW_TIMERNOFG,
  FLASHWINFO_SIZE_X64,
  ancestorPids,
  koffiCandidates,
  processTable,
  readProcessTableWin32,
  resetProcessTableCache,
  resolveKoffiPath,
  resolveOwnWindow,
} from '../lib/win32-flash.js'

/** A fake Win32 seat recording every call. */
function fakeWin32(options = {}) {
  const calls = []
  // `lastError` models the real pair: the plugin clears the code before the
  // call, and the call then leaves its own verdict. `errorAfterFlash` is that
  // verdict; a successful call leaves 0.
  const errorAfterFlash = options.lastError ?? 0
  let lastError = 0
  let flashed = false
  return {
    calls,
    seat: {
      flashwInfoSize: FLASHWINFO_SIZE_X64,
      asHandle: v => BigInt(v ?? 0),
      flash(hwnd, flags) {
        calls.push({ hwnd: String(hwnd), flags })
        if (options.throwOnFlash) throw new Error('boom')
        flashed = true
        return true
      },
      foreground: () => BigInt(options.foreground ?? 111),
      visibleWindowsOf: () => options.windows ?? [],
      setLastError: code => { calls.push({ setLastError: code }); lastError = 0 },
      lastError: () => { return flashed ? errorAfterFlash : lastError },
    },
  }
}

test('constants match the Win32 definitions', () => {
  assert.equal(FLASHW_ALL, 0x3)
  assert.equal(FLASHW_TIMERNOFG, 0xc)
  assert.equal(FLASHWINFO_SIZE_X64, 32, 'x64 FLASHWINFO is 32 bytes')
})

test('a non-Windows platform disables flashing with one warning', () => {
  const warnings = []
  const flasher = new TaskbarFlasher({ platform: 'linux', warn: m => warnings.push(m) })
  assert.equal(flasher.start(), false)
  assert.equal(flasher.start(), false)
  assert.equal(warnings.length, 1, 'the warning is emitted exactly once')
  assert.match(warnings[0], /任务栏闪烁已禁用/)
})

test('a koffi load failure warns once, disables flashing, and stays silent after', () => {
  const warnings = []
  let loads = 0
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: m => warnings.push(m),
    loadWin32: () => { loads++; throw new Error('koffi missing') },
    resolveWindow: () => 1n,
  })
  assert.equal(flasher.start(), false)
  assert.equal(flasher.stop(), true, 'stop is a safe no-op')
  assert.equal(flasher.start(), false)
  assert.equal(loads, 1, 'the binding is not retried on every notification')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /koffi\/Win32 加载失败/)
})

test('a missing DSH window warns once and never flashes anything else', () => {
  const warnings = []
  const { seat, calls } = fakeWin32()
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: m => warnings.push(m),
    loadWin32: () => seat,
    resolveWindow: () => undefined,
  })
  assert.equal(flasher.start(), false)
  assert.equal(flasher.start(), false)
  assert.equal(calls.length, 0, 'no window means no Win32 call at all')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /未找到当前 DSH 进程/)
})

test('the window resolver reuses the already-loaded Win32 seat', () => {
  const { seat } = fakeWin32()
  let loads = 0
  let received
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => { loads++; return seat },
    resolveWindow: win32 => { received = win32; return 4242n },
  })
  assert.equal(flasher.start(), true)
  assert.equal(loads, 1, 'koffi is loaded only once')
  assert.equal(received, seat, 'the resolver receives and reuses the loaded seat')
  flasher.stop()
})

test('start flashes with the documented flags and stop clears them', () => {
  const { seat, calls } = fakeWin32()
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => seat,
    resolveWindow: () => 4242n,
  })
  assert.equal(flasher.start(), true)
  const flashes = calls.filter(c => c.flags !== undefined)
  assert.equal(flashes.length, 1)
  assert.equal(flashes[0].hwnd, '4242')
  assert.equal(flashes[0].flags, FLASHW_ALL | FLASHW_TIMERNOFG, 'FLASHW_ALL|FLASHW_TIMERNOFG')

  // Starting twice is idempotent: no second flash is issued.
  assert.equal(flasher.start(), true)
  assert.equal(calls.filter(c => c.flags !== undefined).length, 1)

  assert.equal(flasher.stop(), true)
  const all = calls.filter(c => c.flags !== undefined)
  assert.equal(all.length, 2)
  assert.equal(all[1].flags, 0, 'stop is dwFlags = 0')
})

test('a non-zero GetLastError reports once and disables flashing', () => {
  const warnings = []
  const { seat } = fakeWin32({ lastError: 5 })
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: m => warnings.push(m),
    loadWin32: () => seat,
    resolveWindow: () => 7n,
  })
  assert.equal(flasher.start(), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /GetLastError=5/)
})

test('a throwing FlashWindowEx is contained', () => {
  const warnings = []
  const { seat } = fakeWin32({ throwOnFlash: true })
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: m => warnings.push(m),
    loadWin32: () => seat,
    resolveWindow: () => 7n,
  })
  assert.equal(flasher.start(), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /调用异常/)
})

test('foreground detection compares the handle to the resolved window', () => {
  const { seat } = fakeWin32({ foreground: 4242 })
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => seat,
    resolveWindow: () => 4242n,
  })
  assert.equal(flasher.isForeground(), true)

  const other = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => fakeWin32({ foreground: 1 }).seat,
    resolveWindow: () => 4242n,
  })
  assert.equal(other.isForeground(), false)
})

test('foreground detection is false when the window is unknown', () => {
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => fakeWin32().seat,
    resolveWindow: () => undefined,
  })
  assert.equal(flasher.isForeground(), false)
})

test('dispose stops flashing and is safe to repeat', () => {
  const { seat, calls } = fakeWin32()
  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => seat,
    resolveWindow: () => 9n,
  })
  flasher.start()
  flasher.dispose()
  assert.equal(calls.filter(c => c.flags === 0).length, 1, 'stop was issued')
  assert.doesNotThrow(() => flasher.dispose())
})

test('ancestorPids walks a chain, is bounded, and survives a broken link', () => {
  const chainOf = map => pids => map[pids]
  const chain = ancestorPids({ startPid: 10, readParent: chainOf({ 10: 20, 20: 30, 30: 0 }) })
  assert.deepEqual(chain, [10, 20, 30])

  // A cycle terminates instead of looping forever.
  const cyclic = ancestorPids({ startPid: 1, readParent: chainOf({ 1: 2, 2: 1 }) })
  assert.deepEqual(cyclic, [1, 2])

  // A reader that throws ends the walk rather than propagating.
  const broken = ancestorPids({ startPid: 5, readParent: () => { throw new Error('no cim') } })
  assert.deepEqual(broken, [5])

  // The depth bound is honoured.
  const deep = ancestorPids({ startPid: 1, maxDepth: 3, readParent: pids => pids + 1 })
  assert.deepEqual(deep, [1, 2, 3])
})

test('the process snapshot answers a whole chain in one read', () => {
  // Spawning a PowerShell process per pid cost seconds on the notification hot
  // path; the table must be read once and then served from cache.
  resetProcessTableCache()
  let reads = 0
  const read = () => {
    reads++
    return new Map([
      [1, { pid: 1, parentPid: 2, name: 'node.exe' }],
      [2, { pid: 2, parentPid: 0, name: 'deepseek harness.exe' }],
    ])
  }
  const first = processTable({ read, now: () => 1000, ttlMs: 30_000 })
  const second = processTable({ read, now: () => 2000, ttlMs: 30_000 })
  assert.equal(reads, 1, 'the table is read once within the cache window')
  assert.equal(first, second, 'the same snapshot is served')
  assert.equal(first.get(2).name, 'deepseek harness.exe')

  // Past the TTL the table is re-read, so a restarted client is noticed.
  processTable({ read, now: () => 100_000, ttlMs: 30_000 })
  assert.equal(reads, 2)
  resetProcessTableCache()
})

test('a failed process table read degrades to an empty snapshot', () => {
  resetProcessTableCache()
  const table = processTable({ read: () => { throw new Error('no cim') }, ttlMs: 0 })
  assert.equal(table.size, 0, 'an unreadable table is empty, not fatal')
  resetProcessTableCache()
})

test('ancestorPids uses the shared table for its walk', () => {
  resetProcessTableCache()
  const table = new Map([
    [10, { pid: 10, parentPid: 20 }],
    [20, { pid: 20, parentPid: 30 }],
    [30, { pid: 30, parentPid: 0 }],
  ])
  const chain = ancestorPids({ startPid: 10, readParent: pid => table.get(pid)?.parentPid })
  assert.deepEqual(chain, [10, 20, 30])
})

test('koffi candidates are derived from runtime paths, never a hardcoded drive', () => {
  const candidates = koffiCandidates({
    resourcesPath: 'R:\\res',
    execPath: 'R:\\app\\DeepSeek Harness.exe',
    moduleDir: 'M:\\plugin\\lib',
    // Injected so the check stays hermetic; the real default reads the live
    // ancestor chain, which is exercised by the smoke script instead.
    ancestorDirs: ['Q:\\Somewhere\\DeepSeek Harness'],
  })
  assert.ok(candidates.length > 0)
  for (const candidate of candidates) {
    // Every candidate lives under a supplied root, so nothing is pinned to the
    // current install's drive letter.
    assert.ok(!/^[A-Z]:\\DeepSeek Harness/.test(candidate), `not pinned: ${candidate}`)
    assert.ok(candidate.endsWith('koffi.node'))
  }
  assert.ok(candidates.some(c => c.includes(path.join('app.asar.unpacked', 'dsh', 'node_modules'))))
  // The ancestor's own install directory contributes a root, which is what makes
  // the lookup work when `process.resourcesPath` is absent.
  assert.ok(candidates.some(c => c === path.join('Q:\\Somewhere\\DeepSeek Harness', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')))
})

test('candidate paths are deduplicated', () => {
  // A host, its parent, and the Electron app commonly share one install root;
  // probing the same file repeatedly would be wasted work.
  const candidates = koffiCandidates({ resourcesPath: 'R:\\res', execPath: 'R:\\res\\app.exe', moduleDir: 'M:\\lib', ancestorDirs: [] })
  assert.equal(new Set(candidates).size, candidates.length)
})

test('resolveKoffiPath picks the first existing candidate and reports absence', () => {
  const env = { resourcesPath: 'R:\\res', execPath: 'R:\\e.exe', moduleDir: 'M:\\lib', ancestorDirs: [] }
  const all = koffiCandidates(env)
  const picked = resolveKoffiPath(env, candidate => candidate === all[1])
  assert.equal(picked, all[1])
  assert.equal(resolveKoffiPath(env, () => false), undefined)
})

test('a throwing existence check is treated as absent, not fatal', () => {
  const env = { resourcesPath: 'R:\\res', execPath: '', moduleDir: 'M:\\lib', ancestorDirs: [] }
  assert.equal(resolveKoffiPath(env, () => { throw new Error('EACCES') }), undefined)
})

// --- window selection safety -------------------------------------------------
// These cover the failure the smoke test caught on real hardware: a naive walk
// reaches explorer.exe, which owns many visible windows, and flashing one would
// flash a stranger's window.

/** A seat reporting windows per pid. */
const seatWith = (byPid) => ({
  flashwInfoSize: FLASHWINFO_SIZE_X64,
  asHandle: v => BigInt(v ?? 0),
  flash: () => true,
  foreground: () => 0n,
  windowsOf: pid => byPid[pid] ?? [],
  visibleWindowsOf: pids => pids.flatMap(p => byPid[p] ?? []),
  setLastError: () => {},
  lastError: () => 0,
})

test('the window is selected from the application, not from the shell', () => {
  // node -> powershell -> DSH(main, owns the window) -> explorer(owns 13).
  const win32 = seatWith({
    1: [], 2: [], 30: [655594n], 31: [592418n, 66926n],
  })
  const names = { 1: 'node.exe', 2: 'powershell.exe', 30: 'deepseek harness.exe', 31: 'explorer.exe' }
  const hwnd = resolveOwnWindow({ win32, pids: [1, 2, 30, 31], processName: p => names[p] })
  assert.equal(String(hwnd), '655594', 'the DSH window is chosen, never explorer\'s')
})

test('leading launcher processes are skipped so the walk can reach DSH', () => {
  // The chain from a plugin Host always starts with the tool processes that
  // launched it; stopping at the first of them would never find the window.
  const win32 = seatWith({ 5: [], 6: [], 7: [111n] })
  const names = { 5: 'node.exe', 6: 'pwsh.exe', 7: 'deepseek harness.exe' }
  const hwnd = resolveOwnWindow({ win32, pids: [5, 6, 7], processName: p => names[p] })
  assert.equal(String(hwnd), '111')
})

test('the walk stops at the shell boundary', () => {
  // A window above explorer.exe must never be selected.
  const win32 = seatWith({ 1: [], 9: [42n], 10: [99n] })
  const names = { 1: 'node.exe', 9: 'explorer.exe', 10: 'winlogon.exe' }
  assert.equal(resolveOwnWindow({ win32, pids: [1, 9, 10], processName: p => names[p] }), undefined)
})

test('an unreadable process name refuses to flash rather than guessing', () => {
  const win32 = seatWith({ 1: [], 2: [777n] })
  const names = { 1: 'node.exe' } // pid 2 has no readable name
  assert.equal(resolveOwnWindow({ win32, pids: [1, 2], processName: p => names[p] }), undefined)
})

test('no application ancestor means no flash', () => {
  const win32 = seatWith({ 1: [], 2: [] })
  const names = { 1: 'node.exe', 2: 'powershell.exe' }
  assert.equal(resolveOwnWindow({ win32, pids: [1, 2], processName: p => names[p] }), undefined)
})

test('an application ancestor with no window yields no flash', () => {
  const win32 = seatWith({ 1: [], 2: [] })
  const names = { 1: 'node.exe', 2: 'deepseek harness.exe' }
  assert.equal(resolveOwnWindow({ win32, pids: [1, 2], processName: p => names[p] }), undefined)
})

test('a flat-only seat still resolves through the application filter', () => {
  // A seat without `windowsOf` exercises the documented fallback path.
  const win32 = {
    flashwInfoSize: FLASHWINFO_SIZE_X64,
    asHandle: v => BigInt(v ?? 0),
    flash: () => true,
    foreground: () => 0n,
    visibleWindowsOf: pids => (pids.includes(30) ? [555n] : []),
    setLastError: () => {},
    lastError: () => 0,
  }
  const names = { 1: 'node.exe', 30: 'deepseek harness.exe', 31: 'explorer.exe' }
  const hwnd = resolveOwnWindow({ win32, pids: [1, 30, 31], processName: p => names[p] })
  assert.equal(String(hwnd), '555')
})

test('resolveKoffiPath checks direct resourcesPath roots lazily without invoking ancestorDirs', () => {
  let ancestorCalled = 0
  const expected = path.join('R:\\res', 'app.asar.unpacked', 'dsh', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')
  const picked = resolveKoffiPath(
    {
      resourcesPath: 'R:\\res',
      execPath: 'R:\\e.exe',
      moduleDir: 'M:\\lib',
      ancestorDirs: () => {
        ancestorCalled++
        return ['Q:\\Ancestor']
      },
    },
    candidate => candidate === expected,
  )
  assert.equal(picked, expected)
  assert.equal(ancestorCalled, 0, 'ancestorDirs must not run when resourcesPath already has koffi.node')
})

test('readProcessTableWin32 skips OpenProcess by default and decodes execPath only when includeExecPath is true', () => {
  const closed = []
  let openProcessCalls = 0
  let queryImageCalls = 0
  const rows = [
    { pid: 4, parentPid: 0, name: 'System' },
    { pid: 1200, parentPid: 800, name: 'DeepSeek Harness.exe', execPath: 'D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe' },
    { pid: 2400, parentPid: 1200, name: 'node.exe', execPath: 'D:\\Apps\\DeepSeek Harness\\resources\\node.exe' },
  ]
  let cursor = 0
  const writeEntry = (buf, row) => {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    assert.equal(view.getUint32(0, true), 568, 'x64 PROCESSENTRY32W dwSize is 568')
    view.setUint32(8, row.pid, true)
    view.setUint32(32, row.parentPid, true)
    buf.write(`${row.name}\0`, 44, 'utf16le')
  }
  const fakeKoffi = {
    load(dll) {
      assert.equal(dll, 'kernel32.dll')
      return {
        func(sig) {
          if (sig.includes('CreateToolhelp32Snapshot')) return () => 9001
          if (sig.includes('Process32FirstW')) return (_snap, buf) => { writeEntry(buf, rows[0]); cursor = 1; return 1 }
          if (sig.includes('Process32NextW')) {
            return (_snap, buf) => {
              if (cursor >= rows.length) return 0
              writeEntry(buf, rows[cursor++])
              return 1
            }
          }
          if (sig.includes('OpenProcess')) return (_access, _inherit, pid) => { openProcessCalls += 1; return pid + 50_000 }
          if (sig.includes('QueryFullProcessImageNameW')) {
            return (hProc, _flags, pathBuf, sizeBuf) => {
              queryImageCalls += 1
              const row = rows.find(r => r.pid === hProc - 50_000)
              if (!row?.execPath) return 0
              for (let i = 0; i < row.execPath.length; i++) pathBuf[i] = row.execPath.charCodeAt(i)
              sizeBuf[0] = row.execPath.length
              return 1
            }
          }
          if (sig.includes('CloseHandle')) return (h) => { closed.push(h); return 1 }
          throw new Error(`unexpected sig: ${sig}`)
        },
      }
    },
  }

  // Default fast path: zero OpenProcess / QueryFullProcessImageNameW calls
  const fastTable = readProcessTableWin32(fakeKoffi, 'x64')
  assert.equal(fastTable.size, 3)
  assert.equal(openProcessCalls, 0, 'default readProcessTableWin32 must not call OpenProcess')
  assert.equal(queryImageCalls, 0, 'default readProcessTableWin32 must not call QueryFullProcessImageNameW')
  assert.deepEqual(fastTable.get(1200), {
    pid: 1200,
    parentPid: 800,
    name: 'deepseek harness.exe',
    execPath: undefined,
  })
  assert.equal(fastTable.get(2400)?.parentPid, 1200)
  assert.deepEqual(closed, [9001], 'only the snapshot handle is opened and closed by default')

  // Opt-in includeExecPath: true still queries and closes every process handle
  closed.length = 0
  const fullTable = readProcessTableWin32(fakeKoffi, 'x64', { includeExecPath: true })
  assert.equal(fullTable.size, 3)
  assert.equal(openProcessCalls, 2)
  assert.deepEqual(fullTable.get(1200), {
    pid: 1200,
    parentPid: 800,
    name: 'deepseek harness.exe',
    execPath: 'D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe',
  })
  assert.deepEqual(closed, [51200, 52400, 9001], 'both process handles and the snapshot handle are closed')
})

test('TaskbarFlasher.dispose clears processTableCache', () => {
  resetProcessTableCache()
  let reads = 0
  const read = () => {
    reads += 1
    return new Map([[1, { pid: 1, parentPid: 0, name: 'node.exe' }]])
  }
  processTable({ read, now: () => 1000, ttlMs: 30_000 })
  assert.equal(reads, 1)

  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: () => {},
    loadWin32: () => fakeWin32().seat,
    resolveWindow: () => 1n,
  })
  flasher.dispose()

  // Cache was cleared by dispose(), so the next read re-populates it even within TTL.
  processTable({ read, now: () => 2000, ttlMs: 30_000 })
  assert.equal(reads, 2, 'dispose() must invalidate processTableCache')
  resetProcessTableCache()
})

test('close-to-tray window recreation re-resolves hwnd once when IsWindow returns 0', () => {
  const warnings = []
  const flashedHwnds = []
  const alive = new Set(['100'])
  let currentHwnd = 100n
  let resolveCount = 0
  let foregroundHwnd = 999n

  const seat = {
    flashwInfoSize: FLASHWINFO_SIZE_X64,
    asHandle: v => BigInt(v ?? 0),
    isWindow: hwnd => (alive.has(String(hwnd)) ? 1 : 0),
    flash: (hwnd, flags) => { flashedHwnds.push({ hwnd: String(hwnd), flags }); return 1 },
    foreground: () => foregroundHwnd,
    visibleWindowsOf: () => [currentHwnd],
    setLastError: () => {},
    lastError: () => 0,
  }

  const flasher = new TaskbarFlasher({
    platform: 'win32',
    warn: m => warnings.push(m),
    loadWin32: () => seat,
    resolveWindow: () => { resolveCount++; return currentHwnd },
  })

  assert.equal(flasher.start(), true)
  assert.equal(flasher.hwnd, 100n)
  assert.equal(resolveCount, 1)

  // Simulate close-to-tray destroying 100n and reopening a new BrowserWindow 200n.
  alive.delete('100')
  alive.add('200')
  currentHwnd = 200n
  foregroundHwnd = 200n

  assert.equal(flasher.isForeground(), true, 're-resolves 200n and recognizes foreground')
  assert.equal(flasher.hwnd, 200n)
  assert.equal(resolveCount, 2)

  foregroundHwnd = 777n
  assert.equal(flasher.stop(), true)
  assert.equal(flasher.start(), true, 'flashes the recreated window without failing')
  assert.equal(warnings.length, 0)
  assert.equal(flashedHwnds.at(-1)?.hwnd, '200')
})
