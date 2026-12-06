/**
 * Taskbar flashing through the DSH-bundled koffi native binding.
 *
 * The Host runs as a child of the Electron main process, and the taskbar button
 * belongs to a window owned by that main process — not by this process. So the
 * window is resolved by walking the parent chain from this process upward and
 * asking Win32 which of those processes owns a visible top-level window.
 *
 * Window identity is taken from the owning PROCESS, never from a window class
 * or title: other applications (browsers, QQ, cloud drives, editors) also use
 * the Electron/Chromium window class, so a class-or-title match would flash a
 * stranger's window. This is why the ancestor-pid requirement is not optional.
 *
 * Every failure mode degrades the same way: report once, disable flashing, and
 * let system notifications continue. Flashing is a nicety; the notification is
 * the feature.
 *
 * @module dsh-notice/win32-flash
 */

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `FLASHW_ALL` — flash both the caption and the taskbar button. */
export const FLASHW_ALL = 0x00000003
/** `FLASHW_TIMERNOFG` — keep flashing until the window comes to the foreground. */
export const FLASHW_TIMERNOFG = 0x0000000c
/** Expected `FLASHWINFO` size on a 64-bit build; asserted before first use. */
export const FLASHWINFO_SIZE_X64 = 32

const TH32CS_SNAPPROCESS = 0x00000002
const PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000
const MAX_PATH_WCHARS = 260
const PROCESSENTRY32W_SIZE_64 = 568
const PROCESSENTRY32W_SIZE_32 = 556

let cachedKoffi
const win32TypesByKoffi = new WeakMap()
const toolhelpApiByKoffi = new WeakMap()

/**
 * Lazily yield candidate koffi.node paths, probing direct runtime roots
 * (`process.resourcesPath`, `process.execPath`, local `node_modules`) BEFORE
 * evaluating `ancestorDirs` / `processTable()`.
 * @param env - environment/process facts; injectable for tests.
 */
function* iterKoffiCandidates(env = {}) {
  const resourcesPath = env.resourcesPath ?? process.resourcesPath
  const execPath = env.execPath ?? process.execPath
  const moduleDir = env.moduleDir ?? dirname(fileURLToPath(import.meta.url))
  const arch = env.arch ?? process.arch
  const rel = arch === 'arm64'
    ? [
        join('@koromix', 'koffi-win32-arm64', 'win32_arm64', 'koffi.node'),
        join('@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'),
        join('koffi', 'build', 'koffi', 'koffi.node'),
      ]
    : [
        join('@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'),
        join('@koromix', 'koffi-win32-arm64', 'win32_arm64', 'koffi.node'),
        join('koffi', 'build', 'koffi', 'koffi.node'),
      ]
  const seen = new Set()
  const emitRoot = function* (root) {
    for (const r of rel) {
      const candidate = join(root, r)
      // Several roots collapse to the same directory (this process, its parent,
      // and the Electron host can share one install); probing it once is enough.
      if (seen.has(candidate)) continue
      seen.add(candidate)
      yield candidate
    }
  }

  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    yield* emitRoot(join(resourcesPath, 'app.asar.unpacked', 'dsh', 'node_modules'))
    yield* emitRoot(join(resourcesPath, 'app', 'node_modules'))
  }
  if (typeof execPath === 'string' && execPath !== '') {
    yield* emitRoot(join(dirname(execPath), 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
  }
  if (env.ancestorDirs === undefined && typeof moduleDir === 'string' && moduleDir !== '') {
    yield* emitRoot(join(moduleDir, '..', 'node_modules'))
    yield* emitRoot(join(moduleDir, '..', '..', 'node_modules'))
  }

  // Evaluated lazily only if none of the direct runtime roots above matched.
  const ancestorDirs = typeof env.ancestorDirs === 'function'
    ? env.ancestorDirs()
    : (env.ancestorDirs ?? defaultAncestorDirs())
  for (const dir of ancestorDirs) {
    yield* emitRoot(join(dir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
    yield* emitRoot(join(dir, 'app.asar.unpacked', 'dsh', 'node_modules'))
  }

  if (typeof moduleDir === 'string' && moduleDir !== '') {
    yield* emitRoot(join(moduleDir, '..', 'node_modules'))
    yield* emitRoot(join(moduleDir, '..', '..', 'node_modules'))
  }
}

/**
 * Candidate locations of the koffi binding, derived from runtime paths.
 *
 * Nothing is hardcoded to a drive letter: the list is built from
 * `process.resourcesPath` (Electron), this module's own location, and the
 * Node module paths, so a DSH installed anywhere resolves its own copy.
 * @param env - environment/process facts; injectable for tests.
 * @returns candidate absolute paths, most likely first.
 */
export function koffiCandidates(env = {}) {
  return [...iterKoffiCandidates(env)]
}

/** Directories of the ancestor processes, best-effort and never fatal. */
function defaultAncestorDirs() {
  if (process.platform !== 'win32') return []
  const dirs = []
  try {
    const table = processTable()
    for (const pid of ancestorPids()) {
      const path = table.get(pid)?.execPath
      if (path !== undefined) dirs.push(dirname(path))
    }
  } catch { /* an unreadable chain simply contributes no roots */ }
  return dirs
}

/**
 * Resolve the koffi binding path, checking `exists` lazily per candidate root
 * before falling back to `ancestorDirs` / `processTable`.
 * @param env - injectable process facts.
 * @param exists - injectable existence check.
 * @returns the first existing candidate, or undefined when none exists.
 */
export function resolveKoffiPath(env = {}, exists = existsSync) {
  for (const candidate of iterKoffiCandidates(env)) {
    try {
      if (exists(candidate)) return candidate
    } catch { /* an unreadable candidate is simply not a candidate */ }
  }
  return undefined
}

/**
 * Walk the parent-process chain from this process.
 *
 * The whole chain is answered from one process snapshot rather than one query
 * per process. The walk is bounded because a damaged chain must not loop.
 * @param options - start pid, depth bound, and an injectable reader.
 * @returns pids from this process upward, nearest first.
 */
export function ancestorPids(options = {}) {
  const start = options.startPid ?? process.pid
  const maxDepth = options.maxDepth ?? 8
  const readParent = options.readParent ?? defaultReadParent
  const chain = []
  let current = start
  for (let i = 0; i < maxDepth; i++) {
    if (!Number.isSafeInteger(current) || current <= 0) break
    if (chain.includes(current)) break
    chain.push(current)
    let next
    try { next = readParent(current) } catch { break }
    if (!Number.isSafeInteger(next) || next <= 0 || next === current) break
    current = next
  }
  return chain
}

/**
 * Read the process table once and index it by pid.
 *
 * One snapshot answers parent pids, image names, and executable paths for every
 * process. The snapshot is cached briefly: a notification burst must not
 * re-query the table for every event, while a long-running Host still notices a
 * restarted client.
 * @param options - injectable snapshot reader and cache window.
 * @returns a map of pid to process facts.
 */
export function processTable(options = {}) {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? 30_000
  if (processTableCache !== undefined && now() - processTableCache.at < ttlMs) {
    return processTableCache.table
  }
  const usingDefaultReader = options.read === undefined
  const read = options.read ?? defaultReadProcessTable
  let table
  try {
    table = read()
  } catch {
    table = new Map()
  }
  if (!usingDefaultReader || table.size > 0) {
    processTableCache = { at: now(), table }
  }
  return table
}

/** Cached process snapshot; module-scoped so every seat shares one query. */
let processTableCache
let psRefreshInflight = null
let psRefreshChild = null

function getToolhelpApi(koffi) {
  let api = toolhelpApiByKoffi.get(koffi)
  if (api !== undefined) return api
  const kernel32 = koffi.load('kernel32.dll')
  api = {
    CreateToolhelp32Snapshot: kernel32.func('intptr_t CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)'),
    Process32FirstW: kernel32.func('int Process32FirstW(intptr_t hSnapshot, _Inout_ uint8 *lppe)'),
    Process32NextW: kernel32.func('int Process32NextW(intptr_t hSnapshot, _Inout_ uint8 *lppe)'),
    OpenProcess: kernel32.func('intptr_t OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)'),
    QueryFullProcessImageNameW: kernel32.func('int QueryFullProcessImageNameW(intptr_t hProcess, uint32 dwFlags, _Out_ uint16 *lpExeName, _Inout_ uint32 *lpdwSize)'),
    CloseHandle: kernel32.func('int CloseHandle(intptr_t hObject)'),
  }
  toolhelpApiByKoffi.set(koffi, api)
  return api
}

/**
 * Read the process table in-process via Win32 `CreateToolhelp32Snapshot` +
 * `Process32FirstW` / `Process32NextW` (`<0.5ms`, zero child-process spawn).
 *
 * Skips per-process `OpenProcess` + `QueryFullProcessImageNameW` + `CloseHandle`
 * by default because `resolveOwnWindow` / `ancestorPids` / `processNameOf` only
 * need `pid`, `parentPid`, and `name` from `PROCESSENTRY32W`.
 * @param koffi - loaded koffi native binding.
 * @param arch - target pointer architecture (`x64`/`arm64` vs 32-bit).
 * @param options - optional `{ includeExecPath }` (default `false`).
 * @returns map of pid to `{ pid, parentPid, name, execPath }`.
 */
export function readProcessTableWin32(koffi, arch = process.arch, options = {}) {
  const includeExecPath = options?.includeExecPath === true
  const api = getToolhelpApi(koffi)
  const is64 = arch === 'x64' || arch === 'arm64'
  const entrySize = is64 ? PROCESSENTRY32W_SIZE_64 : PROCESSENTRY32W_SIZE_32
  const parentOffset = is64 ? 32 : 24
  const exeNameOffset = is64 ? 44 : 36

  const snapshot = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (snapshot === -1 || snapshot === -1n || snapshot === 0 || snapshot === 0n) {
    throw new Error('CreateToolhelp32Snapshot failed')
  }

  const entryBuf = Buffer.alloc(entrySize)
  const view = new DataView(entryBuf.buffer, entryBuf.byteOffset, entryBuf.byteLength)
  const pathBuf = includeExecPath ? new Uint16Array(1024) : null
  const pathLen = includeExecPath ? new Uint32Array(1) : null
  const table = new Map()

  try {
    view.setUint32(0, entrySize, true)
    let ok = api.Process32FirstW(snapshot, entryBuf)
    while (ok !== 0) {
      const pid = view.getUint32(8, true)
      if (Number.isSafeInteger(pid) && pid > 0) {
        const parentPid = view.getUint32(parentOffset, true)
        let nameEnd = 0
        while (nameEnd < MAX_PATH_WCHARS && view.getUint16(exeNameOffset + nameEnd * 2, true) !== 0) {
          nameEnd += 1
        }
        const name = nameEnd > 0
          ? entryBuf.toString('utf16le', exeNameOffset, exeNameOffset + nameEnd * 2).toLowerCase()
          : undefined

        let execPath
        if (includeExecPath && pid !== 4) {
          const hProc = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
          if (hProc !== 0 && hProc !== 0n && hProc !== -1 && hProc !== -1n) {
            try {
              pathLen[0] = pathBuf.length
              if (api.QueryFullProcessImageNameW(hProc, 0, pathBuf, pathLen) !== 0 && pathLen[0] > 0) {
                execPath = Buffer.from(pathBuf.buffer, pathBuf.byteOffset, pathLen[0] * 2).toString('utf16le')
              }
            } finally {
              api.CloseHandle(hProc)
            }
          }
        }

        table.set(pid, {
          pid,
          parentPid: Number.isSafeInteger(parentPid) ? parentPid : undefined,
          name,
          execPath,
        })
      }
      entryBuf.fill(0)
      view.setUint32(0, entrySize, true)
      ok = api.Process32NextW(snapshot, entryBuf)
    }
  } finally {
    api.CloseHandle(snapshot)
  }

  if (table.size === 0) throw new Error('empty process table')
  return table
}

function getOrLoadFastKoffi() {
  if (cachedKoffi !== undefined) return cachedKoffi
  // Pass `ancestorDirs: []` so fast lookup never recurses back into defaultAncestorDirs().
  const fastPath = resolveKoffiPath({ ancestorDirs: [] })
  if (fastPath === undefined) return undefined
  const req = createRequire(import.meta.url)
  cachedKoffi = req(fastPath)
  return cachedKoffi
}

function parsePowerShellProcessTable(out) {
  const trimmed = String(out ?? '').trim()
  if (trimmed === '') return new Map()
  const parsed = JSON.parse(trimmed)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const table = new Map()
  for (const row of rows) {
    const pid = Number(row?.ProcessId)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    table.set(pid, {
      pid,
      parentPid: Number.isSafeInteger(Number(row?.ParentProcessId)) ? Number(row.ParentProcessId) : undefined,
      name: typeof row?.Name === 'string' ? row.Name.toLowerCase() : undefined,
      execPath: typeof row?.ExecutablePath === 'string' && row.ExecutablePath !== '' ? row.ExecutablePath : undefined,
    })
  }
  return table
}

/**
 * Non-blocking PowerShell fallback when koffi / CreateToolhelp32Snapshot is unavailable.
 * Never blocks the Node.js event loop.
 */
export function readProcessTablePowerShellAsync() {
  if (psRefreshInflight !== null) return psRefreshInflight
  psRefreshInflight = new Promise((resolve) => {
    let child
    try {
      child = execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress -Depth 1',
      ], { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (psRefreshChild === child) psRefreshChild = null
        psRefreshInflight = null
        if (err) {
          resolve(new Map())
          return
        }
        try {
          const table = parsePowerShellProcessTable(stdout)
          if (table.size > 0) {
            processTableCache = { at: Date.now(), table }
          }
          resolve(table)
        } catch {
          resolve(new Map())
        }
      })
      psRefreshChild = child
      child.unref?.()
      child.stdout?.unref?.()
      child.stderr?.unref?.()
    } catch {
      psRefreshInflight = null
      resolve(new Map())
    }
  })
  return psRefreshInflight
}

/** Read the whole process table in-process via Win32 Toolhelp, with non-blocking PowerShell warm-up as last-resort fallback. */
function defaultReadProcessTable() {
  if (process.platform === 'win32') {
    try {
      const koffi = getOrLoadFastKoffi()
      if (koffi !== undefined) return readProcessTableWin32(koffi)
    } catch {
      // Fall back to non-blocking PowerShell warm-up only when CreateToolhelp32Snapshot / koffi is unavailable.
    }
    void readProcessTablePowerShellAsync()
  }
  return new Map()
}

/** Clear the cached process snapshot (used by tests and dispose). */
export function resetProcessTableCache() {
  processTableCache = undefined
  if (psRefreshChild !== null) {
    try { psRefreshChild.kill() } catch { /* already exited */ }
    psRefreshChild = null
  }
  psRefreshInflight = null
}

/** Read one process's parent pid from the cached table. */
function defaultReadParent(pid) {
  return processTable().get(pid)?.parentPid
}

function isWindowValid(win32, hwnd) {
  if (hwnd === undefined) return false
  if (typeof win32?.isWindow !== 'function') return true
  const status = win32.isWindow(hwnd)
  return status !== 0 && status !== false
}

const DEFAULT_WINDOW_RETRY_COOLDOWN_MS = 2000

/**
 * The flashing seat. Construction is silent; the first real use loads koffi and
 * resolves the window. Permanent platform/koffi failures disable flashing once,
 * while transient missing/hidden windows or cold-start process-table misses
 * retry after a bounded cooldown instead of locking out forever.
 */
export class TaskbarFlasher {
  #platform
  #warn
  #resolveWindow
  #loadWin32
  #now
  #retryCooldownMs
  #loaded
  #hwnd
  #activated = false
  #failed = false
  #stopped = true
  #nextResolveAt = 0
  #warnedMissingWindow = false

  /**
   * @param options - injectable seams for tests.
   * @param options.platform - platform id; anything but 'win32' disables flashing.
   * @param options.warn - warning sink.
   * @param options.resolveWindow - returns the HWND to flash, or undefined.
   * @param options.loadWin32 - returns the loaded Win32 seat, or throws.
   * @param options.now - clock function for retry cooldown (injectable for tests).
   * @param options.retryCooldownMs - cooldown between transient window lookup retries.
   */
  constructor(options = {}) {
    this.#platform = options.platform ?? process.platform
    this.#warn = options.warn ?? (() => {})
    this.#resolveWindow = options.resolveWindow ?? (win32 => resolveOwnWindow({ win32 }))
    this.#loadWin32 = options.loadWin32 ?? (() => loadWin32())
    this.#now = options.now ?? (() => Date.now())
    this.#retryCooldownMs = options.retryCooldownMs ?? DEFAULT_WINDOW_RETRY_COOLDOWN_MS
    this.#loaded = undefined
    this.#hwnd = undefined
  }

  /** Whether flashing is currently believed to work on this host. */
  get available() {
    return !this.#failed && this.#platform === 'win32'
  }

  /** The resolved window handle, when one was found. */
  get hwnd() {
    return this.#hwnd
  }

  /** Record a transient window miss with a retry cooldown (without permanent lockout). */
  #deferWindow(reason) {
    this.#hwnd = undefined
    this.#nextResolveAt = this.#now() + this.#retryCooldownMs
    if (!this.#warnedMissingWindow) {
      this.#warnedMissingWindow = true
      this.#warn(`[dsh-notice] 暂未找到可用 DSH 窗口，稍后将重试：${reason}`)
    }
  }

  /**
   * If `IsWindow(this.#hwnd) === 0` (e.g. close-to-tray destroyed and recreated
   * the main window) or no window has been resolved yet, re-resolve `#hwnd`
   * respecting the transient retry cooldown.
   */
  #ensureLiveWindow(win32) {
    if (isWindowValid(win32, this.#hwnd)) return true
    this.#activated = false
    this.#stopped = true
    if (this.#nextResolveAt > 0 && this.#now() < this.#nextResolveAt) {
      return false
    }
    let nextHwnd
    try {
      nextHwnd = this.#resolveWindow(win32)
    } catch (error) {
      this.#deferWindow(`查找 DSH 窗口失败（${error?.message ?? String(error)}）`)
      return false
    }
    if (nextHwnd === undefined || !isWindowValid(win32, nextHwnd)) {
      this.#deferWindow('未找到当前 DSH 进程拥有的可见顶层窗口')
      return false
    }
    this.#hwnd = nextHwnd
    this.#nextResolveAt = 0
    this.#warnedMissingWindow = false
    return true
  }

  /**
   * Whether DSH currently owns the foreground window.
   *
   * Deliberately independent of {@link start}: a host whose flashing is
   * disabled (no koffi, no window) must still be able to answer this, because
   * the answer also gates whether a notification is sent at all. A truthful
   * `false` on failure means the plugin notifies rather than staying silent,
   * which is the safe direction: the worst case is a notification the user did
   * not strictly need, not a missed one.
   * @returns true when the foreground window belongs to this process tree.
   */
  isForeground() {
    if (this.#platform !== 'win32') return false
    try {
      const win32 = this.#ensure()
      if (win32 === undefined) return false
      if (!this.#ensureLiveWindow(win32)) return false
      return win32.foreground() === win32.asHandle(this.#hwnd)
    } catch {
      return false
    }
  }

  /** Report a permanent failure once and disable flashing for the rest of the process. */
  #fail(reason) {
    if (this.#failed) return
    this.#failed = true
    this.#warn(`[dsh-notice] 任务栏闪烁已禁用：${reason}`)
  }

  /**
   * Load the Win32 binding once. Permanent platform or koffi load failures
   * latch `#failed = true`; window resolution is handled separately by
   * `#ensureLiveWindow` so transient misses can recover.
   * @returns the Win32 seat, or undefined when flashing is permanently unavailable.
   */
  #ensure() {
    if (this.#failed) return undefined
    if (this.#loaded !== undefined) return this.#loaded
    if (this.#platform !== 'win32') {
      this.#fail(`平台 ${this.#platform} 不支持 Win32 任务栏闪烁`)
      return undefined
    }
    let win32
    try {
      win32 = this.#loadWin32()
    } catch (error) {
      this.#fail(`koffi/Win32 加载失败（${error?.message ?? String(error)}）`)
      return undefined
    }
    this.#loaded = win32
    return win32
  }

  /**
   * Start flashing the DSH taskbar button.
   * @returns true when flashing started.
   */
  start() {
    const win32 = this.#ensure()
    if (win32 === undefined) return false
    if (!this.#ensureLiveWindow(win32)) return false
    if (this.#activated) return true
    try {
      win32.setLastError(0)
      win32.flash(this.#hwnd, FLASHW_ALL | FLASHW_TIMERNOFG)
      const code = win32.lastError()
      if (code !== 0) {
        this.#fail(`FlashWindowEx 失败（GetLastError=${code}）`)
        return false
      }
      this.#activated = true
      this.#stopped = false
      return true
    } catch (error) {
      this.#fail(`FlashWindowEx 调用异常（${error?.message ?? String(error)}）`)
      return false
    }
  }

  /**
   * Stop flashing. Always attempted even when start failed, so a partial start
   * cannot leave a button flashing forever.
   * @returns true when the stop call was issued.
   */
  stop() {
    if (this.#stopped) return true
    const win32 = this.#loaded
    if (win32 === undefined) {
      this.#stopped = true
      return false
    }
    if (!isWindowValid(win32, this.#hwnd)) {
      this.#stopped = true
      this.#activated = false
      return true
    }
    try {
      win32.setLastError(0)
      win32.flash(this.#hwnd, 0)
      this.#stopped = true
      this.#activated = false
      return true
    } catch (error) {
      this.#stopped = true
      this.#activated = false
      this.#fail(`停止闪烁失败（${error?.message ?? String(error)}）`)
      return false
    }
  }

  /** Stop flashing and release the resolved window. */
  dispose() {
    try { this.stop() } catch { /* dispose never throws */ }
    this.#hwnd = undefined
    this.#loaded = undefined
    this.#activated = false
    this.#stopped = true
    this.#nextResolveAt = 0
    this.#warnedMissingWindow = false
    resetProcessTableCache()
  }
}

function getOrRegisterWin32Types(koffi) {
  let types = win32TypesByKoffi.get(koffi)
  if (types !== undefined) return types
  const FLASHWINFO = koffi.struct('FLASHWINFO', {
    cbSize: 'uint32',
    hwnd: 'void *',
    dwFlags: 'uint32',
    uCount: 'uint32',
    dwTimeout: 'uint32',
  })
  const WNDENUMPROC = koffi.proto('int WNDENUMPROC(void *hWnd, intptr_t lParam)')
  types = { FLASHWINFO, WNDENUMPROC }
  win32TypesByKoffi.set(koffi, types)
  return types
}

/**
 * Load the Win32 seat this module needs.
 *
 * Only the functions actually used are declared. `FlashWindowEx` is declared
 * with a `FLASHWINFO` pointer, and koffi marshals the record from the declared
 * struct type; the `FLASHWINFO.size` assertion makes that ABI assumption
 * explicit and refuses to flash when it does not hold.
 * @param options - injectable binding path and require function.
 * @returns the Win32 seat.
 * @throws when the binding is missing, fails to load, or the struct is the wrong size.
 */
export function loadWin32(options = {}) {
  const require = options.require ?? createRequire(import.meta.url)
  const path = options.path ?? resolveKoffiPath(options.env ?? {})
  if (path === undefined) throw new Error('未找到 DSH 内置的 koffi native binding')
  const koffi = require(path)
  if (typeof koffi?.struct !== 'function') throw new Error('koffi 模块缺少 struct API')
  cachedKoffi = koffi

  const { FLASHWINFO, WNDENUMPROC } = getOrRegisterWin32Types(koffi)
  if (FLASHWINFO.size !== FLASHWINFO_SIZE_X64) {
    throw new Error(`FLASHWINFO 大小异常：期望 ${FLASHWINFO_SIZE_X64}，实际 ${FLASHWINFO.size}`)
  }

  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const FlashWindowEx = user32.func('int FlashWindowEx(FLASHWINFO *pfwi)')
  const GetForegroundWindow = user32.func('void *GetForegroundWindow()')
  const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void *hWnd, _Out_ uint32 *lpdwProcessId)')
  const IsWindowVisible = user32.func('int IsWindowVisible(void *hWnd)')
  const IsWindow = user32.func('int IsWindow(void *hWnd)')
  const EnumWindows = user32.func('int EnumWindows(WNDENUMPROC *lpEnumFunc, intptr_t lParam)')
  const SetLastError = kernel32.func('void SetLastError(uint32 dwErrCode)')
  const GetLastError = kernel32.func('uint32 GetLastError()')

  /** Normalize a window handle. koffi returns pointers as BigInt on x64. */
  const asHandle = value => (typeof value === 'bigint' ? value : BigInt(value ?? 0))

  const flash = (hwnd, flags) => {
    return FlashWindowEx({
      cbSize: FLASHWINFO_SIZE_X64,
      hwnd,
      dwFlags: flags,
      uCount: 0,
      dwTimeout: 0,
    })
  }

  /** Enumerate visible top-level windows owned by any of `pids`. */
  const visibleWindowsOf = (pids) => {
    const wanted = new Set(pids)
    const out = []
    const pidBuf = new Uint32Array(1)
    const callback = koffi.register((hwnd) => {
      try {
        pidBuf[0] = 0
        GetWindowThreadProcessId(hwnd, pidBuf)
        if (wanted.has(pidBuf[0]) && IsWindowVisible(hwnd) !== 0) out.push(hwnd)
      } catch { /* skip a window that cannot be inspected */ }
      return 1
    }, koffi.pointer(WNDENUMPROC))
    try {
      EnumWindows(callback, 0)
    } finally {
      koffi.unregister(callback)
    }
    return out
  }

  return {
    asHandle,
    flash,
    isWindow: hwnd => IsWindow(hwnd),
    foreground: () => asHandle(GetForegroundWindow()),
    visibleWindowsOf,
    /** Visible top-level windows owned by exactly one pid. */
    windowsOf: pid => visibleWindowsOf([pid]),
    setLastError: code => SetLastError(code),
    lastError: () => GetLastError(),
    /** Exposed so the smoke script can assert the ABI size it actually loaded. */
    flashwInfoSize: FLASHWINFO.size,
  }
}

const LAUNCH_PROCESSES = new Set([
  'node.exe',
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'conhost.exe',
  'windowsterminal.exe',
  'wsl.exe',
  'bash.exe',
  'sh.exe',
  'python.exe',
  'pythonw.exe',
  'deno.exe',
  'bun.exe',
])

/** The desktop/OS boundary: crossing it means leaving this application. */
const SHELL_PROCESSES = new Set([
  'explorer.exe',
  'winlogon.exe',
  'csrss.exe',
  'wininit.exe',
  'services.exe',
  'lsass.exe',
  'smss.exe',
  'system',
  'system idle process',
  'registry',
  'memcompression',
  'svchost.exe',
  'sihost.exe',
  'taskhostw.exe',
  'dwm.exe',
  'startmenuexperiencehost.exe',
  'shellexperiencehost.exe',
  'searchhost.exe',
  'runtimebroker.exe',
  'textinputhost.exe',
  'applicationframehost.exe',
])

/**
 * Read one process's image name, or undefined when it cannot be read.
 * @param pid - the process to name.
 * @returns the lowercased image name.
 */
function processNameOf(pid) {
  return processTable().get(pid)?.name
}

/**
 * Resolve the DSH window this Host should flash.
 *
 * Single-pass walk nearest-first: leading launch/agent processes are skipped,
 * application ancestors are checked immediately via `windowsOf` (or collected
 * for a single `visibleWindowsOf` call when `windowsOf` is absent), and the
 * walk stops at the shell boundary or any unreadable process name.
 * @param options - injectable chain/limits.
 * @returns the HWND, or undefined when this process tree owns no usable window.
 */
export function resolveOwnWindow(options = {}) {
  const win32 = options.win32 ?? loadWin32(options)
  const pids = options.pids ?? ancestorPids(options)
  const nameOf = options.processName ?? processNameOf
  const hasWindowsOf = typeof win32.windowsOf === 'function'

  const application = []
  for (const pid of pids) {
    let name
    try { name = nameOf(pid) } catch { name = undefined }
    if (name === undefined || SHELL_PROCESSES.has(name)) break
    if (LAUNCH_PROCESSES.has(name)) continue
    if (hasWindowsOf) {
      const windows = win32.windowsOf(pid) ?? []
      if (windows.length > 0) return windows[0]
    } else {
      application.push(pid)
    }
  }
  if (hasWindowsOf || application.length === 0) return undefined
  const flat = win32.visibleWindowsOf(application)
  return flat.length === 0 ? undefined : flat[0]
}
