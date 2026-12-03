export class LiveSseHub {
  constructor() {
    /** sessionId -> Set<res> */
    this.clientsBySession = new Map();
  }

  hasSubscribers(sessionId) {
    const exact = sessionId ? this.clientsBySession.get(sessionId) : null;
    if (exact && exact.size > 0) return true;
    const wild = this.clientsBySession.get('*');
    return Boolean(wild && wild.size > 0);
  }

  subscribe(sessionId, res) {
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

  publish(sessionId, event) {
    if (!this.hasSubscribers(sessionId)) return;
    const frame = `data: ${JSON.stringify({ sessionId, ...event })}\n\n`;
    const keys = sessionId && sessionId !== '*' ? [sessionId, '*'] : ['*'];
    for (const key of keys) {
      const set = this.clientsBySession.get(key);
      if (!set || set.size === 0) continue;
      for (const res of [...set]) {
        try {
          res.write(frame);
        } catch {
          set.delete(res);
        }
      }
      if (set.size === 0) {
        this.clientsBySession.delete(key);
      }
    }
  }

  closeAll() {
    for (const set of this.clientsBySession.values()) {
      for (const res of set) {
        try { res.end(); } catch { /* ignore */ }
      }
    }
    this.clientsBySession.clear();
  }
}
