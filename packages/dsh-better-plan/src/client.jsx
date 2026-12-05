import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { common } from 'lowlight';
import { ensureStyles, readClientService } from '@local/dsh-better-shared/client';
import { PluginErrorBoundary, readPreviewFailureLabels } from '@local/dsh-better-shared/error-boundary';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import { rehypePlanMathAnchors, remarkPlanAlerts, remarkPlanBadges, remarkPlanHeadingSlugs } from './markdown-plugins.js';
import { extractLanguageFromClassName, isFlowDiagramLanguage, isMermaidLanguage } from './mermaid-blocks.js';
import { isUiPreviewLanguage } from './ui-preview-spec.js';
import { buildPreviewLabels } from './ui-preview-labels.js';
import { UiPreviewBlock, useParsedUiPreview } from './ui-preview-ui.jsx';
import { registerChatFences } from './client-chat-fence.jsx';
import { registerGrillCapsule } from './client-grill.jsx';
import { usePlanRevisions } from './client-plan-revisions.jsx';
import { installPlanTabDeduplicator, startTrailLiveBridge } from './client-trail-store.js';
import { registerWalkthroughTab } from './client-walkthrough.jsx';
import {
  loadFlowChunk,
  loadMathChunk,
  loadMermaidChunk,
  useLazyChunk,
  useLazyChunkStore,
  useSubscribedChunk,
} from './client-chunks.js';
import { fileSession, parsePlanAddress, planLink, selectPlan } from './plan-data.js';
import { annotationBlockProps, createAnnotationDrafts } from './plan-annotations.js';
import { PlanAnnotationBinding } from './client-annotations.jsx';
import css from './plan.css';
import uiPreviewCss from './ui-preview.css';

const fullPlanCss = `${minimalistCss}\n${css}`;
const planStyleId = 'dsh-better-plan';
function installPlanStyles() {
  if (typeof document !== 'undefined' && document.head) ensureStyles(planStyleId, fullPlanCss);
}
// The declarative preview card is shared with the Chat fence layer, so its styles
// are unscoped and installed once under their own style id.
const uiPreviewStyleId = 'dsh-better-plan-ui-preview';

function ManagedStyle({ styleId, cssText }) {
  const hasHead = typeof document !== 'undefined' && Boolean(document.head);
  if (hasHead && cssText) ensureStyles(styleId, cssText);
  useEffect(() => {
    if (hasHead && cssText) ensureStyles(styleId, cssText);
  }, [hasHead, styleId, cssText]);
  return !cssText || hasHead ? null : <style>{cssText}</style>;
}

const id = '@local/dsh-better-plan';
const nativeId = '@deepseek-ai/dsh-client-ui-plan';
const locale = 'betterPlan';
const documentName = 'implementation_plan.md'; // Icon classifier input only, not a file read.
const baseRehypePlugins = [
  rehypePlanMathAnchors,
  [rehypeHighlight, {
    languages: common,
    detect: false,
    ignoreMissing: true,
    plainText: ['mermaid', 'mermaidjs', 'mmd', 'flow-diagram', 'agy-flow', 'math'],
  }],
];
const bodySlot = 'sidebar.right.pane.tab';
const titleSlot = 'sidebar.right.pane.tab.title';

export const inject = ['slots', 'sidebarRightTabs', 'resources', 'locale', 'uiSession'];

function planUrlTransform(url, key, node) {
  if (key === 'href' && node?.tagName === 'a' && /^(?:file:\/\/|[a-zA-Z]:\/)/i.test(url)) {
    // Pass workspace file candidates through to `planLink(href, { cwd })`, which enforces strict containment.
    return url;
  }
  return defaultUrlTransform(url);
}

const usePlanChunk = useLazyChunk;

function DocIcon({ icon }) {
  return <span className="dbp-icon" aria-hidden="true">{icon ?? (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <path d="M5 2.5h4l3 3v7.75H4V2.5h1Zm4 0v3h3M6 8h4m-4 2.5h4" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )}</span>;
}

function planIcon(sidebar) {
  try { return sidebar.fileIcon(documentName, 16); }
  catch { return undefined; }
}

function sessionListOf(scope) {
  const list = readClientService(scope, 'sessions')?.list;
  return typeof list?.getSnapshot === 'function' ? list : undefined;
}

function sessionCwdOf(scope, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  try {
    const cwd = sessionListOf(scope)?.getSnapshot?.()?.byId?.[sessionId]?.cwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
  } catch {
    return undefined;
  }
}

function usePlan({ tab, useResource }) {
  const { address, params } = tab.navigation;
  const target = useMemo(() => parsePlanAddress(address), [address]);
  const resource = useResource(target?.kind === 'plan' ? address : '');
  return { tab, target, address, ...selectPlan(target, resource, params) };
}

function PlanTitle(props) {
  const { tab, document } = usePlan(props);
  return <><DocIcon icon={planIcon(props.betterSidebar)} />{document?.title || tab.title || props.t('document')}</>;
}

function PlanStatus({ state, t }) {
  const detail = state === 'expired' ? 'reopen' : state === 'failed' ? 'retry' : undefined;
  return <div className="dbp-status" role="status" aria-busy={state === 'loading'}>
    <span className="dbp-status-label">{t(state)}</span>
    {detail && <p>{t(detail)}</p>}
  </div>;
}

function formatLinkTitle(link) {
  if (link.line === undefined) return link.path;
  if (link.lineEnd === undefined) return `${link.path}#L${link.line}`;
  return `${link.path}#L${link.line}-L${link.lineEnd}`;
}

function walkElementById(root, targetId) {
  const queue = [...(root?.childNodes ?? [])];
  for (let i = 0; i < queue.length; i += 1) {
    const node = queue[i];
    if (node?.nodeType !== 1) continue;
    if ((node.id || node.getAttribute?.('id')) === targetId) return node;
    if (node.childNodes?.length) queue.push(...node.childNodes);
  }
  return null;
}

function findElementByIdIn(root, targetId) {
  const byDoc = typeof root?.ownerDocument?.getElementById === 'function'
    ? root.ownerDocument.getElementById(targetId)
    : null;
  if (byDoc && root.contains(byDoc)) return byDoc;
  return walkElementById(root, targetId);
}

function rangeTouchesElement(range, element) {
  if (typeof range.intersectsNode === 'function') {
    try { return range.intersectsNode(element); } catch { /* ignore */ }
  }
  return Boolean(element.contains?.(range.startContainer) || element.contains?.(range.endContainer));
}

function hasSelectionInside(element) {
  const sel = element?.ownerDocument?.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!String(range).trim()) return false;
  return rangeTouchesElement(range, element);
}

function PlanFileLink({ link, openFile, errorLabel, children }) {
  const [failed, setFailed] = useState(false);
  const handleClick = event => {
    if (hasSelectionInside(event.currentTarget)) return;
    try { openFile(link); setFailed(false); }
    catch { setFailed(true); }
  };
  return <>
    <button type="button" className="dbp-file-link" title={formatLinkTitle(link)} onClick={handleClick}>{children}</button>
    <span className="dbp-file-error" role="status">{failed ? errorLabel : ''}</span>
  </>;
}

function extractTextContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractTextContent).join('');
  if (node && typeof node === 'object' && node.props?.children !== undefined) {
    return extractTextContent(node.props.children);
  }
  return '';
}

const isPrimaryCodeChild = child => Boolean(child && typeof child === 'object' && (child.type === 'code' || child.type === PlanCode));
const isStyledObjectChild = child => Boolean(child && typeof child === 'object' && typeof child.props?.className === 'string');

function firstCodeElement(children) {
  const list = Array.isArray(children) ? children : [children];
  return list.find(isPrimaryCodeChild) ?? list.find(isStyledObjectChild);
}

function PlanCodeBlock({ language, rawCode, children, labels, anchorProps }) {
  const [wrapped, setWrapped] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(0);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const onCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(rawCode).then(() => {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };

  return (
    <div className={wrapped ? 'dbp-code-block is-wrapped' : 'dbp-code-block'} {...anchorProps}>
      <div className="dbp-code-header">
        <span className="dbp-code-lang">{language || labels.codeBlock}</span>
        <div className="dbp-code-actions">
          <button type="button" className="dbp-code-btn" aria-pressed={wrapped} title={wrapped ? labels.unwrap : labels.wrap} onClick={() => setWrapped(prev => !prev)}>
            {labels.wrap}
          </button>
          <button type="button" className="dbp-code-btn" onClick={onCopy}>
            {copied ? labels.copied : labels.copy}
          </button>
        </div>
      </div>
      <pre tabIndex={0} aria-label={labels.code}>{children}</pre>
    </div>
  );
}

const selectMermaidCss = chunk => chunk?.mermaidCss ?? '';
const selectFlowCss = chunk => chunk?.flowDiagramCss ?? '';

function ChunkManagedStyle({ store, styleId, selectCss }) {
  const chunk = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const cssText = chunk ? selectCss(chunk) : '';
  return cssText ? <ManagedStyle styleId={styleId} cssText={cssText} /> : null;
}

const MemoizedPlanMarkdown = memo(function MemoizedPlanMarkdown({
  markdown, remarkPlugins, rehypePlugins, remarkRehypeOptions, components,
}) {
  return (
    <Markdown
      skipHtml
      urlTransform={planUrlTransform}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      remarkRehypeOptions={remarkRehypeOptions}
      components={components}
    >
      {markdown}
    </Markdown>
  );
});

function PlanMermaidBlock({ code, anchorProps }) {
  const { mermaidLabels: labels, mermaidStore } = useContext(PlanRenderContext);
  const mermaidChunk = useSubscribedChunk(mermaidStore);

  if (mermaidChunk) {
    const LoadedMermaidBlock = mermaidChunk.MermaidBlock;
    return <LoadedMermaidBlock code={code} labels={labels} anchorProps={anchorProps} />;
  }
  const chunkError = mermaidChunk === false;

  return (
    <div className="dbp-mermaid-card" data-mermaid-pending={chunkError ? undefined : ''} data-mermaid-fallback={chunkError ? '' : undefined} {...anchorProps}>
      <div className="dbp-code-header">
        <span className="dbp-code-lang">{labels.mermaid}</span>
      </div>
      <div className={chunkError ? 'dbp-mermaid-error' : 'dbp-mermaid-loading'} role="status" aria-busy={!chunkError}>
        {chunkError ? labels.mermaidError : labels.mermaidLoading}
      </div>
      <pre tabIndex={0} aria-label={labels.code}><code>{code}</code></pre>
    </div>
  );
}

function PlanFlowDiagramBlock({ code, anchorProps }) {
  const {
    mermaidLabels: labels,
    flowStore,
    workspaceCwd,
    openFile,
    fileErrorLabel,
  } = useContext(PlanRenderContext);
  const flowChunk = useSubscribedChunk(flowStore);

  if (flowChunk) {
    const LoadedFlowBlock = flowChunk.FlowDiagramBlock;
    return (
      <LoadedFlowBlock
        code={code}
        labels={labels}
        anchorProps={anchorProps}
        workspaceCwd={workspaceCwd}
        openFile={openFile}
        fileErrorLabel={fileErrorLabel}
      />
    );
  }
  const chunkError = flowChunk === false;

  return (
    <div className="dbp-mermaid-card" data-flow-pending={chunkError ? undefined : ''} data-flow-fallback={chunkError ? '' : undefined} {...anchorProps}>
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

function PlanUiPreviewBlock({ code, anchorProps, labels }) {
  const parsed = useParsedUiPreview(code);
  return (
    <div className="dbp-ui-preview" {...anchorProps}>
      <ManagedStyle styleId={uiPreviewStyleId} cssText={uiPreviewCss} />
      <UiPreviewBlock
        spec={parsed.ok ? parsed.spec : undefined}
        error={parsed.ok ? undefined : parsed.error}
        code={code}
        labels={labels}
        sourceVisible
      />
    </div>
  );
}

function PlanParagraph({ node, ...props }) {
  return <p {...props} {...annotationBlockProps(node, 'paragraph')} />;
}

function PlanListItem({ node, ...props }) {
  return <li {...props} {...annotationBlockProps(node, 'list-item')} />;
}

const PlanRenderContext = createContext(null);

function isPlainPrimaryClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function PlanFragmentAnchor({ href, anchorId, title, ariaLabel, prefix, scrollToFragment, children }) {
  const describedBy = anchorId?.startsWith(prefix + 'fnref-') ? prefix + 'footnote-label' : undefined;
  const handleClick = event => {
    if (isPlainPrimaryClick(event) && scrollToFragment?.(href.slice(1))) {
      event.preventDefault();
    }
  };
  return <a href={href} id={anchorId} title={title} aria-label={ariaLabel}
    aria-describedby={describedBy} onClick={handleClick}>{children}</a>;
}

function PlanAnchor({ href, children, title, id: anchorId, ...props }) {
  const { openFile, workspaceCwd, prefix, fileErrorLabel, scrollToFragment } = useContext(PlanRenderContext);
  const link = planLink(href, workspaceCwd ? { cwd: workspaceCwd } : undefined);
  if (link?.kind === 'external') {
    return <a href={link.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
  }
  if (link?.kind === 'fragment' && link.href.startsWith('#' + prefix)) {
    return <PlanFragmentAnchor href={link.href} anchorId={anchorId} title={title}
      ariaLabel={props['aria-label']} prefix={prefix} scrollToFragment={scrollToFragment}>{children}</PlanFragmentAnchor>;
  }
  if (link?.kind === 'file' && openFile) {
    return <PlanFileLink link={link} openFile={openFile} errorLabel={fileErrorLabel}>{children}</PlanFileLink>;
  }
  return <span>{children}</span>;
}

function PlanImage({ alt }) {
  return alt ? <span className="dbp-image-alt">{alt}</span> : null;
}

function planHeading(Tag) {
  return function PlanHeading({ node, id: headingId, ...props }) {
    const { prefix } = useContext(PlanRenderContext);
    const footnotes = headingId === 'footnote-label';
    return <Tag {...props} id={footnotes ? prefix + headingId : headingId}
      {...(!footnotes && annotationBlockProps(node, 'heading'))} />;
  };
}

function PlanMathSource(props) {
  const { requestMath } = useContext(PlanRenderContext);
  useEffect(requestMath, [requestMath]);
  return <code {...props} />;
}

const isMathClassName = name => name === 'math-inline' || name === 'math-display' || name === 'language-math';

function PlanCode({ node, ...props }) {
  const classes = node?.properties?.className;
  if (Array.isArray(classes) && classes.some(isMathClassName)) {
    return <PlanMathSource {...props} />;
  }
  return <code {...props} />;
}

function PlanPre({ node, children }) {
  const { codeLabels, previewLabels } = useContext(PlanRenderContext);
  const codeElement = firstCodeElement(children);
  const language = extractLanguageFromClassName(codeElement?.props?.className);
  const rawCode = extractTextContent(codeElement?.props?.children ?? children).replace(/\n$/, '');
  const flow = isFlowDiagramLanguage(language);
  const mermaid = isMermaidLanguage(language);
  const uiPreview = isUiPreviewLanguage(language);
  const math = codeElement?.props?.className?.split(/\s+/).includes('language-math');
  if (math) return <PlanCodeBlock language={language} rawCode={rawCode} labels={codeLabels}>{children}</PlanCodeBlock>;
  if (uiPreview) return <PlanUiPreviewBlock code={rawCode} labels={previewLabels} anchorProps={annotationBlockProps(node, 'code')} />;
  if (flow) return <PlanFlowDiagramBlock code={rawCode} anchorProps={annotationBlockProps(node, 'flow-diagram')} />;
  const anchorProps = annotationBlockProps(node, mermaid ? 'mermaid' : 'code');
  if (mermaid) return <PlanMermaidBlock code={rawCode} anchorProps={anchorProps} />;
  return <PlanCodeBlock language={language} rawCode={rawCode} labels={codeLabels} anchorProps={anchorProps}>{children}</PlanCodeBlock>;
}

function PlanTable({ node, ...props }) {
  const { tableLabel } = useContext(PlanRenderContext);
  return <div className="dbp-table" tabIndex={0} role="region" aria-label={tableLabel} {...annotationBlockProps(node, 'table')}><table {...props} /></div>;
}

function PlanTableHeaderCell({ node, ...props }) {
  return <th {...props} {...annotationBlockProps(node, 'cell')} />;
}

function PlanTableDataCell({ node, ...props }) {
  return <td {...props} {...annotationBlockProps(node, 'cell')} />;
}

// Module-level map keeps component identities constant so child blocks never remount on prop updates.
const markdownComponents = {
  p: PlanParagraph,
  li: PlanListItem,
  a: PlanAnchor,
  img: PlanImage,
  h1: planHeading('h1'),
  h2: planHeading('h2'),
  h3: planHeading('h3'),
  h4: planHeading('h4'),
  h5: planHeading('h5'),
  h6: planHeading('h6'),
  th: PlanTableHeaderCell,
  td: PlanTableDataCell,
  pre: PlanPre,
  code: PlanCode,
  table: PlanTable,
};

const PlanDocument = memo(function PlanDocument({
  articleRef, markdown, visible, openFile, scrollToFragment, workspaceCwd, codeLabels, mermaidLabels, previewLabels, tableLabel, footnotesLabel, fileErrorLabel,
}) {
  const prefix = 'dbp-' + useId().replace(/[^a-zA-Z0-9_-]/g, '') + '-';
  const [mathChunk, requestMath] = usePlanChunk(markdown, visible, loadMathChunk);
  const mermaidStore = useLazyChunkStore(markdown, visible, loadMermaidChunk);
  const flowStore = useLazyChunkStore(markdown, visible, loadFlowChunk);
  const renderContext = useMemo(() => ({
    openFile, scrollToFragment, workspaceCwd, prefix, codeLabels, mermaidLabels, previewLabels, tableLabel, fileErrorLabel,
    requestMath, mermaidStore, flowStore,
  }), [openFile, scrollToFragment, workspaceCwd, prefix, codeLabels, mermaidLabels, previewLabels, tableLabel, fileErrorLabel,
    requestMath, mermaidStore, flowStore]);
  const remarkPlugins = useMemo(() => [
    remarkGfm,
    remarkMath,
    [remarkPlanHeadingSlugs, { prefix }],
    remarkPlanAlerts,
    remarkPlanBadges,
  ], [prefix]);
  const rehypePlugins = useMemo(() => mathChunk
    ? [rehypePlanMathAnchors, [mathChunk.rehypeKatex, { strict: 'ignore', throwOnError: false }], ...baseRehypePlugins.slice(1)]
    : baseRehypePlugins, [mathChunk]);
  const rehypeOptions = useMemo(() => ({
    clobberPrefix: prefix,
    footnoteLabel: footnotesLabel,
    footnoteLabelProperties: { className: ['dbp-visually-hidden'] },
  }), [prefix, footnotesLabel]);
  return <PlanRenderContext.Provider value={renderContext}>
    {mathChunk && <ManagedStyle styleId="dsh-better-plan-math" cssText={mathChunk.mathCss} />}
    <ChunkManagedStyle store={mermaidStore} styleId="dsh-better-shared-mermaid" selectCss={selectMermaidCss} />
    <ChunkManagedStyle store={flowStore} styleId="dsh-better-shared-flow" selectCss={selectFlowCss} />
    <article className="dbp-document" ref={articleRef}>
      <MemoizedPlanMarkdown
        markdown={markdown}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        remarkRehypeOptions={rehypeOptions}
        components={markdownComponents}
      />
    </article>
  </PlanRenderContext.Provider>;
});

const noSubscription = () => () => {};

function readLiveSessionCwd(sessionList, sessionId, fallbackCwd) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined;
  try {
    const cwd = sessionList?.getSnapshot?.()?.byId?.[sessionId]?.cwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : fallbackCwd;
  } catch {
    return fallbackCwd;
  }
}

function subscribeSessionList(sessionList, sessionId, listener) {
  if (sessionList && typeof sessionList.subscribe === 'function' && typeof sessionId === 'string' && sessionId) {
    return sessionList.subscribe(listener);
  }
  return noSubscription();
}

function useSessionCwd(sessionList, sessionId, fallbackCwd) {
  const readCwd = useCallback(() => readLiveSessionCwd(sessionList, sessionId, fallbackCwd), [sessionList, sessionId, fallbackCwd]);
  const subscribe = useCallback(listener => subscribeSessionList(sessionList, sessionId, listener), [sessionList, sessionId]);
  return useSyncExternalStore(subscribe, readCwd, readCwd);
}

function createWorkspaceFileOpener(betterSidebar, sessionId) {
  if (sessionId === undefined) return undefined;
  return ({ path, line, lineEnd }) => {
    if (betterSidebar.isTabEnabled?.('editor') === false) throw new Error('Better Sidebar editor is disabled');
    const options = line === undefined ? undefined : (lineEnd === undefined ? { line } : { line, lineEnd });
    betterSidebar.openFile({ sessionId }, path, undefined, options);
  };
}

function buildCodeLabels(t) {
  return {
    code: t('code'),
    codeBlock: t('codeBlock'),
    copy: t('copy'),
    copied: t('copied'),
    wrap: t('wrap'),
    unwrap: t('unwrap'),
  };
}

function buildMermaidLabels(t) {
  return {
    code: t('code'),
    copy: t('copy'),
    copied: t('copied'),
    mermaid: t('mermaid'),
    mermaidLoading: t('mermaidLoading'),
    mermaidDiagram: t('mermaidDiagram'),
    mermaidSource: t('mermaidSource'),
    mermaidZoom: t('mermaidZoom'),
    mermaidZoomIn: t('mermaidZoomIn'),
    mermaidZoomOut: t('mermaidZoomOut'),
    mermaidZoomReset: t('mermaidZoomReset'),
    mermaidClose: t('mermaidClose'),
    mermaidZoomHint: t('mermaidZoomHint'),
    mermaidError: t('mermaidError'),
    flowDiagram: t('flowDiagram'),
    flowDiagramError: t('flowDiagramError'),
  };
}

function focusScrolledTarget(targetEl) {
  const hadTabIndex = typeof targetEl.hasAttribute === 'function' && targetEl.hasAttribute('tabindex');
  if (!hadTabIndex) {
    targetEl.tabIndex = -1;
    targetEl.addEventListener?.('blur', () => targetEl.removeAttribute('tabindex'), { once: true });
  }
  targetEl.focus?.({ preventScroll: true });
}

function scrollPreviewToFragment(preview, article, targetId) {
  if (!preview || !article || !targetId) return false;
  const targetEl = findElementByIdIn(article, targetId);
  if (!targetEl) return false;
  const stickyBar = preview.querySelector('.dbp-annotations');
  const previewTop = preview.getBoundingClientRect().top;
  const visibleTop = stickyBar ? Math.max(previewTop, stickyBar.getBoundingClientRect().bottom) : previewTop;
  preview.scrollTop += targetEl.getBoundingClientRect().top - visibleTop - 8;
  focusScrolledTarget(targetEl);
  return true;
}

function useReceiptBanner(visible, address, markdown) {
  const [receipt, setReceipt] = useState(null);
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(null), 5000);
    return () => clearTimeout(timer);
  }, [receipt]);
  const showReceipt = Boolean(visible && receipt?.address === address && receipt.markdown === markdown);
  const onSent = useCallback(() => setReceipt({ address, markdown }), [address, markdown]);
  return { showReceipt, onSent };
}

function PlanBody(props) {
  const { ctx, t, betterSidebar, seatSessionId, workspaceCwd, sessionList, sessionStatus, getAnnotationDraft } = props;
  const { address, document, state, target, tab } = usePlan(props);
  const sessionId = fileSession(target, seatSessionId);
  const trailSessionId = sessionId ?? (target?.kind === 'review' && target.sessionId === seatSessionId ? seatSessionId : undefined);
  const previewRef = useRef(null);
  const articleRef = useRef(null);
  const rev = usePlanRevisions({ ctx, sessionId: trailSessionId, target, document, sessionStatus, visible: tab.visible });
  const displayMarkdown = rev.effectiveMarkdown ?? document?.markdown;
  const displayTarget = rev.effectiveTarget ?? target;
  const { showReceipt, onSent } = useReceiptBanner(tab.visible, address, displayMarkdown);
  const effectiveCwd = useSessionCwd(sessionList, sessionId, workspaceCwd);
  const openFile = useMemo(() => createWorkspaceFileOpener(betterSidebar, sessionId), [betterSidebar, sessionId]);
  const codeLabels = useMemo(() => buildCodeLabels(t), [t]);
  const mermaidLabels = useMemo(() => buildMermaidLabels(t), [t]);
  const previewLabels = useMemo(() => buildPreviewLabels(t), [t]);
  const scrollToFragment = useCallback(
    targetId => scrollPreviewToFragment(previewRef.current, articleRef.current, targetId),
    [],
  );
  const activeSessionId = tab.visible && state === 'ready' ? sessionId : undefined;
  const documentKey = displayTarget?.kind === 'plan' && displayTarget.callId
    ? `${address}:${displayTarget.callId}`
    : address;

  return <section className="dbp-preview" ref={previewRef} tabIndex={0} aria-label={document?.title || t('document')}>
    <ManagedStyle styleId={planStyleId} cssText={fullPlanCss} />
    {state === 'ready' ? <>
      <PlanAnnotationBinding articleRef={articleRef} previewRef={previewRef} getAnnotationDraft={getAnnotationDraft}
        t={t} showReceipt={showReceipt} onSent={onSent} sessionId={activeSessionId}
        target={displayTarget} markdown={displayMarkdown} sessionStatus={sessionStatus} />
      <PlanDocument key={documentKey} articleRef={articleRef} markdown={displayMarkdown} visible={tab.visible}
        openFile={openFile} scrollToFragment={scrollToFragment} workspaceCwd={effectiveCwd}
        codeLabels={codeLabels} mermaidLabels={mermaidLabels} previewLabels={previewLabels} tableLabel={t('table')}
        footnotesLabel={t('footnotes')} fileErrorLabel={t('fileUnavailable')} />
    </> : <PlanStatus state={state} t={t} />}
  </section>;
}

function PlanBodySlot(props) {
  const { tab } = props.useTabInfo();
  return <PluginErrorBoundary
    resetKey={tab.navigation.address}
    surfaceId="better-plan:body"
    labels={readPreviewFailureLabels(props.t)}
  >
    <PlanBody {...props} tab={tab} />
  </PluginErrorBoundary>;
}

function PlanTitleSlot(props) {
  const { tab } = props.useTabInfo();
  return <PluginErrorBoundary
    resetKey={tab.navigation.address}
    surfaceId="better-plan:title"
    labels={readPreviewFailureLabels(props.t)}
    variant="compact"
  >
    <PlanTitle {...props} tab={tab} />
  </PluginErrorBoundary>;
}

function registerPlanPreview(scope, betterSidebar) {
  const { sessionStatus } = scope.uiSession;
  const getAnnotationDraft = createAnnotationDrafts();
  scope.slots.inject(bodySlot, () => scope.slots.register({
    name: bodySlot, key: id, locale,
    inject: seatSessionId => ({
      ctx: scope,
      betterSidebar,
      seatSessionId,
      workspaceCwd: sessionCwdOf(scope, seatSessionId),
      sessionList: sessionListOf(scope),
      sessionStatus,
      getAnnotationDraft,
    }),
  }, PlanBodySlot));
  scope.slots.inject(titleSlot, () => scope.slots.register({
    name: titleSlot, key: id, locale, inject: () => ({ betterSidebar }),
  }, PlanTitleSlot));
  const t = scope.locale.bind(locale);
  scope.effect(() => scope.sidebarRightTabs.register({
    id, kind: 'plan', priority: 'extension', multiple: false,
    patterns: ['dsh-resource://plan/**', 'dsh-resource://plan-review/**'],
    canOpen: address => parsePlanAddress(address) !== undefined,
    title: () => t('document'),
  }), 'better-plan: native plan resource adapter');
}

function isCompatibleBetterSidebar(betterSidebar) {
  const version = betterSidebar?.version;
  if (typeof version !== 'string' || typeof betterSidebar.fileIcon !== 'function' || typeof betterSidebar.openFile !== 'function') {
    return false;
  }
  // Require a release >= 0.32.1; build metadata does not affect precedence.
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return !(major === 0 && (minor < 32 || (minor === 32 && patch < 1)));
}

export function apply(ctx) {
  // The Chat fence layer is independent of Better Sidebar: plans and Chat share
  // one declarative preview contract, so it registers before any sidebar work.
  ctx.inject(['slots', 'locale'], (scope) => {
    scope.effect(() => scope.locale.register(locale, { en: en.ui, zh: zh.ui }), 'better-plan: dictionaries');
    scope.effect(() => registerChatFences(scope, locale, installPlanStyles), 'better-plan: chat fence layers');
    scope.effect(() => registerGrillCapsule(scope, locale), 'better-plan: grill composer capsule');
  });

  // No static import or second Better Sidebar installation; a missing/disabled
  // service leaves the native plan type in force.
  ctx.inject(['betterSidebar'], (scope) => {
    const { betterSidebar, sidebarRightTabs } = scope;
    if (!isCompatibleBetterSidebar(betterSidebar)) return;

    scope.effect(() => registerWalkthroughTab(scope, betterSidebar, {
      locale,
      PlanDocument,
      installPlanStyles,
      createWorkspaceFileOpener,
      sessionCwdOf,
      buildCodeLabels,
      buildMermaidLabels,
      buildPreviewLabels,
    }), 'better-plan: walkthrough sidebar tab');
    scope.effect(() => startTrailLiveBridge(scope, betterSidebar), 'better-plan: live trail sse bridge');
    scope.effect(() => installPlanTabDeduplicator(scope), 'better-plan: single plan tab deduplicator');

    scope.effect(() => {
      let waiting = true;
      const stop = () => {
        if (!waiting) return;
        waiting = false;
        unsubscribe();
      };
      const tryRegister = () => {
        if (!waiting || sidebarRightTabs.get('plan')?.id !== nativeId) return;
        // Registration notifies registry listeners synchronously.
        stop();
        registerPlanPreview(scope, betterSidebar);
      };
      const unsubscribe = sidebarRightTabs.subscribe(tryRegister);
      tryRegister();
      return stop;
    }, 'better-plan: wait for native plan type');
  });
}
