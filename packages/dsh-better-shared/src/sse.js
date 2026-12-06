/**
 * Shared Server-Sent Events (SSE) hub with unified cleanup, unref'd heartbeats,
 * dead-socket detection, and bounded subscriber capacity.
 */

const DEFAULT_HEADERS = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
});

function detachListener(emitter, event, fn) {
  if (!emitter || typeof fn !== 'function') return;
  if (typeof emitter.off === 'function') {
    emitter.off(event, fn);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, fn);
  }
}

export function createSseHub({
  heartbeatMs = 15_000,
  maxClients = 128,
  heartbeatFrame = ': keepalive\n\n',
} = {}) {
  /** @type {Map<string, Set<{ key: string, res: any, cleanup: () => void }>>} */
  const clientsBySession = new Map();
  /** @type {Set<{ key: string, res: any, cleanup: () => void }>} */
  const allEntries = new Set();

  function hasSubscribers(sessionId = '*') {
    const exact = sessionId ? clientsBySession.get(sessionId) : null;
    if (exact && exact.size > 0) return true;
    const wild = clientsBySession.get('*');
    return Boolean(wild && wild.size > 0);
  }

  /**
   * @param {string} sessionId
   * @param {any} res
   * @param {{ onCleanup?: () => void }} [options]
   */
  function subscribe(sessionId, res, { onCleanup } = {}) {
    if (maxClients > 0 && allEntries.size >= maxClients) {
      const oldest = allEntries.values().next().value;
      if (oldest) oldest.cleanup();
    }

    const key = sessionId || '*';
    let set = clientsBySession.get(key);
    if (!set) {
      set = new Set();
      clientsBySession.set(key, set);
    }

    let cleaned = false;
    const entry = {
      key,
      res,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        set.delete(entry);
        if (set.size === 0) clientsBySession.delete(key);
        allEntries.delete(entry);
        if (typeof onCleanup === 'function') {
          try {
            onCleanup();
          } catch {
            // Cleanup callbacks must not prevent teardown.
          }
        }
      },
    };

    set.add(entry);
    allEntries.add(entry);
    return entry.cleanup;
  }

  /**
   * @param {any} req
   * @param {any} res
   * @param {{ sessionId?: string, heartbeatMs?: number, headers?: Record<string, string>, initialFrames?: string | string[], onClose?: () => void }} [options]
   */
  function attach(req, res, {
    sessionId = '*',
    heartbeatMs: localHeartbeatMs = heartbeatMs,
    headers,
    initialFrames = [],
    onClose,
  } = {}) {
    res.writeHead(200, headers ? { ...DEFAULT_HEADERS, ...headers } : { ...DEFAULT_HEADERS });
    res.flushHeaders?.();

    let timer = null;
    let detach = () => {
      // Placeholder until subscribe returns the real idempotent cleanup.
    };

    const onCleanup = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      detachListener(req, 'close', detach);
      detachListener(res, 'close', detach);
      detachListener(res, 'error', detach);
      if (typeof onClose === 'function') {
        onClose();
      }
    };

    detach = subscribe(sessionId, res, { onCleanup });

    req?.on?.('close', detach);
    res?.on?.('close', detach);
    res?.on?.('error', detach);

    if (localHeartbeatMs > 0) {
      timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          detach();
          return;
        }
        try {
          res.write(heartbeatFrame);
        } catch {
          detach();
        }
      }, localHeartbeatMs);
      timer.unref?.();
    }

    const frames = Array.isArray(initialFrames) ? initialFrames : [initialFrames];
    for (const frame of frames) {
      if (typeof frame !== 'string' || !frame) continue;
      if (res.writableEnded || res.destroyed) {
        detach();
        return detach;
      }
      try {
        res.write(frame);
      } catch {
        detach();
        return detach;
      }
    }

    return detach;
  }

  function publishFrame(sessionId, frame) {
    if (!hasSubscribers(sessionId) || typeof frame !== 'string' || !frame) return;
    const keys = sessionId && sessionId !== '*' ? [sessionId, '*'] : ['*'];
    for (const key of keys) {
      const set = clientsBySession.get(key);
      if (!set || set.size === 0) continue;
      for (const entry of [...set]) {
        if (entry.res?.writableEnded || entry.res?.destroyed) {
          entry.cleanup();
          continue;
        }
        try {
          entry.res.write(frame);
        } catch {
          entry.cleanup();
        }
      }
    }
  }

  function publish(sessionId, event) {
    if (!hasSubscribers(sessionId)) return;
    const frame = `data: ${JSON.stringify({ sessionId, ...event })}\n\n`;
    publishFrame(sessionId, frame);
  }

  function publishNamed(sessionId, eventName, data) {
    if (!hasSubscribers(sessionId)) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    publishFrame(sessionId, frame);
  }

  function closeAll() {
    for (const entry of [...allEntries]) {
      const res = entry.res;
      entry.cleanup();
      try {
        if (res && !res.writableEnded) res.end();
      } catch {
        // Ignore stream teardown errors during shutdown.
      }
    }
    clientsBySession.clear();
    allEntries.clear();
  }

  return {
    hasSubscribers,
    subscribe,
    attach,
    publishFrame,
    publish,
    publishNamed,
    closeAll,
    size: () => allEntries.size,
  };
}
