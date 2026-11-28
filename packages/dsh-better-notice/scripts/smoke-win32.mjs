#!/usr/bin/env node
/**
 * Windows smoke test for the taskbar flash path.
 *
 * Safety-first by design: it flashes ONLY a window owned by the DSH process
 * tree that this script is running inside. It resolves the window exactly the
 * way the plugin does (ancestor pids -> visible top-level window owned by one of
 * them) and refuses to run at all when no such window exists.
 *
 * It therefore has a controlled outcome when run outside DSH: it reports SKIP
 * and exits 0 rather than guessing at a window. It never flashes a stranger's
 * window, and every flash it does start is stopped again in the same run.
 *
 * Exit codes: 0 pass or skip, 1 a real failure of the flash API contract.
 */
import { loadWin32, resolveOwnWindow, ancestorPids, FLASHW_ALL, FLASHW_TIMERNOFG, FLASHWINFO_SIZE_X64 } from '../lib/win32-flash.js'

const line = (label, value) => console.log(`${label.padEnd(28)} ${value}`)

if (process.platform !== 'win32') {
  console.log(`SKIP: 平台为 ${process.platform}，Win32 冒烟测试不适用`)
  process.exit(0)
}

const failures = []
const expect = (name, condition, detail) => {
  if (condition) line(`ok  ${name}`, '')
  else {
    console.error(`FAIL ${name}${detail ? `  (${detail})` : ''}`)
    failures.push(name)
  }
}

console.log('dsh-notice Win32 smoke test\n')
line('platform', process.platform)
line('this pid', process.pid)

// 1. The native binding loads from the DSH runtime layout.
let win32
try {
  win32 = loadWin32()
  line('koffi binding', 'loaded')
} catch (error) {
  console.error(`\nSKIP: 无法加载 koffi native binding（${error.message}）`)
  console.error('这通常意味着本机没有 DSH 桌面客户端分发的 koffi；插件在该环境下会降级为仅系统通知。')
  process.exit(0)
}

// 2. The ABI size is the x64 contract the plugin depends on.
expect('FLASHWINFO size is 32', win32.flashwInfoSize === FLASHWINFO_SIZE_X64, `actual ${win32.flashwInfoSize}`)

// 3. A window owned by this process tree is discoverable.
const chain = ancestorPids()
line('ancestor pids', chain.join(' -> '))
const hwnd = resolveOwnWindow({ win32, pids: chain })
if (hwnd === undefined) {
  console.log('\nSKIP: 当前进程树没有可见的顶层窗口（不是在 DSH 桌面客户端内运行）。')
  console.log('未对任何窗口执行闪烁，这是预期且安全的结果。')
  process.exit(0)
}
line('resolved hwnd', String(hwnd))

// 4. Start / stop, checking GetLastError each time.
win32.setLastError(0)
win32.flash(hwnd, FLASHW_ALL | FLASHW_TIMERNOFG)
const startError = win32.lastError()
expect('start leaves GetLastError = 0', startError === 0, `GetLastError=${startError}`)

// Stop immediately: the taskbar must not be left flashing by a test.
win32.setLastError(0)
win32.flash(hwnd, 0)
const stopError = win32.lastError()
expect('stop leaves GetLastError = 0', stopError === 0, `GetLastError=${stopError}`)

if (failures.length > 0) {
  console.error(`\nWin32 smoke test FAILED (${failures.length}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nWin32 smoke test passed: FLASHWINFO size, start, and stop all verified.')
