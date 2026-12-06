import { createSseHub } from '@local/dsh-better-shared/sse';

export class LiveSseHub {
  constructor(options = {}) {
    this._hub = createSseHub({
      heartbeatMs: 15_000,
      heartbeatFrame: ': heartbeat\n\n',
      ...options,
    });
    /** sessionId -> Set<res> (synchronized with shared hub lifecycle) */
    this.clientsBySession = new Map();
  }

  #trackClient(sessionId, res) {
    const key = sessionId || '*';
    let set = this.clientsBySession.get(key);
    if (!set) {
      set = new Set();
      this.clientsBySession.set(key, set);
    }
    set.add(res);
    return () => {
      set.delete(res);
      if (set.size === 0) this.clientsBySession.delete(key);
    };
  }

  hasSubscribers(sessionId) {
    return this._hub.hasSubscribers(sessionId);
  }

  subscribe(sessionId, res, { onCleanup } = {}) {
    const untrack = this.#trackClient(sessionId, res);
    return this._hub.subscribe(sessionId, res, {
      onCleanup: () => {
        untrack();
        onCleanup?.();
      },
    });
  }

  attach(req, res, options = {}) {
    const sessionId = options.sessionId || '*';
    const untrack = this.#trackClient(sessionId, res);
    return this._hub.attach(req, res, {
      ...options,
      sessionId,
      onClose: () => {
        untrack();
        options.onClose?.();
      },
    });
  }

  publish(sessionId, event) {
    return this._hub.publish(sessionId, event);
  }

  publishFrame(sessionId, frame) {
    return this._hub.publishFrame(sessionId, frame);
  }

  publishNamed(sessionId, eventName, data) {
    return this._hub.publishNamed(sessionId, eventName, data);
  }

  size() {
    return this._hub.size();
  }

  closeAll() {
    this._hub.closeAll();
    this.clientsBySession.clear();
  }
}
