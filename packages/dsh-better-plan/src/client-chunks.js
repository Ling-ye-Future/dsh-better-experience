import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

// Optional renderer chunks shared by the plan document and the Chat fence layers,
// so both surfaces load one renderer instead of shipping parallel copies.

export function createChunkLoader(path, accepts) {
  let pending;
  return () => {
    if (!pending) {
      pending = Promise.resolve().then(() => {
        // Captured in the module banner before esbuild transforms require.
        if (typeof __dshLoadChunk !== 'function') throw new Error('Chunk loader unavailable: ' + path);
        return __dshLoadChunk(path);
      }).then(chunk => {
        if (!accepts(chunk)) throw new Error('Invalid preview chunk: ' + path);
        return chunk;
      }).catch(error => {
        pending = undefined;
        throw error;
      });
    }
    return pending;
  };
}

let loadedMermaidModule;

export const loadMathChunk = createChunkLoader('./client.math.js', chunk =>
  typeof chunk?.rehypeKatex === 'function' && typeof chunk.mathCss === 'string');

const loadMermaidChunkRaw = createChunkLoader('./client.mermaid.js', chunk =>
  typeof chunk?.MermaidBlock === 'function' && typeof chunk.mermaidCss === 'string');

export const loadMermaidChunk = () => loadMermaidChunkRaw().then((chunk) => {
  loadedMermaidModule = chunk;
  return chunk;
});

export const loadFlowChunk = createChunkLoader('./client.flow.js', chunk =>
  typeof chunk?.FlowDiagramBlock === 'function' && typeof chunk.flowDiagramCss === 'string');

export function disposeLoadedMermaidFrame() {
  const mod = loadedMermaidModule;
  loadedMermaidModule = undefined;
  mod?.disposeMermaidFrame?.();
}

function createLazyChunkStore(load) {
  let contentKey;
  let visible = false;
  let requestedKey;
  let resolved;
  let inflightKey;
  let demandCount = 0;
  let version = 0;
  let active = true;
  const listeners = new Set();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const settle = (key, reqVersion, chunk) => {
    if (inflightKey === key) inflightKey = undefined;
    if (!active || reqVersion !== version || contentKey !== key) return;
    resolved = { key, chunk };
    notify();
  };

  const isDemandActive = () => requestedKey === contentKey || demandCount > 0;

  const triggerIfNeeded = () => {
    if (!active || !visible || !isDemandActive()) return;
    if (resolved?.key === contentKey || inflightKey === contentKey) return;
    const key = contentKey;
    const reqVersion = ++version;
    inflightKey = key;
    const onResolve = loaded => settle(key, reqVersion, loaded);
    const onReject = () => settle(key, reqVersion, false);
    load().then(onResolve, onReject);
  };

  return {
    prepare(nextKey, nextVisible) {
      if (contentKey !== nextKey) {
        contentKey = nextKey;
        inflightKey = undefined;
        version += 1;
      }
      visible = Boolean(nextVisible);
    },
    activate() {
      active = true;
      triggerIfNeeded();
    },
    commit() {
      if (demandCount > 0) requestedKey = contentKey;
      triggerIfNeeded();
    },
    retain() {
      demandCount += 1;
      requestedKey = contentKey;
      triggerIfNeeded();
      return () => {
        demandCount = Math.max(0, demandCount - 1);
      };
    },
    getSnapshot() {
      return isDemandActive() && resolved?.key === contentKey ? resolved.chunk : undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      active = false;
      inflightKey = undefined;
      version += 1;
    },
  };
}

export function useLazyChunkStore(sourceKey, visible, load) {
  const storeRef = useRef(null);
  if (!storeRef.current || storeRef.current.load !== load) {
    storeRef.current = { load, store: createLazyChunkStore(load) };
  }
  const { store } = storeRef.current;
  store.prepare(sourceKey, visible);

  useEffect(() => {
    store.activate();
    return () => store.dispose();
  }, [store]);

  useEffect(() => {
    store.commit();
  }, [store, sourceKey, visible]);

  return store;
}

export function useSubscribedChunk(store) {
  const chunk = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => store.retain(), [store]);
  return chunk;
}

/**
 * Request one optional chunk on demand.
 * The plan document keeps demand after the renderer replaces its source
 * elements but not for new content; a caller that always wants the chunk
 * passes a constant source key.
 */
export function useLazyChunk(sourceKey, visible, load) {
  const [requestedKey, setRequestedKey] = useState();
  const [resolved, setResolved] = useState();
  const request = useCallback(() => setRequestedKey(sourceKey), [sourceKey]);
  const needed = requestedKey === sourceKey;
  useEffect(() => {
    if (!visible || !needed) return undefined;
    let cancelled = false;
    load().then(
      loaded => { if (!cancelled) setResolved({ sourceKey, chunk: loaded }); },
      () => { if (!cancelled) setResolved({ sourceKey, chunk: false }); },
    );
    return () => { cancelled = true; };
  }, [visible, needed, load, sourceKey]);
  return [needed && resolved?.sourceKey === sourceKey ? resolved.chunk : undefined, request];
}
