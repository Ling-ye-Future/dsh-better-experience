import { useEffect, useRef, useSyncExternalStore } from 'react';

export const previewChunkNames = Object.freeze({
  markdown: 'client.markdown.js',
  math: 'client.math.js',
  mermaid: 'client.mermaid.js',
  flow: 'client.flow.js',
});

const accepts = {
  markdown: chunk => typeof chunk?.Markdown === 'function' && typeof chunk.createSharedRehypeHighlight === 'function',
  math: chunk => typeof chunk?.rehypeKatex === 'function' && typeof chunk.mathCss === 'string',
  mermaid: chunk => typeof chunk?.MermaidBlock === 'function' && typeof chunk.mermaidCss === 'string',
  flow: chunk => typeof chunk?.FlowDiagramBlock === 'function' && typeof chunk.flowDiagramCss === 'string',
};

export function createChunkLoader(path, acceptsChunk, load) {
  let pending;
  let cached;
  const loader = () => {
    if (!pending) {
      pending = Promise.resolve().then(() => {
        if (typeof load !== 'function') throw new Error(`Chunk loader unavailable: ${path}`);
        return load(path);
      }).then(async chunk => {
        if (chunk && Object.hasOwn(chunk, 'suitePreviewBridgeVersion')) {
          if (chunk.suitePreviewBridgeVersion !== 1 || typeof chunk.load !== 'function') {
            throw new Error(`Unsupported suite preview bridge for ${path}: ${chunk.suitePreviewBridgeVersion}`);
          }
          chunk = await chunk.load();
        }
        if (!acceptsChunk(chunk)) throw new Error(`Invalid preview chunk: ${path}`);
        cached = chunk;
        return chunk;
      }).catch(error => {
        pending = undefined;
        throw error;
      });
    }
    return pending;
  };
  loader.getCached = () => {
    if (cached !== undefined) return cached;
    const syncChunk = typeof load?.getSync === 'function' ? load.getSync(path) : undefined;
    if (syncChunk !== undefined && acceptsChunk(syncChunk)) {
      cached = syncChunk;
      return cached;
    }
    return undefined;
  };
  return loader;
}

export function createPreviewChunkLoaders(load) {
  return Object.fromEntries(Object.entries(previewChunkNames).map(([kind, fileName]) => [
    kind, createChunkLoader(`./${fileName}`, accepts[kind], load),
  ]));
}

export function createLazyChunkStore(load) {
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
    if (!active || reqVersion !== version || contentKey !== key) return;
    inflightKey = undefined;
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
