import { useCallback, useEffect, useState } from 'react';
import { createChunkLoader as createLoader, createPreviewChunkLoaders } from '@local/dsh-better-shared/chunk-loader';
export { useLazyChunkStore, useSubscribedChunk } from '@local/dsh-better-shared/chunk-loader';

const loadLocalChunk = typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined;

export function createChunkLoader(path, accepts) {
  return createLoader(path, accepts, loadLocalChunk);
}

// The preview and Chat fences request the same renderers on demand.
export const { math: loadMathChunk, mermaid: loadMermaidChunk, flow: loadFlowChunk } = createPreviewChunkLoaders(loadLocalChunk);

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
