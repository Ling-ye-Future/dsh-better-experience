import { memo, useEffect, useState } from 'react';
import { getSessionLatexStore, loadLatexChunk } from './sync-bus.js';

export const LazyWorkbenchMount = memo(function LazyWorkbenchMount(props: Record<string, any>) {
  const [ChunkComp, setChunkComp] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadLatexChunk<{ LatexStudioWorkbench: any }>('workbench', props.betterSidebar)
      .then((mod) => {
        if (!cancelled && mod?.LatexStudioWorkbench) setChunkComp(() => mod.LatexStudioWorkbench);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { cancelled = true; };
  }, [props.betterSidebar]);

  if (error) return <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-err)' }}>{error}</div>;
  if (!ChunkComp) {
    return (
      <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-muted)' }}>
        {props.t?.('tabTitle') ?? 'Loading LaTeX Workshop...'}
      </div>
    );
  }
  return <ChunkComp {...props} />;
});

export const LazyTexEditorMount = memo(function LazyTexEditorMount(props: Record<string, any>) {
  const [ChunkComp, setChunkComp] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadLatexChunk<{ LatexCodeEditor: any }>('editor', props.betterSidebar)
      .then((mod) => {
        if (!cancelled && mod?.LatexCodeEditor) setChunkComp(() => mod.LatexCodeEditor);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { cancelled = true; };
  }, [props.betterSidebar]);

  if (error) return <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-err)' }}>{error}</div>;
  if (!ChunkComp) {
    return (
      <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-muted)' }}>
        {props.t?.('editorLoading') ?? 'Loading LaTeX IDE Editor...'}
      </div>
    );
  }
  return <ChunkComp {...props} store={getSessionLatexStore(props.betterSidebar, props.scope)} />;
});

export const LazyPdfViewerMount = memo(function LazyPdfViewerMount(props: Record<string, any>) {
  const [ChunkComp, setChunkComp] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadLatexChunk<{ LatexPdfViewer: any }>('pdf', props.betterSidebar)
      .then((mod) => {
        if (!cancelled && mod?.LatexPdfViewer) setChunkComp(() => mod.LatexPdfViewer);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { cancelled = true; };
  }, [props.betterSidebar]);

  if (error) return <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-err)' }}>{error}</div>;
  if (!ChunkComp) {
    return (
      <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-muted)' }}>
        {props.t?.('pdfLoading') ?? 'Loading PDF...'}
      </div>
    );
  }
  return <ChunkComp {...props} store={getSessionLatexStore(props.betterSidebar, props.scope)} />;
});
