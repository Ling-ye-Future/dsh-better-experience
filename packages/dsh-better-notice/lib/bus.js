/**
 * Host -> client notification transport: one same-origin SSE endpoint and a
 * small bounded replay buffer.
 *
 * The Host never knows whether a browser is connected. It publishes each
 * notification into a ring buffer and, when a client is attached, writes it to
 * that client's stream. A client that reconnects with `Last-Event-ID` is
 * replayed the events it missed, so a notification raised while the desktop
 * window was reloading is not lost.
 *
 * Payloads are deliberately tiny and carry only `{id, kind, title, body,
 * sessionId|taskId, timestamp}` — never question text, answer text, or error
 * detail. The buffer is bounded by both count and age so a Host that runs for
 * days cannot accumulate one entry per notification forever.
 *
 * @module dsh-notice/bus
 */

/** Path the route is registered under. */
export const NOTICE_PATH = '/dsh-notice/events'

/** Default number of retained events available for replay. */
export const DEFAULT_BUFFER_SIZE = 64

/** Default retention window for replayed events. */
export const DEFAULT_BUFFER_TTL_MS = 10 * 60 * 1000

/** Default SSE keep-alive comment interval while clients are attached. */
export const DEFAULT_HEARTBEAT_MS = 25 * 1000

/** Default maximum concurrent SSE clients tracked by one NoticeHub. */
export const DEFAULT_MAX_CLIENTS = 128

/**
 * Serialize one notification as a single SSE frame.
 *
 * `timestamp` is normalized here so a publish path that omits it still emits a
 * well-formed frame. An event without an id cannot be acknowledged and is
 * therefore never written to the buffer by the caller.
 * @param event - the notification to serialize.
 * @returns the SSE frame text.
 */
export function formatEvent(event) {
  const payload = {
    id: event.id,
    kind: event.kind,
    title: event.title ?? '',
    body: event.body ?? '',
    ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
    ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
    timestamp: typeof event.timestamp === 'number' ? event.timestamp : Date.now(),
  }
  return `id: ${event.id}\nevent: notice\ndata: ${JSON.stringify(payload)}\n\n`
}

/**
 * The Hub owns the replay buffer and every attached response.
 *
 * Ownership matters for teardown: each attached client is tracked so plugin
 * dispose can end its stream. A dropped socket removes its own listener, so a
 * window closed without a formal disconnect does not leak a handler.
 */
export class NoticeHub {
  #buffer = []
  #clients = new Map()
  #seq = 0
  #now
  #bufferSize
  #ttlMs
  #heartbeatMs
  #maxClients
  #heartbeatTimer = undefined
  #disposed = false

  constructor(options = {}) {
    this.#now = options.now ?? (() => Date.now())
    this.#bufferSize = options.bufferSize ?? DEFAULT_BUFFER_SIZE
    this.#ttlMs = options.ttlMs ?? DEFAULT_BUFFER_TTL_MS
    this.#heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    this.#maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS
  }

  /** Start or stop the periodic SSE keep-alive comment timer to match attached clients. */
  #syncHeartbeat() {
    if (this.#disposed || this.#clients.size === 0 || !(this.#heartbeatMs > 0)) {
      if (this.#heartbeatTimer !== undefined) {
        clearInterval(this.#heartbeatTimer)
        this.#heartbeatTimer = undefined
      }
      return
    }
    if (this.#heartbeatTimer !== undefined) return
    this.#heartbeatTimer = setInterval(() => {
      for (const [client, cleanup] of [...this.#clients]) {
        if (client.writableEnded || client.destroyed) {
          cleanup()
          continue
        }
        try {
          client.write(': heartbeat\n\n')
        } catch {
          cleanup()
        }
      }
      if (this.#clients.size === 0) this.#syncHeartbeat()
    }, this.#heartbeatMs)
    this.#heartbeatTimer.unref?.()
  }

  /** Number of attached clients (used by tests and diagnostics). */
  get clientCount() {
    return this.#clients.size
  }

  /** Retained events available for replay, oldest first. */
  get buffered() {
    return [...this.#buffer]
  }

  /** Drop retained events older than the TTL. */
  #sweep() {
    const cutoff = this.#now() - this.#ttlMs
    this.#buffer = this.#buffer.filter(entry => entry.timestamp >= cutoff)
    if (this.#buffer.length > this.#bufferSize) {
      this.#buffer = this.#buffer.slice(-this.#bufferSize)
    }
  }

  /**
   * Publish one notification to the buffer and every attached client.
   * @param event - the notification fields; `id`/`timestamp` are assigned here.
   * @returns the stored event, including its assigned id.
   */
  publish(event) {
    if (this.#disposed) return undefined
    const stored = {
      id: `${++this.#seq}`,
      kind: event.kind,
      title: event.title ?? '',
      body: event.body ?? '',
      ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
      ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
      timestamp: this.#now(),
    }
    this.#buffer.push(stored)
    this.#sweep()
    const frame = formatEvent(stored)
    for (const [client, cleanup] of [...this.#clients]) {
      if (client.writableEnded || client.destroyed) {
        cleanup()
        continue
      }
      try {
        client.write(frame)
      } catch {
        // Unified cleanup removes listeners, drops from #clients, and stops idle timers.
        cleanup()
      }
    }
    if (this.#clients.size === 0) this.#syncHeartbeat()
    return stored
  }

  /**
   * Attach one streaming response, replaying everything after `lastEventId`.
   *
   * The response is registered before the first byte is written so a publish
   * racing this call cannot interleave a frame ahead of the replayed set.
   * @param res - the HTTP response to stream into.
   * @param lastEventId - the last id the client acknowledges, if any.
   * @returns a disposer that detaches and checks whether the client was attached.
   */
  attach(res, lastEventId) {
    if (this.#disposed) {
      res.writeHead(503).end()
      return () => false
    }
    while (this.#maxClients > 0 && this.#clients.size >= this.#maxClients) {
      const oldest = this.#clients.entries().next().value
      if (!oldest) break
      const [oldRes, oldCleanup] = oldest
      oldCleanup()
      try { oldRes.end?.() } catch { /* already gone */ }
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Defensive: the webserver already excludes text/event-stream from gzip.
      'x-accel-buffering': 'no',
    })
    let released = false
    const cleanup = () => {
      if (released) return
      released = true
      this.#clients.delete(res)
      if (typeof res.off === 'function') {
        res.off('close', cleanup)
        res.off('error', cleanup)
      } else if (typeof res.removeListener === 'function') {
        res.removeListener('close', cleanup)
        res.removeListener('error', cleanup)
      }
      this.#syncHeartbeat()
    }
    this.#clients.set(res, cleanup)
    res.on?.('close', cleanup)
    res.on?.('error', cleanup)
    this.#syncHeartbeat()
    // Retry hint, then anything the client missed.
    try {
      res.write('retry: 3000\n\n')
      const rawLastEventId = String(lastEventId ?? '').trim()
      const since = rawLastEventId === '' ? undefined : Number(rawLastEventId)
      // A connection without an acknowledged event id is a fresh subscription:
      // old notifications were already seen (or belong to a previous renderer)
      // and must not be replayed. Browser-managed reconnects send Last-Event-ID
      // automatically, so only those explicit acknowledgements receive missed
      // buffered events.
      if (Number.isSafeInteger(since) && since >= 0) {
        for (const entry of this.#buffer) {
          if (Number.parseInt(entry.id, 10) > since) res.write(formatEvent(entry))
        }
      }
    } catch {
      cleanup()
      return () => false
    }
    return () => {
      cleanup()
      return true
    }
  }

  /** End every attached stream and release the buffer. Idempotent. */
  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer)
      this.#heartbeatTimer = undefined
    }
    for (const [client, cleanup] of [...this.#clients]) {
      cleanup()
      try { client.end() } catch { /* already gone */ }
    }
    this.#clients.clear()
    this.#buffer = []
  }
}

/**
 * Read the `Last-Event-ID` a reconnecting client sent.
 *
 * The header is the documented mechanism and EventSource sends it
 * automatically; `?lastEventId=` is accepted as a fallback for a client that
 * cannot set headers.
 * @param req - the HTTP request.
 * @returns the id, or undefined when the client sent none.
 */
export function readLastEventId(req) {
  const header = req?.headers?.['last-event-id']
  if (typeof header === 'string' && header !== '') return header
  try {
    const value = new URL(req.url ?? '/', 'http://x').searchParams.get('lastEventId')
    return value === null ? undefined : value
  } catch {
    return undefined
  }
}
