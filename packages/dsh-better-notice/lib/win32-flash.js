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
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `FLASHW_ALL` — flash both the caption and the taskbar button. */
export const FLASHW_ALL = 0x00000003
/** `FLASHW_TIMERNOFG` — keep flashing until the window comes to the foreground. */
export const FLASHW_TIMERNOFG = 0x0000000c
/** Expected `FLASHWINFO` size on a 64-bit build; asserted before first use. */
export const FLASHWINFO_SIZE_X64 = 32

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
  const resourcesPath = env.resourcesPath ?? process.resourcesPath
  const execPath = env.execPath ?? process.execPath
  const moduleDir = env.moduleDir ?? dirname(fileURLToPath(import.meta.url))
  const roots = []
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    roots.push(join(resourcesPath, 'app.asar.unpacked', 'dsh', 'node_modules'))
    roots.push(join(resourcesPath, 'app', 'node_modules'))
  }
  if (typeof execPath === 'string' && execPath !== '') {
    roots.push(join(dirname(execPath), 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
  }
  // The ancestors' own directories: the Host runs under the desktop client, so
  // the Electron executable that started it names the install location even
  // when `process.resourcesPath` is absent (a plain Node host, a smoke script,
  // or a stripped runtime). This is what keeps the lookup drive-agnostic.
  const ancestorDirs = env.ancestorDirs ?? defaultAncestorDirs()
  for (const dir of ancestorDirs) {
    roots.push(join(dir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
    roots.push(join(dir, 'app.asar.unpacked', 'dsh', 'node_modules'))
  }
  // A checkout serving the plugin locally keeps the binding under its own tree.
  roots.push(join(moduleDir, '..', 'node_modules'))
  roots.push(join(moduleDir, '..', '..', 'node_modules'))

  const rel = [
    join('@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'),
    join('koffi', 'build', 'koffi', 'koffi.node'),
  ]
  const out = []
  const seen = new Set()
  for (const root of roots) {
    for (const r of rel) {
      const candidate = join(root, r)
      // Several roots collapse to the same directory (this process, its parent,
      // and the Electron host can share one install); probing it once is enough.
      if (seen.has(candidate)) continue
      seen.add(candidate)
      out.push(candidate)
    }
  }
  return out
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
 * Resolve the koffi binding path, preferring an existing candidate.
 * @param env - injectable process facts.
 * @param exists - injectable existence check.
 * @returns the first existing candidate, or undefined when none exists.
 */
export function resolveKoffiPath(env = {}, exists = existsSync) {
  for (const candidate of koffiCandidates(env)) {
    try {
      if (exists(candidate)) return candidate
    } catch { /* an unreadable candidate is simply not a candidate */ }
  }
  return undefined
}

/**
 * Walk the parent-process chain from this process.
 *
 * The whole chain is read in ONE CIM query rather than one per process:
 * spawning a PowerShell process costs hundreds of milliseconds, so a per-pid
 * walk would take seconds on a hot path. The walk is bounded because a damaged
 * chain must not loop.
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
 * One query answers parent pids, image names, and executable paths for every
 * process, which is what keeps window resolution off the per-pid PowerShell
 * path. The snapshot is cached briefly: a notification burst must not re-query
 * the table for every event, while a long-running Host still notices a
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
  const read = options.read ?? defaultReadProcessTable
  let table
  try {
    table = read()
  } catch {
    table = new Map()
  }
  processTableCache = { at: now(), table }
  return table
}

/** Cached process snapshot; module-scoped so every seat shares one query. */
let processTableCache

/** Read the whole process table in one CIM query. */
function defaultReadProcessTable() {
  const out = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    // One row per process: pid, parent pid, name, executable path. `-Depth 1`
    // keeps the JSON flat.
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress -Depth 1',
  ], { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })

  const trimmed = out.trim()
  if (trimmed === '') return new Map()
  const parsed = JSON.parse(trimmed)
  // ConvertTo-Json emits a bare object for a single row and an array otherwise.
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
  if (table.size === 0) throw new Error('empty process table')
  return table
}

/** Clear the cached process snapshot (used by tests). */
export function resetProcessTableCache() {
  processTableCache = undefined
}

/** Read one process's parent pid from the cached table. */
function defaultReadParent(pid) {
  return processTable().get(pid)?.parentPid
}

/**
 * The flashing seat. Construction is silent; the first real use loads koffi and
 * resolves the window, and any failure is reported exactly once.
 */
export class TaskbarFlasher {
  #platform
  #warn
  #resolveWindow
  #loadWin32
  #loaded
  #hwnd
  #activated = false
  #failed = false
  #stopped = true

  /**
   * @param options - injectable seams for tests.
   * @param options.platform - platform id; anything but 'win32' disables flashing.
   * @param options.warn - one-shot warning sink.
   * @param options.resolveWindow - returns the HWND to flash, or undefined.
   * @param options.loadWin32 - returns the loaded Win32 seat, or throws.
   */
  constructor(options = {}) {
    this.#platform = options.platform ?? process.platform
    this.#warn = options.warn ?? (() => {})
    // Reuse the seat loaded by #ensure. Calling resolveOwnWindow() without it
    // would load koffi again and re-register the named FLASHWINFO type, which
    // koffi rejects with "Duplicate type name" in the real Host process.
    this.#resolveWindow = options.resolveWindow ?? (win32 => resolveOwnWindow({ win32 }))
    this.#loadWin32 = options.loadWin32 ?? (() => loadWin32())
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
      // Resolve first: the window handle is discovered by `#ensure`, so it is
      // not available until this runs.
      const win32 = this.#ensure()
      if (win32 === undefined) return false
      const own = this.#hwnd
      if (own === undefined) return false
      return win32.foreground() === win32.asHandle(own)
    } catch {
      return false
    }
  }

  /** Report a failure once and disable flashing for the rest of the process. */
  #fail(reason) {
    if (this.#failed) return
    this.#failed = true
    this.#warn(`[dsh-notice] 任务栏闪烁已禁用：${reason}`)
  }

  /**
   * Resolve the window and the Win32 functions. Resolved once; a host that
   * cannot flash does not retry the expensive lookup on every notification.
   * @returns the Win32 seat, or undefined when flashing is unavailable.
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
    let hwnd
    try {
      hwnd = this.#resolveWindow(win32)
    } catch (error) {
      this.#fail(`查找 DSH 窗口失败（${error?.message ?? String(error)}）`)
      return undefined
    }
    if (hwnd === undefined) {
      this.#fail('未找到当前 DSH 进程拥有的可见顶层窗口')
      return undefined
    }
    this.#hwnd = hwnd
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
    try {
      // dwFlags = 0 with a `FLASHWINFO` naming the window stops that window's
      // flashing; this is the documented stop form.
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
  }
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

  const FLASHWINFO = koffi.struct('FLASHWINFO', {
    cbSize: 'uint32',
    hwnd: 'void *',
    dwFlags: 'uint32',
    uCount: 'uint32',
    dwTimeout: 'uint32',
  })
  // A wrong size means the ABI assumption is broken; flashing is not attempted.
  if (FLASHWINFO.size !== FLASHWINFO_SIZE_X64) {
    throw new Error(`FLASHWINFO 大小异常：期望 ${FLASHWINFO_SIZE_X64}，实际 ${FLASHWINFO.size}`)
  }

  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const FlashWindowEx = user32.func('int FlashWindowEx(FLASHWINFO *pfwi)')
  const GetForegroundWindow = user32.func('void *GetForegroundWindow()')
  const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void *hWnd, _Out_ uint32 *lpdwProcessId)')
  const IsWindowVisible = user32.func('int IsWindowVisible(void *hWnd)')
  const WNDENUMPROC = koffi.proto('int WNDENUMPROC(void *hWnd, intptr_t lParam)')
  const EnumWindows = user32.func('int EnumWindows(WNDENUMPROC *lpEnumFunc, intptr_t lParam)')
  const SetLastError = kernel32.func('void SetLastError(uint32 dwErrCode)')
  const GetLastError = kernel32.func('uint32 GetLastError()')

  /** Normalize a window handle. koffi returns pointers as BigInt on x64. */
  const asHandle = value => (typeof value === 'bigint' ? value : BigInt(value ?? 0))

  const flash = (hwnd, flags) => {
    // The record is passed as a plain object and koffi marshals it from the
    // declared struct type. An explicit `alloc` + `encode` was measured against
    // this binding (koffi 3.1.1) and fails with ERROR_INVALID_PARAMETER (87),
    // because the pointer is then indirection the API does not expect; the
    // direct form leaves GetLastError at 0. The return value is the window's
    // PREVIOUS flash state, not a success flag, so it is deliberately ignored.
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
    const callback = koffi.register((hwnd) => {
      try {
        const owner = new Uint32Array(1)
        GetWindowThreadProcessId(hwnd, owner)
        if (wanted.has(owner[0]) && IsWindowVisible(hwnd) !== 0) out.push(hwnd)
      } catch { /* skip a window that cannot be inspected */ }
      return 1
    }, koffi.pointer(WNDENUMPROC))
    try {
      EnumWindows(callback, 0)
    } finally {
      // Always unregister: a live callback would keep the native trampoline.
      koffi.unregister(callback)
    }
    return out
  }

  return {
    asHandle,
    flash,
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

/**
 * Processes whose windows must never be flashed, split by what they mean for
 * the walk up the parent chain.
 *
 * The chain from a plugin's Host reaches the DSH application and then leaves it
 * again: below it are the tool processes that launched this run (a shell, an
 * agent's node process), above it is the shell that launched DSH itself
 * (`explorer.exe`). Those two ends need opposite treatment:
 *
 *   - a leading launch/agent process is SKIPPED, because the DSH window lives
 *     further up the chain and skipping is what lets the walk reach it;
 *   - the shell/OS boundary STOPS the walk, because everything above it belongs
 *     to another program, and `explorer.exe` owns many visible windows that
 *     must never be flashed.
 *
 * Names are consulted only to classify a candidate's owner; the window itself is
 * still required to belong to the ancestor chain.
 */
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
 *
 * Used only to classify a candidate window's owner, never to select a window.
 * Answers from the shared process snapshot, so classifying a whole ancestor
 * chain costs one query rather than one process per pid.
 * @param pid - the process to name.
 * @returns the lowercased image name.
 */
function processNameOf(pid) {
  return processTable().get(pid)?.name
}

/**
 * Resolve the DSH window this Host should flash.
 *
 * The chain is read nearest-first. Leading launch/agent processes are skipped,
 * the first process that is neither a launcher nor a shell boundary is taken as
 * the application, and the walk stops at the shell boundary. The chosen window
 * is the first visible top-level window owned by an application ancestor.
 * @param options - injectable chain/limits.
 * @returns the HWND, or undefined when this process tree owns no usable window.
 */
export function resolveOwnWindow(options = {}) {
  const win32 = options.win32 ?? loadWin32(options)
  const pids = options.pids ?? ancestorPids(options)
  const nameOf = options.processName ?? processNameOf

  const owned = []
  for (const pid of pids) {
    let name
    try { name = nameOf(pid) } catch { name = undefined }
    // An unreadable name cannot be attributed to this application, so the walk
    // stops rather than risking a window belonging to someone else.
    if (name === undefined) break
    if (SHELL_PROCESSES.has(name)) break
    if (LAUNCH_PROCESSES.has(name)) continue
    for (const hwnd of win32.windowsOf?.(pid) ?? []) owned.push(hwnd)
  }
  if (owned.length > 0) return owned[0]

  // A seat that only reports a flat list still gets the application ancestors.
  const application = []
  for (const pid of pids) {
    let name
    try { name = nameOf(pid) } catch { name = undefined }
    if (name === undefined || SHELL_PROCESSES.has(name)) break
    if (!LAUNCH_PROCESSES.has(name)) application.push(pid)
  }
  if (application.length === 0) return undefined
  const flat = win32.visibleWindowsOf(application)
  return flat.length === 0 ? undefined : flat[0]
}
