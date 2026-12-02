import { useCallback, useEffect, useState } from 'react';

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

export const loadMermaidChunk = createChunkLoader('./client.mermaid.js', chunk => {
  const valid = typeof chunk?.MermaidBlock === 'function' && typeof chunk.mermaidCss === 'string';
  if (valid) loadedMermaidModule = chunk;
  return valid;
});

export const loadFlowChunk = createChunkLoader('./client.flow.js', chunk =>
  typeof chunk?.FlowDiagramBlock === 'function' && typeof chunk.flowDiagramCss === 'string');

export function disposeLoadedMermaidFrame() {
  loadedMermaidModule?.disposeMermaidFrame?.();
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
