/**
 * dsh-notice — Electron desktop client half.
 *
 * Registers a real Cordis client plugin through the DSH module loader. Each
 * apply() call owns an independent EventSource/Notification lifecycle so a
 * plugin reload can cleanly mount again.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-better-notice',
  factory: () => {
    const NOTICE_PATH = '/dsh-notice/events'
    const active = new Set()

    const isDesktopClient = () => {
      try {
        return window.location?.protocol === 'dsh-app:'
          && window.location?.hostname === 'app'
          && globalThis.dshDesktop !== null
          && typeof globalThis.dshDesktop === 'object'
          && globalThis.dshDesktop.protocolVersion === 1
      } catch {
        return false
      }
    }

    const apply = (ctx) => {
      const warned = new Set()
      const notifications = new Set()
      let source
      let disposed = false
      let listeningForFocus = false

      const warnOnce = (key, message) => {
        if (warned.has(key)) return
        warned.add(key)
        try { console.warn(`[dsh-notice] ${message}`) } catch { /* best effort */ }
      }

      const show = (payload) => {
        if (disposed) return
        // Electron may keep document.hasFocus() true while its window is
        // minimized. Suppress only when the page is both visible and focused.
        const visible = (document.visibilityState ?? 'visible') === 'visible'
        if (visible && document.hasFocus()) return
        let notification
        try {
          notification = new Notification(payload.title || 'DSH 通知', {
            body: payload.body || '',
            silent: false,
          })
        } catch (error) {
          warnOnce('notify', `系统通知不可用：${error?.message ?? String(error)}`)
          return
        }
        if (notification === undefined) return
        notifications.add(notification)
        notification.onclose = () => { notifications.delete(notification) }
        notification.onclick = () => {
          try { window.focus() } catch { /* best effort only */ }
        }
      }

      const closeNotificationsIfRead = () => {
        if (disposed) return
        const visible = (document.visibilityState ?? 'visible') === 'visible'
        if (!visible || !document.hasFocus()) return
        for (const notification of [...notifications]) {
          notifications.delete(notification)
          try { notification.close() } catch { /* already closed */ }
        }
      }

      const resolveStreamUrl = () => {
        try {
          const clean = NOTICE_PATH.replace(/^\/+/, '')
          const href = window.location?.href
          if (typeof href === 'string' && href !== '' && typeof URL === 'function') {
            if (href.startsWith('dsh-app:')) {
              return new URL(clean, href).href
            }
            return new URL(`/${clean}`, href).href
          }
        } catch { /* fall back to relative path */ }
        return NOTICE_PATH
      }

      const connect = () => {
        if (disposed) return
        try {
          source = new EventSource(resolveStreamUrl(), { withCredentials: true })
        } catch (error) {
          warnOnce('stream', `无法连接通知端点：${error?.message ?? String(error)}`)
          return
        }
        source.addEventListener('notice', (event) => {
          let payload
          try { payload = JSON.parse(event.data) } catch { return }
          show(payload)
        })
        source.addEventListener('error', () => {
          warnOnce('stream', '通知端点连接中断，正在自动重连')
        })
      }

      const teardown = () => {
        if (disposed) return
        disposed = true
        if (listeningForFocus) {
          try { window.removeEventListener('focus', closeNotificationsIfRead) } catch { /* best effort */ }
          try { document.removeEventListener('visibilitychange', closeNotificationsIfRead) } catch { /* best effort */ }
          listeningForFocus = false
        }
        try { source?.close() } catch { /* already closed */ }
        source = undefined
        for (const notification of [...notifications]) {
          notifications.delete(notification)
          try { notification.close() } catch { /* already closed */ }
        }
        active.delete(teardown)
      }
      active.add(teardown)

      const start = () => {
        if (typeof Notification === 'undefined') {
          warnOnce('api', '当前环境不提供 Notification API，通知已禁用')
        } else if (isDesktopClient()) {
          connect()
          try {
            window.addEventListener('focus', closeNotificationsIfRead)
            document.addEventListener('visibilitychange', closeNotificationsIfRead)
            listeningForFocus = true
          } catch (error) {
            warnOnce('focus-listener', `无法监听窗口焦点：${error?.message ?? String(error)}`)
          }
        }
        return teardown
      }

      try {
        if (typeof ctx?.effect === 'function') {
          ctx.effect(start, 'dsh-notice: notification stream')
          return teardown
        }
      } catch (error) {
        warnOnce('mount', `在客户端上下文中挂载失败：${error?.message ?? String(error)}`)
      }
      return start()
    }

    const dispose = () => {
      for (const teardown of [...active]) teardown()
    }

    return { apply, dispose }
  },
})
