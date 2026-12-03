import { useEffect, useMemo } from 'react';
import { ensureStyles } from '@local/dsh-better-shared/client';
import { UiPreviewBlock, useParsedUiPreview } from './ui-preview-ui.jsx';
import { isFlowDiagramLanguage } from './mermaid-blocks.js';
import { isUiPreviewLanguage } from './ui-preview-spec.js';
import { buildDiagramLabels, buildPreviewLabels } from './ui-preview-labels.js';
import { loadFlowChunk, useLazyChunk } from './client-chunks.js';
import uiPreviewCss from './ui-preview.css';

// Chat renders each fenced block through the host's session-scoped
// `conversation.chat.markdown.fence` hoc slot. These layers claim the languages
// that must look the same in Chat as in the reviewed plan, and otherwise render
// the host's untouched inner block.
export const UI_PREVIEW_FENCE_SLOT = 'conversation.chat.markdown.fence';
export const UI_PREVIEW_FENCE_KEY = 'ui-preview';
export const FLOW_DIAGRAM_FENCE_KEY = 'flow-diagram';
export const UI_PREVIEW_FENCE_LAYER_ID = '@local/dsh-better-plan/chat-fence/ui-preview';
export const FLOW_DIAGRAM_FENCE_LAYER_ID = '@local/dsh-better-plan/chat-fence/flow-diagram';
export const UI_PREVIEW_STYLE_ID = 'dsh-better-plan-ui-preview';
export const FLOW_STYLE_ID = 'dsh-better-shared-flow';

function ActiveChatUiPreview({ code, t }) {
  const parsed = useParsedUiPreview(code);
  const labels = useMemo(() => buildPreviewLabels(t), [t]);
  if (typeof document !== 'undefined' && document.head) ensureStyles(UI_PREVIEW_STYLE_ID, uiPreviewCss);
  return (
    <UiPreviewBlock
      spec={parsed.ok ? parsed.spec : undefined}
      error={parsed.ok ? undefined : parsed.error}
      code={code}
      labels={labels}
      sourceVisible
    />
  );
}

export function ChatUiPreviewLayer({ lang, code, streaming, children, t }) {
  const active = isUiPreviewLanguage(lang) && streaming !== true;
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

/**
 * Chat's `flow-diagram` block: the same shared renderer the plan document uses,
 * loaded on demand so the chunk stays out of the base client bundle. While a
 * fence streams the host's plain code block stays in place.
 */
function ChatFlowDiagramLayer({ lang, code, streaming, children, t, installPlanStyles }) {
  const active = isFlowDiagramLanguage(lang) && streaming !== true;
  if (!active) return children;
  return <ActiveChatFlowDiagram code={code} t={t} installPlanStyles={installPlanStyles} />;
}

/**
 * Register the Chat fence layers, always returning a disposer so a host effect
 * can release them even when the slot owner is present but inert.
 */
export function registerChatFences(scope, locale, installPlanStyles) {
  const slots = scope?.slots;
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') return () => {};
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
