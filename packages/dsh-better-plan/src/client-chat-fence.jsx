import { useEffect, useMemo } from 'react';
import { ensureStyles } from '@local/dsh-better-shared/client';
import { buildDiagramLabels } from './ui-preview-labels.js';
import { loadFlowChunk, loadPanelChunk, useLazyChunk } from './client-chunks.js';

export const UI_PREVIEW_FENCE_SLOT = 'conversation.chat.markdown.fence';
export const UI_PREVIEW_FENCE_KEY = 'ui-preview';
export const FLOW_DIAGRAM_FENCE_KEY = 'flow-diagram';
export const UI_PREVIEW_FENCE_LAYER_ID = '@local/dsh-better-plan/chat-fence/ui-preview';
export const FLOW_DIAGRAM_FENCE_LAYER_ID = '@local/dsh-better-plan/chat-fence/flow-diagram';
export const UI_PREVIEW_STYLE_ID = 'dsh-better-plan-ui-preview';
export const FLOW_STYLE_ID = 'dsh-better-shared-flow';

const UI_PREVIEW_LANG_RE = /^ui-preview$/i;
const FLOW_DIAGRAM_LANG_RE = /^(?:flow-diagram|agy-flow)$/i;

function isUiPreviewLang(lang) {
  return UI_PREVIEW_LANG_RE.test(String(lang ?? '').trim());
}

function isFlowDiagramLang(lang) {
  return FLOW_DIAGRAM_LANG_RE.test(String(lang ?? '').trim());
}

function ActiveChatUiPreview({ code, t }) {
  const cached = loadPanelChunk.getCached();
  const [panelChunk, requestPanel] = useLazyChunk(code, !cached, loadPanelChunk);
  useEffect(() => {
    if (!cached) requestPanel();
  }, [cached, requestPanel]);
  const LoadedPreview = (cached ?? panelChunk)?.ChatUiPreviewBlock;
  if (!LoadedPreview) {
    return <pre tabIndex={0}><code>{code}</code></pre>;
  }
  return <LoadedPreview code={code} t={t} />;
}

export function ChatUiPreviewLayer({ lang, code, streaming, children, t }) {
  const active = isUiPreviewLang(lang) && streaming !== true;
  if (!active) return children;
  return <ActiveChatUiPreview code={code} t={t} />;
}

function ActiveChatFlowDiagram({ code, t, installPlanStyles }) {
  const [flowChunk, requestFlow] = useLazyChunk(code, true, loadFlowChunk);
  const labels = useMemo(() => buildDiagramLabels(t), [t]);
  useEffect(requestFlow, [requestFlow]);

  installPlanStyles();
  if (!flowChunk) {
    const chunkError = flowChunk === false;
    return (
      <div className="dbp-mermaid-card" data-flow-pending={chunkError ? undefined : ''} data-flow-fallback={chunkError ? '' : undefined}>
        <div className="dbp-code-header">
          <span className="dbp-code-lang">{labels.flowDiagram}</span>
        </div>
        <div className={chunkError ? 'dbp-mermaid-error' : 'dbp-mermaid-loading'} role="status" aria-busy={!chunkError}>
          {chunkError ? labels.flowDiagramError : labels.mermaidLoading}
        </div>
        <pre tabIndex={0} aria-label={labels.code}><code>{code}</code></pre>
      </div>
    );
  }
  // The shared chunk carries its own stylesheet; install it once per document.
  if (typeof document !== 'undefined' && document.head) ensureStyles(FLOW_STYLE_ID, flowChunk.flowDiagramCss);
  const LoadedFlowBlock = flowChunk.FlowDiagramBlock;
  return <div className="dbp-chat-flow"><LoadedFlowBlock code={code} labels={labels} /></div>;
}

function ChatFlowDiagramLayer({ lang, code, streaming, children, t, installPlanStyles }) {
  const active = isFlowDiagramLang(lang) && streaming !== true;
  if (!active) return children;
  return <ActiveChatFlowDiagram code={code} t={t} installPlanStyles={installPlanStyles} />;
}

export function registerChatFences(scope, locale, installPlanStyles) {
  const slots = scope?.slots;
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') {
    return () => { /* noop */ };
  }
  const disposers = [
    slots.inject(UI_PREVIEW_FENCE_SLOT, () => slots.register({
      name: UI_PREVIEW_FENCE_SLOT,
      id: UI_PREVIEW_FENCE_LAYER_ID,
      key: UI_PREVIEW_FENCE_KEY,
      locale,
    }, ChatUiPreviewLayer)),
    slots.inject(UI_PREVIEW_FENCE_SLOT, () => slots.register({
      name: UI_PREVIEW_FENCE_SLOT,
      id: FLOW_DIAGRAM_FENCE_LAYER_ID,
      key: FLOW_DIAGRAM_FENCE_KEY,
      locale,
    }, props => <ChatFlowDiagramLayer {...props} installPlanStyles={installPlanStyles} />)),
  ];
  return () => {
    for (const dispose of disposers) {
      if (typeof dispose === 'function') dispose();
    }
  };
}
