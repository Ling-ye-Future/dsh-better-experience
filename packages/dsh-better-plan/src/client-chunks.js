import { useCallback, useEffect, useState } from 'react';
import { createChunkLoader as createLoader, createPreviewChunkLoaders } from '@local/dsh-better-shared/chunk-loader';
export { useLazyChunkStore, useSubscribedChunk } from '@local/dsh-better-shared/chunk-loader';

const loadLocalChunk = typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined;

export function createChunkLoader(path, accepts) {
  return createLoader(path, accepts, loadLocalChunk);
}

// The preview and Chat fences request the same renderers on demand.
export const {
  markdown: loadMarkdownChunk,
  math: loadMathChunk,
  mermaid: loadMermaidChunk,
  flow: loadFlowChunk,
} = createPreviewChunkLoaders(loadLocalChunk);

export const loadPanelChunk = createLoader(
  './client.panel.js',
  chunk => typeof chunk?.PlanBodySlot === 'function' && typeof chunk?.PlanTitleSlot === 'function',
  loadLocalChunk,
);

/**
 * Request one optional chunk on demand.
 * Reads any already-resolved chunk synchronously via `load.getCached()` so
 * subsequent documents render in a single pass with zero double-parse.
 */
export function useLazyChunk(sourceKey, visible, load, eager = false) {
  const cachedNow = typeof load?.getCached === 'function' ? load.getCached() : undefined;
  const [requestedKey, setRequestedKey] = useState();
  const [resolved, setResolved] = useState();
  const request = useCallback(() => setRequestedKey(sourceKey), [sourceKey]);
  const needed = eager || requestedKey === sourceKey;
  useEffect(() => {
    if (!visible || !needed || cachedNow !== undefined) return undefined;
    let cancelled = false;
    load().then(
      loaded => { if (!cancelled) setResolved({ sourceKey, chunk: loaded }); },
      () => { if (!cancelled) setResolved({ sourceKey, chunk: false }); },
    );
    return () => { cancelled = true; };
  }, [visible, needed, load, sourceKey, cachedNow]);
  if (needed && cachedNow !== undefined) {
    return [cachedNow, request];
  }
  return [needed && resolved?.sourceKey === sourceKey ? resolved.chunk : undefined, request];
}
