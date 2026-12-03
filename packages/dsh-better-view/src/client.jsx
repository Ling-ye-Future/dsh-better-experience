import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { common } from 'lowlight';
import { ensureStyles, readClientService, resolveHostApiUrl } from '@local/dsh-better-shared/client';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import css from './better-view.css';
import { classifyDocument, splitCarouselSlides } from './doc-classifier.js';
import {
  docAnnotationProps,
  extractLanguageFromClassName,
  extractTocItems,
  isCarouselLanguage,
  isFlowDiagramLanguage,
  isMermaidLanguage,
  rehypeDocMathAnchors,
  remarkDocAlerts,
  remarkDocBadges,
  remarkDocHeadingSlugs,
} from './markdown-plugins.js';
import { resolveDocImageSrc, resolveDocLink } from './workspace-media.js';
import {
  copyTextFallback,
  formatQuoteReferencePayload,
  insertQuoteReferenceIntoComposer,
  insertTextIntoComposer,
} from './composer-bridge.js';
import {
  DocAnnotationsBar,
  HOVERABLE_KINDS,
  computeWholeBlockHoverPosition,
  resolveHoverAnnotationBlock,
} from './doc-annotations.jsx';
import { HtmlPreviewSurface, buildAugmentedHtmlDocument, formatHtmlFixPrompt } from './html-viewer.jsx';

export { HOVERABLE_KINDS, buildAugmentedHtmlDocument, computeWholeBlockHoverPosition, formatHtmlFixPrompt, resolveHoverAnnotationBlock };

export const VIEWER_ID = 'better-view:markdown';
export const VIEWER_HTML_ID = 'better-view:html';
const LOCALE_NS = 'betterView';
const fullViewCss = `${minimalistCss}\n${css}`;
const defaultT = k => en.ui[k] ?? k;
const selectMermaidCss = chunk => chunk?.mermaidCss ?? '';
const selectFlowCss = chunk => chunk?.flowDiagramCss ?? '';

export const inject = ['betterSidebar', 'locale'];

function ManagedStyle({ styleId, cssText }) {
  const hasHead = typeof document !== 'undefined' && Boolean(document.head);
  if (hasHead && cssText) ensureStyles(styleId, cssText);
  useEffect(() => {
    if (hasHead && cssText) ensureStyles(styleId, cssText);
  }, [hasHead, styleId, cssText]);
  return !cssText || hasHead ? null : <style>{cssText}</style>;
}

function docUrlTransform(url, key, node) {
  if (key === 'href' && node?.tagName === 'a' && /^(?:file:\/\/|[a-zA-Z]:\/)/i.test(url)) {
    return url;
  }
  if (key === 'src' && node?.tagName === 'img' && /^(?:file:\/\/|[a-zA-Z]:\/|data:image\/)/i.test(url)) {
    return url;
  }
  return defaultUrlTransform(url);
}

function createChunkLoader(chunkPath, accepts) {
  let pending;
  return () => {
    if (!pending) {
      pending = Promise.resolve().then(() => {
        if (typeof __dshLoadChunk !== 'function') throw new Error('Chunk loader unavailable: ' + chunkPath);
        return __dshLoadChunk(chunkPath);
      }).then((chunk) => {
        if (!accepts(chunk)) throw new Error('Invalid preview chunk: ' + chunkPath);
        return chunk;
      }).catch((err) => {
        pending = undefined;
        throw err;
      });
    }
    return pending;
  };
}

let loadedMermaidModule;
const loadMathChunk = createChunkLoader('./client.math.js', chunk =>
  typeof chunk?.rehypeKatex === 'function' && typeof chunk.mathCss === 'string');
const loadMermaidChunkRaw = createChunkLoader('./client.mermaid.js', chunk =>
  typeof chunk?.MermaidBlock === 'function' && typeof chunk.mermaidCss === 'string');
const loadMermaidChunk = () => loadMermaidChunkRaw().then((chunk) => {
  loadedMermaidModule = chunk;
  return chunk;
});
const loadFlowChunk = createChunkLoader('./client.flow.js', chunk =>
  typeof chunk?.FlowDiagramBlock === 'function' && typeof chunk.flowDiagramCss === 'string');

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

  const triggerIfNeeded = () => {
    if (!active || !visible || (requestedKey !== contentKey && demandCount === 0)) return;
    if (resolved && resolved.key === contentKey) return;
    if (inflightKey === contentKey) return;
    const key = contentKey;
    const reqVersion = ++version;
    inflightKey = key;
    load().then(
      loaded => settle(key, reqVersion, loaded),
      () => settle(key, reqVersion, false),
    );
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
      const needed = requestedKey === contentKey || demandCount > 0;
      return needed && resolved?.key === contentKey ? resolved.chunk : undefined;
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

function useLazyChunkStore(contentKey, visible, load) {
  const storeRef = useRef(null);
  if (!storeRef.current || storeRef.current.load !== load) {
    storeRef.current = { load, store: createLazyChunkStore(load) };
  }
  const { store } = storeRef.current;
  store.prepare(contentKey, visible);

  useEffect(() => {
    store.activate();
    return () => store.dispose();
  }, [store]);

  useEffect(() => {
    store.commit();
  }, [store, contentKey, visible]);

  return store;
}

function useSubscribedChunk(store) {
  const chunk = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => store.retain(), [store]);
  return chunk;
}

function ChunkManagedStyle({ store, styleId, selectCss }) {
  const chunk = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const cssText = chunk ? selectCss(chunk) : '';
  return cssText ? <ManagedStyle styleId={styleId} cssText={cssText} /> : null;
}

const MemoizedDocMarkdown = memo(function MemoizedDocMarkdown({
  markdown,
  remarkPlugins,
  rehypePlugins,
  remarkRehypeOptions,
  components,
}) {
  return (
    <Markdown
      skipHtml
      urlTransform={docUrlTransform}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      remarkRehypeOptions={remarkRehypeOptions}
      components={components}
    >
      {markdown}
    </Markdown>
  );
});

function useLazyChunk(contentKey, visible, load) {
  const [requestedKey, setRequestedKey] = useState();
  const [resolved, setResolved] = useState();
  const request = useCallback(() => setRequestedKey(contentKey), [contentKey]);
  const needed = requestedKey === contentKey;

  useEffect(() => {
    if (!visible || !needed) return undefined;
    let cancelled = false;
    load().then(
      loaded => { if (!cancelled) setResolved({ key: contentKey, chunk: loaded }); },
      () => { if (!cancelled) setResolved({ key: contentKey, chunk: false }); },
    );
    return () => { cancelled = true; };
  }, [visible, needed, load, contentKey]);

  return [needed && resolved?.key === contentKey ? resolved.chunk : undefined, request];
}

function extractTextContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractTextContent).join('');
  if (node && typeof node === 'object' && node.props?.children !== undefined) {
    return extractTextContent(node.props.children);
  }
  return '';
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

function focusScrolledTarget(targetEl) {
  const hadTabIndex = typeof targetEl.hasAttribute === 'function' && targetEl.hasAttribute('tabindex');
  if (!hadTabIndex) {
    targetEl.tabIndex = -1;
    targetEl.addEventListener?.('blur', () => targetEl.removeAttribute('tabindex'), { once: true });
  }
  targetEl.focus?.({ preventScroll: true });
}

const DocRenderContext = createContext(null);

function DocCodeBlock({ language, rawCode, children, labels, anchorProps }) {
  const [wrapped, setWrapped] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(0);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const onCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(rawCode).then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };

  return (
    <div className={wrapped ? 'dbp-code-block is-wrapped' : 'dbp-code-block'} {...anchorProps}>
      <div className="dbp-code-header">
        <span className="dbp-code-lang">{language || labels.codeBlock}</span>
        <div className="dbp-code-actions">
          <button type="button" className="dbp-code-btn" aria-pressed={wrapped} onClick={() => setWrapped(v => !v)}>
            {wrapped ? labels.unwrap : labels.wrap}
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

function DocMermaidBlock({ code, anchorProps }) {
  const { mermaidLabels, mermaidStore, codeLabels } = useContext(DocRenderContext);
  const mermaidChunk = useSubscribedChunk(mermaidStore);

  if (mermaidChunk) {
    const LoadedMermaid = mermaidChunk.MermaidBlock;
    return <LoadedMermaid code={code} labels={mermaidLabels} anchorProps={anchorProps} />;
  }
  const chunkError = mermaidChunk === false;
  return (
    <div className="dbp-mermaid-card" {...anchorProps}>
      <div className="dbp-code-header">
        <span className="dbp-code-lang">{mermaidLabels.mermaid}</span>
      </div>
      <div className={chunkError ? 'dbp-mermaid-error' : 'dbp-mermaid-loading'} role="status">
        {chunkError ? mermaidLabels.mermaidError : mermaidLabels.mermaidLoading}
      </div>
      <pre tabIndex={0} aria-label={codeLabels.code}><code>{code}</code></pre>
    </div>
  );
}

function DocFlowDiagramBlock({ code, anchorProps }) {
  const {
    flowLabels,
    flowStore,
    codeLabels,
    workspaceCwd,
    filePath,
    openFile,
    fileErrorLabel,
  } = useContext(DocRenderContext);
  const flowChunk = useSubscribedChunk(flowStore);

  if (flowChunk) {
    const LoadedFlow = flowChunk.FlowDiagramBlock;
    return (
      <LoadedFlow
        code={code}
        labels={flowLabels}
        anchorProps={anchorProps}
        workspaceCwd={workspaceCwd}
        filePath={filePath}
        openFile={openFile}
        fileErrorLabel={fileErrorLabel}
      />
    );
  }
  const chunkError = flowChunk === false;
  return (
    <div className="dbp-mermaid-card" {...anchorProps}>
      <div className="dbp-code-header">
        <span className="dbp-code-lang">{flowLabels.flowDiagram}</span>
      </div>
      <div className={chunkError ? 'dbp-mermaid-error' : 'dbp-mermaid-loading'} role="status">
        {chunkError ? flowLabels.flowDiagramError : flowLabels.mermaidLoading}
      </div>
      <pre tabIndex={0} aria-label={codeLabels.code}><code>{code}</code></pre>
    </div>
  );
}

function DocCarouselBlock({ rawSource, anchorProps }) {
  const ctx = useContext(DocRenderContext);
  const slides = useMemo(() => splitCarouselSlides(rawSource), [rawSource]);
  const [index, setIndex] = useState(0);
  const safeIndex = Math.min(index, Math.max(0, slides.length - 1));
  const current = slides[safeIndex] ?? { title: '', markdown: '' };

  if (!ctx.enableCarousel || slides.length === 0) {
    return (
      <DocCodeBlock language="carousel" rawCode={rawSource} labels={ctx.codeLabels} anchorProps={anchorProps}>
        <code>{rawSource}</code>
      </DocCodeBlock>
    );
  }

  const prev = () => setIndex(i => (i - 1 + slides.length) % slides.length);
  const next = () => setIndex(i => (i + 1) % slides.length);
  const slideCounter = ctx.t('carouselSlide')
    .replace('{current}', String(safeIndex + 1))
    .replace('{total}', String(slides.length));

  return (
    <div
      className="dbv-carousel"
      tabIndex={0}
      role="region"
      aria-roledescription="carousel"
      aria-label={current.title || slideCounter}
      onKeyDown={(e) => {
        if (slides.length <= 1) return;
        if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
        if (e.key === 'ArrowRight') { e.preventDefault(); next(); }
      }}
      {...anchorProps}
    >
      <div className="dbv-carousel-nav">
        <span>
          <strong>{slideCounter}</strong>
          {current.title ? ` · ${current.title}` : ''}
        </span>
        {slides.length > 1 && (
          <div className="dbp-code-actions">
            <div className="dbv-carousel-dots" role="tablist">
              {slides.map((s, idx) => (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  aria-selected={idx === safeIndex}
                  className="dbv-carousel-dot"
                  data-active={String(idx === safeIndex)}
                  aria-label={s.title || `${idx + 1}`}
                  onClick={() => setIndex(idx)}
                />
              ))}
            </div>
            <button type="button" className="dbp-code-btn" onClick={prev}>{ctx.t('carouselPrev')}</button>
            <button type="button" className="dbp-code-btn" onClick={next}>{ctx.t('carouselNext')}</button>
          </div>
        )}
      </div>
      <div className="dbv-carousel-body">
        <MemoizedDocMarkdown
          markdown={current.markdown}
          remarkPlugins={ctx.slideRemarkPlugins}
          rehypePlugins={ctx.rehypePlugins}
          components={markdownComponents}
        />
      </div>
    </div>
  );
}

function DocFileLink({ link, openFile, errorLabel, children }) {
  const [failed, setFailed] = useState(false);
  const title = link.line === undefined
    ? link.path
    : (link.lineEnd === undefined ? `${link.path}#L${link.line}` : `${link.path}#L${link.line}-L${link.lineEnd}`);

  return (
    <>
      <button
        type="button"
        className="dbp-file-link"
        title={title}
        onClick={(event) => {
          if (hasSelectionInside(event.currentTarget)) return;
          try { openFile(link); setFailed(false); }
          catch { setFailed(true); }
        }}
      >
        {children}
      </button>
      <span className="dbp-file-error" role="status">{failed ? errorLabel : ''}</span>
    </>
  );
}

function DocAnchor({ href, children, title, id: anchorId, ...props }) {
  const { openFile, workspaceCwd, filePath, prefix, fileErrorLabel, scrollToFragment } = useContext(DocRenderContext);
  const link = resolveDocLink(href, { cwd: workspaceCwd, filePath });
  if (link?.kind === 'external') {
    return <a href={link.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
  }
  if (link?.kind === 'fragment') {
    return (
      <a
        href={link.href}
        id={anchorId}
        title={title}
        aria-label={props['aria-label']}
        onClick={(e) => {
          if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && scrollToFragment?.(link.href.slice(1))) {
            e.preventDefault();
          }
        }}
      >
        {children}
      </a>
    );
  }
  if (link?.kind === 'file' && openFile) {
    return <DocFileLink link={link} openFile={openFile} errorLabel={fileErrorLabel}>{children}</DocFileLink>;
  }
  if (anchorId && anchorId.startsWith(prefix)) {
    return <a id={anchorId} href={href}>{children}</a>;
  }
  return <span>{children}</span>;
}

function DocImage({ src, alt, title }) {
  const { filePath, scope, betterSidebar } = useContext(DocRenderContext);
  const resolved = resolveDocImageSrc(src, { filePath, scope, betterSidebar });
  if (!resolved) {
    return alt ? <span className="dbp-image-alt">{alt}</span> : null;
  }
  return <img className="dbv-image" src={resolved} alt={alt ?? ''} title={title} loading="lazy" />;
}

function DocParagraph({ node, ...props }) {
  const { anchorOffsets } = useContext(DocRenderContext);
  return <p {...props} {...docAnnotationProps(node, 'paragraph', anchorOffsets)} />;
}

function DocListItem({ node, ...props }) {
  const { anchorOffsets } = useContext(DocRenderContext);
  return <li {...props} {...docAnnotationProps(node, 'list-item', anchorOffsets)} />;
}

function docHeading(Tag) {
  return function HeadingNode({ node, id: headingId, ...props }) {
    const { prefix, anchorOffsets } = useContext(DocRenderContext);
    const footnotes = headingId === 'footnote-label';
    return (
      <Tag
        {...props}
        id={footnotes ? prefix + headingId : headingId}
        {...(!footnotes ? docAnnotationProps(node, 'heading', anchorOffsets) : undefined)}
      />
    );
  };
}

function DocMathSource(props) {
  const { requestMath } = useContext(DocRenderContext);
  useEffect(requestMath, [requestMath]);
  return <code {...props} />;
}

function DocCode({ node, ...props }) {
  const classes = node?.properties?.className;
  if (Array.isArray(classes) && classes.some(c => c === 'math-inline' || c === 'math-display' || c === 'language-math')) {
    return <DocMathSource {...props} />;
  }
  return <code {...props} />;
}

function firstCodeChild(children) {
  const list = Array.isArray(children) ? children : [children];
  return list.find(c => c && typeof c === 'object' && (c.type === 'code' || c.type === DocCode))
    ?? list.find(c => c && typeof c === 'object' && typeof c.props?.className === 'string');
}

function DocPre({ node, children }) {
  const { codeLabels, anchorOffsets } = useContext(DocRenderContext);
  const codeEl = firstCodeChild(children);
  const language = extractLanguageFromClassName(codeEl?.props?.className);
  const rawCode = extractTextContent(codeEl?.props?.children ?? children).replace(/\n$/, '');

  if (codeEl?.props?.className?.split(/\s+/).includes('language-math')) {
    return <DocCodeBlock language={language} rawCode={rawCode} labels={codeLabels}>{children}</DocCodeBlock>;
  }
  if (isCarouselLanguage(language)) {
    return <DocCarouselBlock rawSource={rawCode} anchorProps={docAnnotationProps(node, 'carousel', anchorOffsets)} />;
  }
  if (isFlowDiagramLanguage(language)) {
    return <DocFlowDiagramBlock code={rawCode} anchorProps={docAnnotationProps(node, 'flow-diagram', anchorOffsets)} />;
  }
  if (isMermaidLanguage(language)) {
    return <DocMermaidBlock code={rawCode} anchorProps={docAnnotationProps(node, 'mermaid', anchorOffsets)} />;
  }
  return (
    <DocCodeBlock language={language} rawCode={rawCode} labels={codeLabels} anchorProps={docAnnotationProps(node, 'code', anchorOffsets)}>
      {children}
    </DocCodeBlock>
  );
}

function DocTable({ node, ...props }) {
  const { tableLabel, anchorOffsets } = useContext(DocRenderContext);
  return (
    <div className="dbp-table" tabIndex={0} role="region" aria-label={tableLabel} {...docAnnotationProps(node, 'table', anchorOffsets)}>
      <table {...props} />
    </div>
  );
}

function DocTh({ node, ...props }) {
  const { anchorOffsets } = useContext(DocRenderContext);
  return <th {...props} {...docAnnotationProps(node, 'cell', anchorOffsets)} />;
}

function DocTd({ node, ...props }) {
  const { anchorOffsets } = useContext(DocRenderContext);
  return <td {...props} {...docAnnotationProps(node, 'cell', anchorOffsets)} />;
}

const markdownComponents = {
  p: DocParagraph,
  li: DocListItem,
  a: DocAnchor,
  img: DocImage,
  h1: docHeading('h1'),
  h2: docHeading('h2'),
  h3: docHeading('h3'),
  h4: docHeading('h4'),
  h5: docHeading('h5'),
  h6: docHeading('h6'),
  th: DocTh,
  td: DocTd,
  pre: DocPre,
  code: DocCode,
  table: DocTable,
};

function renderActionFeedbackLabel(state, defaultLabel, t) {
  if (!state) return defaultLabel;
  const tone = state === 'failed' ? 'critical' : 'pass';
  const text = state === 'copied'
    ? t('copied')
    : state === 'failed'
      ? t('composerUnavailable')
      : t('insertedFeedback');
  return (
    <>
      <span className="dsh-sdot" data-tone={tone} aria-hidden="true" />
      <span>{text}</span>
    </>
  );
}

function AgentDocMetaCard({ docInfo, companions, onInsertSlash, onInsertDocRef, t }) {
  const [slashFeedback, setSlashFeedback] = useState('');
  const [refFeedback, setRefFeedback] = useState('');
  const [showRawFm, setShowRawFm] = useState(false);
  const slashTimerRef = useRef(0);
  const refTimerRef = useRef(0);

  useEffect(() => () => {
    if (slashTimerRef.current) clearTimeout(slashTimerRef.current);
    if (refTimerRef.current) clearTimeout(refTimerRef.current);
  }, []);

  if (docInfo.kind === 'markdown' && docInfo.frontmatterEntries.length === 0) return null;

  const flashButton = (setter, timerRef, result) => {
    Promise.resolve(result).then((outcome) => {
      const state = outcome === true || outcome === 'inserted'
        ? 'inserted'
        : outcome === 'copied'
          ? 'copied'
          : 'failed';
      setter(state);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = 0;
        setter('');
      }, 1400);
    });
  };

  if (docInfo.kind === 'markdown') {
    return (
      <div className="dbv-meta-card" data-doc-kind="markdown">
        <div className="dbv-meta-top">
          <span className="dbv-kind-pill">{t('kindMarkdown')}</span>
          <button type="button" className="dbv-meta-btn" onClick={() => setShowRawFm(v => !v)}>
            {t('frontmatterToggle')} ({docInfo.frontmatterEntries.length})
          </button>
        </div>
        {showRawFm && (
          <table className="dbv-fm-table">
            <tbody>
              {docInfo.frontmatterEntries.map(([k, v]) => (
                <tr key={k}>
                  <td>{k}</td>
                  <td>{Array.isArray(v) ? v.join(', ') : String(v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    );
  }

  const kindLabel = docInfo.kind === 'workflow'
    ? t('kindWorkflow')
    : docInfo.kind === 'skill'
      ? t('kindSkill')
      : t('kindRule');

  const triggerLabel = docInfo.kind === 'rule'
    ? (docInfo.trigger === 'always_on'
      ? t('triggerAlwaysOn')
      : docInfo.trigger === 'glob'
        ? t('triggerGlob')
        : t('triggerModelDecision'))
    : '';

  const slashDefaultLabel = docInfo.slashCommand
    ? t('insertSlash').replace('{cmd}', docInfo.slashCommand)
    : '';

  return (
    <div className="dbv-meta-card" data-doc-kind={docInfo.kind}>
      <div className="dbv-meta-top">
        <div className="dbv-meta-badges">
          <span className="dbv-kind-pill">{kindLabel}</span>
          {docInfo.slashCommand && <span className="dbv-slash-pill">{docInfo.slashCommand}</span>}
          {docInfo.turboAll && <span className="dbv-turbo-badge">{t('turboAllBadge')}</span>}
          {triggerLabel && <span className="dbv-trigger-pill">{triggerLabel}</span>}
          {Array.isArray(docInfo.globs) && docInfo.globs.map(g => (
            <span key={g} className="dbv-slash-pill">{g}</span>
          ))}
        </div>
        <div className="dbv-meta-actions">
          {docInfo.slashCommand && (
            <button
              type="button"
              className="dbv-meta-btn"
              data-feedback={slashFeedback || undefined}
              onClick={() => flashButton(setSlashFeedback, slashTimerRef, onInsertSlash(docInfo.slashCommand))}
            >
              {renderActionFeedbackLabel(slashFeedback, slashDefaultLabel, t)}
            </button>
          )}
          <button
            type="button"
            className="dbv-meta-btn"
            data-feedback={refFeedback || undefined}
            onClick={() => flashButton(setRefFeedback, refTimerRef, onInsertDocRef())}
          >
            {renderActionFeedbackLabel(refFeedback, t('insertRef'), t)}
          </button>
        </div>
      </div>
      {docInfo.description && <p className="dbv-meta-desc">{docInfo.description}</p>}
      {Array.isArray(companions) && companions.length > 0 && (
        <div className="dbv-meta-row">
          <span>{t('companionsLabel')}:</span>
          {companions.map(item => (
            <span key={item.dir} className="dbv-companion-pill" title={item.files?.join(', ')}>
              {item.dir}/ ({item.count})
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const TOGGLE_KEYS = ['enableAgentDocCards', 'enableCarousel', 'enableAnnotations', 'defaultShowToc'];
const noSubscription = () => () => {};

function encodeSidebarToggles(betterSidebar) {
  try {
    const raw = betterSidebar?.getSnapshot?.()?.prefs?.pluginSettings?.[VIEWER_ID];
    if (!raw || typeof raw !== 'object') return '_|_|_|_';
    return TOGGLE_KEYS.map(k => (typeof raw[k] === 'boolean' ? (raw[k] ? '1' : '0') : '_')).join('|');
  } catch {
    return '_|_|_|_';
  }
}

function decodeSidebarToggles(encoded) {
  const parts = String(encoded ?? '_|_|_|_').split('|');
  const out = {};
  for (let i = 0; i < TOGGLE_KEYS.length; i += 1) {
    if (parts[i] === '1') out[TOGGLE_KEYS[i]] = true;
    else if (parts[i] === '0') out[TOGGLE_KEYS[i]] = false;
  }
  return out;
}

function useSidebarPluginSettings(betterSidebar) {
  const subscribe = useCallback((listener) => {
    if (typeof betterSidebar?.subscribe === 'function') return betterSidebar.subscribe(listener);
    if (typeof betterSidebar?.store?.subscribe === 'function') return betterSidebar.store.subscribe(listener);
    return noSubscription();
  }, [betterSidebar]);
  const getSnapshot = useCallback(() => encodeSidebarToggles(betterSidebar), [betterSidebar]);
  const encoded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => decodeSidebarToggles(encoded), [encoded]);
}

function resolveEffectiveSetting(sidebarToggles, hostConfig, key, fallback) {
  if (typeof sidebarToggles?.[key] === 'boolean') return sidebarToggles[key];
  if (typeof hostConfig?.[key] === 'boolean') return hostConfig[key];
  return fallback;
}

function computeRelativeWorkspacePath(filePath, cwd) {
  if (!filePath) return 'document.md';
  const normFile = String(filePath).replaceAll('\\', '/');
  if (!cwd) return normFile;
  const normCwd = String(cwd).replaceAll('\\', '/').replace(/\/+$/, '');
  if (normFile.toLowerCase().startsWith((normCwd + '/').toLowerCase())) {
    return normFile.slice(normCwd.length + 1);
  }
  return normFile;
}

function TocPopoverControl({ tocItems, tocOpen, setTocOpen, onSelectHeading, t }) {
  const wrapRef = useRef(null);
  const toggleBtnRef = useRef(null);

  useEffect(() => {
    if (!tocOpen) return undefined;
    const doc = wrapRef.current?.ownerDocument;
    if (!doc) return undefined;
    const onPointerDown = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setTocOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setTocOpen(false);
        toggleBtnRef.current?.focus?.();
      }
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown);
    };
  }, [tocOpen, setTocOpen]);

  return (
    <div className="dbv-toc-wrap" ref={wrapRef}>
      <button
        ref={toggleBtnRef}
        type="button"
        className="dbv-toc-toggle"
        aria-expanded={tocOpen}
        aria-haspopup="true"
        onClick={() => setTocOpen(v => !v)}
      >
        <span>{t('tocTitle')} ({tocItems.length})</span>
        <svg className="dbv-toc-caret" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <path d="M2 3.5 5 6.5l3-3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {tocOpen && (
        <div className="dbv-toc-popover" role="dialog" aria-label={t('tocTitle')}>
          <ul className="dbv-toc-list">
            {tocItems.map(item => (
              <li key={item.id} style={{ paddingInlineStart: `${(item.depth - 1) * 10}px` }}>
                <button
                  type="button"
                  className="dbv-toc-link"
                  title={item.text}
                  onClick={() => {
                    onSelectHeading(item.id);
                    setTocOpen(false);
                  }}
                >
                  {item.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function useViewerEditBridge(props, betterSidebar, selfViewerId) {
  const { path: filePath, line, largeFile, onToolbarState, onToolbarControls, onReload } = props;
  const CodeViewer = betterSidebar?.getFileViewers?.()?.find(v => v.id === 'code' && v.id !== selfViewerId)?.component;

  const [mode, setMode] = useState(() => (line !== undefined ? 'edit' : 'preview'));
  const canEdit = Boolean(CodeViewer) && !largeFile;
  const isEdit = mode === 'edit' && Boolean(CodeViewer);

  const codeDirtyRef = useRef({ path: filePath, active: isEdit, dirty: false, saving: false, pendingPreview: false, save: null });
  codeDirtyRef.current.active = isEdit;

  const switchMode = useCallback((nextMode) => {
    const bridge = codeDirtyRef.current;
    if (nextMode !== 'preview') {
      bridge.pendingPreview = false;
      setMode('edit');
      return;
    }
    if (!bridge.dirty) {
      bridge.pendingPreview = false;
      if (bridge.active) {
        bridge.active = false;
        onReload?.();
      }
      setMode('preview');
    } else if (typeof bridge.save === 'function') {
      bridge.pendingPreview = true;
      if (!bridge.saving) bridge.save();
    }
  }, [onReload]);

  const onEditToolbarState = useCallback((state) => {
    const bridge = codeDirtyRef.current;
    bridge.dirty = Boolean(state?.dirty);
    bridge.saving = state?.saveState === 'saving';
    onToolbarState?.({ ...state, modes: true, mode: 'edit' });
    if (bridge.pendingPreview && !bridge.dirty && !bridge.saving) {
      switchMode('preview');
    } else if (state?.saveState === 'error' || state?.error) {
      bridge.pendingPreview = false;
    }
  }, [onToolbarState, switchMode]);

  const onEditToolbarControls = useCallback((controls) => {
    codeDirtyRef.current.save = controls?.save ?? null;
    if (controls) onToolbarControls?.({ ...controls, setMode: switchMode });
    else if (codeDirtyRef.current.active) onToolbarControls?.(null);
  }, [onToolbarControls, switchMode]);

  useEffect(() => {
    if (codeDirtyRef.current.path !== filePath) {
      codeDirtyRef.current = { ...codeDirtyRef.current, path: filePath, dirty: false, saving: false, pendingPreview: false };
      setMode(line !== undefined ? 'edit' : 'preview');
    } else if (line !== undefined) {
      codeDirtyRef.current.pendingPreview = false;
      setMode('edit');
    }
  }, [line, filePath]);

  useEffect(() => {
    if (isEdit) return undefined;
    onToolbarState?.({
      modes: true,
      mode: 'preview',
      dirty: false,
      editable: canEdit,
      largeFile: Boolean(largeFile),
      saveState: 'idle',
    });
    onToolbarControls?.({
      setMode: switchMode,
      save: () => {},
      search: () => switchMode('edit'),
    });
    return () => {
      if (!codeDirtyRef.current.active) onToolbarControls?.(null);
    };
  }, [isEdit, canEdit, largeFile, onToolbarState, onToolbarControls, switchMode]);

  return { CodeViewer, isEdit, switchMode, onEditToolbarState, onEditToolbarControls };
}

function useWorkspaceComposerDelivery({ ctx, pluginCtx, rootCtx, scope, filePath, fallbackName = 'document.md' }) {
  const composerContexts = useMemo(
    () => [ctx, pluginCtx, rootCtx].filter(Boolean),
    [ctx, pluginCtx, rootCtx],
  );
  const relativePath = useMemo(
    () => computeRelativeWorkspacePath(filePath || fallbackName, scope?.cwd),
    [filePath, fallbackName, scope?.cwd],
  );
  const deliverTextOrCopy = useCallback(async (text) => {
    if (insertTextIntoComposer(composerContexts, scope?.sessionId, text)) return 'inserted';
    if (await copyTextFallback(text.trim())) return 'copied';
    return 'failed';
  }, [composerContexts, scope?.sessionId]);
  const deliverRefOrCopy = useCallback(async (refSpec) => {
    if (insertQuoteReferenceIntoComposer(composerContexts, scope?.sessionId, refSpec)) return 'inserted';
    const { payload } = formatQuoteReferencePayload(refSpec ?? {});
    if (payload && await copyTextFallback(payload)) return 'copied';
    return 'failed';
  }, [composerContexts, scope?.sessionId]);
  return { relativePath, deliverTextOrCopy, deliverRefOrCopy };
}

export function BetterHtmlViewer(props) {
  const { ctx, pluginCtx, rootCtx, scope, path: filePath, content = '', toolbar, t: rawT } = props;
  const betterSidebar = props.betterSidebar ?? readClientService(ctx, 'betterSidebar') ?? readClientService(pluginCtx, 'betterSidebar') ?? readClientService(rootCtx, 'betterSidebar');
  const t = typeof rawT === 'function' ? rawT : defaultT;
  const { CodeViewer, isEdit, switchMode, onEditToolbarState, onEditToolbarControls } = useViewerEditBridge(props, betterSidebar, VIEWER_HTML_ID);
  const { relativePath, deliverTextOrCopy } = useWorkspaceComposerDelivery({
    ctx,
    pluginCtx,
    rootCtx,
    scope,
    filePath,
    fallbackName: 'preview.html',
  });
  const title = filePath?.split(/[\\/]/).pop() || 'HTML';

  return (
    <>
      <ManagedStyle styleId="dsh-better-view" cssText={fullViewCss} />
      {toolbar !== 'host' && (
        <div className="dbv-self-toolbar">
          <strong>{title}</strong>
          <div className="dbp-seg">
            <button type="button" className={!isEdit ? 'is-active' : undefined} onClick={() => switchMode('preview')}>{t('modePreview')}</button>
            <button type="button" className={isEdit ? 'is-active' : undefined} onClick={() => switchMode('edit')}>{t('modeEdit')}</button>
          </div>
        </div>
      )}
      {isEdit ? (
        <CodeViewer
          {...props}
          viewerId="code"
          onToolbarState={onEditToolbarState}
          onToolbarControls={onEditToolbarControls}
        />
      ) : (
        <HtmlPreviewSurface
          content={content}
          filePath={filePath}
          relativePath={relativePath}
          scope={scope}
          betterSidebar={betterSidebar}
          onRequestFix={deliverTextOrCopy}
          hidden={false}
          t={t}
        />
      )}
    </>
  );
}

export function BetterDocViewer(props) {
  const {
    ctx,
    pluginCtx,
    rootCtx,
    scope,
    path: filePath,
    content = '',
    toolbar,
    visible = true,
    t: rawT,
  } = props;

  const betterSidebar = props.betterSidebar ?? readClientService(ctx, 'betterSidebar') ?? readClientService(pluginCtx, 'betterSidebar') ?? readClientService(rootCtx, 'betterSidebar');
  const t = typeof rawT === 'function' ? rawT : defaultT;
  const { CodeViewer, isEdit, switchMode, onEditToolbarState, onEditToolbarControls } = useViewerEditBridge(props, betterSidebar, VIEWER_ID);

  const sidebarToggles = useSidebarPluginSettings(betterSidebar);
  const [hostConfig, setHostConfig] = useState(null);
  const [companions, setCompanions] = useState([]);

  const defaultShowToc = resolveEffectiveSetting(sidebarToggles, hostConfig, 'defaultShowToc', false);
  const [manualTocState, setManualTocState] = useState({ path: filePath, value: null });
  const tocOpen = manualTocState.path === filePath && manualTocState.value !== null
    ? manualTocState.value
    : defaultShowToc;
  const setTocOpen = useCallback((nextOrUpdater) => {
    setManualTocState((prev) => {
      const base = prev.path === filePath && prev.value !== null ? prev.value : defaultShowToc;
      const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(base) : Boolean(nextOrUpdater);
      return { path: filePath, value: next };
    });
  }, [filePath, defaultShowToc]);

  const previewRef = useRef(null);
  const articleRef = useRef(null);

  const docInfo = useMemo(() => classifyDocument(filePath, content), [filePath, content]);

  // Fetch host volatile Config for all doc kinds, plus companion dirs for Skill / Workflow documents.
  useEffect(() => {
    if (isEdit || !visible) return undefined;
    if (docInfo.kind !== 'skill' && docInfo.kind !== 'workflow') {
      setCompanions([]);
    }
    if (typeof fetch !== 'function') return undefined;
    let cancelled = false;
    const url = resolveHostApiUrl(betterSidebar ? { betterSidebar } : ctx, 'better-view/api/doc-meta');
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: scope?.sessionId,
        path: filePath,
        cwd: scope?.cwd,
        kind: docInfo.kind,
      }),
    })
      .then(r => (r?.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data?.ok) return;
        if (data.config && typeof data.config === 'object') {
          setHostConfig(data.config);
        }
        if (docInfo.kind === 'skill' || docInfo.kind === 'workflow') {
          setCompanions(Array.isArray(data.companions) ? data.companions : []);
        } else {
          setCompanions([]);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isEdit, visible, docInfo.kind, filePath, scope?.sessionId, scope?.cwd, betterSidebar, ctx]);

  const showAgentCards = resolveEffectiveSetting(sidebarToggles, hostConfig, 'enableAgentDocCards', true);
  const enableCarousel = resolveEffectiveSetting(sidebarToggles, hostConfig, 'enableCarousel', true);
  const showAnnotations = resolveEffectiveSetting(sidebarToggles, hostConfig, 'enableAnnotations', true);

  const { relativePath, deliverTextOrCopy, deliverRefOrCopy } = useWorkspaceComposerDelivery({
    ctx,
    pluginCtx,
    rootCtx,
    scope,
    filePath,
    fallbackName: 'document.md',
  });

  const openFile = useMemo(() => {
    if (!betterSidebar?.openFile || !scope?.sessionId) return undefined;
    return ({ path: relPath, line: targetLine, lineEnd }) => {
      if (betterSidebar.isTabEnabled?.('editor') === false) throw new Error('Editor disabled');
      const opts = targetLine === undefined ? undefined : (lineEnd === undefined ? { line: targetLine } : { line: targetLine, lineEnd });
      betterSidebar.openFile(scope, relPath, undefined, opts);
    };
  }, [betterSidebar, scope]);

  const scrollToFragment = useCallback((targetId) => {
    const preview = previewRef.current;
    const article = articleRef.current;
    if (!preview || !article || !targetId) return false;
    const targetEl = findElementByIdIn(article, targetId);
    if (!targetEl) return false;
    const sticky = preview.querySelector('.dbv-annotations');
    const visibleTop = sticky
      ? Math.max(preview.getBoundingClientRect().top, sticky.getBoundingClientRect().bottom)
      : preview.getBoundingClientRect().top;
    preview.scrollTop += targetEl.getBoundingClientRect().top - visibleTop - 10;
    focusScrolledTarget(targetEl);
    return true;
  }, []);

  const prefix = 'dbv-' + useId().replace(/[^a-zA-Z0-9_-]/g, '') + '-';
  const tocItems = useMemo(() => extractTocItems(docInfo.body, prefix), [docInfo.body, prefix]);
  const tocControl = tocItems.length >= 2 ? (
    <TocPopoverControl
      tocItems={tocItems}
      tocOpen={tocOpen && !isEdit}
      setTocOpen={setTocOpen}
      onSelectHeading={scrollToFragment}
      t={t}
    />
  ) : null;

  return (
    <>
      <ManagedStyle styleId="dsh-better-view" cssText={fullViewCss} />
      {toolbar !== 'host' && (
        <div className="dbv-self-toolbar">
          <strong>{docInfo.title}</strong>
          <div className="dbp-seg">
            <button type="button" className={!isEdit ? 'is-active' : undefined} onClick={() => switchMode('preview')}>{t('modePreview')}</button>
            <button type="button" className={isEdit ? 'is-active' : undefined} onClick={() => switchMode('edit')}>{t('modeEdit')}</button>
          </div>
        </div>
      )}
      {isEdit && (
        <CodeViewer
          {...props}
          viewerId="code"
          onToolbarState={onEditToolbarState}
          onToolbarControls={onEditToolbarControls}
        />
      )}
      <section className="dbv-preview" ref={previewRef} tabIndex={0} aria-label={docInfo.title} hidden={isEdit}>
        {showAnnotations ? (
          <DocAnnotationsBar
            articleRef={articleRef}
            previewRef={previewRef}
            rawMarkdown={content}
            relativePath={relativePath}
            onQuoteAnchor={anchor => deliverRefOrCopy({
              relativePath,
              lineStart: anchor.lineStart,
              lineEnd: anchor.lineEnd,
              quote: anchor.quote,
            })}
            onInsertBatch={batchText => deliverTextOrCopy(batchText)}
            trailingSlot={tocControl}
            suppressHover={tocOpen || isEdit}
            t={t}
          />
        ) : (tocControl && (
          <div className="dbv-annotations dbv-toc-only-bar">
            <div className="dbv-annotation-toolbar dbv-toc-only-inner">
              {tocControl}
            </div>
          </div>
        ))}
        <div className="dbv-layout">
          <div className="dbv-main" data-annotations={String(showAnnotations)}>
            {showAgentCards && (
              <AgentDocMetaCard
                docInfo={docInfo}
                companions={companions}
                onInsertSlash={cmd => deliverTextOrCopy(`${cmd} `)}
                onInsertDocRef={() => deliverRefOrCopy({ relativePath })}
                t={t}
              />
            )}
            <RenderedDocument
              prefix={prefix}
              articleRef={articleRef}
              docInfo={docInfo}
              filePath={filePath}
              scope={scope}
              betterSidebar={betterSidebar}
              visible={visible && !isEdit}
              enableCarousel={enableCarousel}
              openFile={openFile}
              scrollToFragment={scrollToFragment}
              t={t}
            />
          </div>
        </div>
      </section>
    </>
  );
}

const RenderedDocument = memo(function RenderedDocument({
  prefix,
  articleRef,
  docInfo,
  filePath,
  scope,
  betterSidebar,
  visible,
  enableCarousel,
  openFile,
  scrollToFragment,
  t,
}) {
  const [mathChunk, requestMath] = useLazyChunk(docInfo.body, visible, loadMathChunk);
  const mermaidStore = useLazyChunkStore(docInfo.body, visible, loadMermaidChunk);
  const flowStore = useLazyChunkStore(docInfo.body, visible, loadFlowChunk);

  const codeLabels = useMemo(() => ({
    code: t('code'),
    codeBlock: t('codeBlock'),
    copy: t('copy'),
    copied: t('copied'),
    wrap: t('wrap'),
    unwrap: t('unwrap'),
  }), [t]);

  const mermaidLabels = useMemo(() => ({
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
  }), [t]);

  const flowLabels = useMemo(() => ({
    ...mermaidLabels,
    flowDiagram: t('flowDiagram'),
    flowDiagramError: t('flowDiagramError'),
  }), [mermaidLabels, t]);

  const anchorOffsets = useMemo(() => ({
    lineOffset: docInfo.bodyLineOffset,
    charOffset: docInfo.bodyCharOffset,
  }), [docInfo.bodyLineOffset, docInfo.bodyCharOffset]);

  const isWorkflow = docInfo.kind === 'workflow';
  const turboLabels = useMemo(() => ({
    all: t('turboAllBadge'),
    step: t('turboStepBadge'),
  }), [t]);

  const remarkPlugins = useMemo(() => [
    remarkGfm,
    remarkMath,
    [remarkDocHeadingSlugs, { prefix }],
    remarkDocAlerts,
    [remarkDocBadges, { isWorkflow, turboLabels }],
  ], [prefix, isWorkflow, turboLabels]);

  const slideRemarkPlugins = useMemo(() => [
    remarkGfm,
    remarkMath,
    remarkDocAlerts,
    [remarkDocBadges, { isWorkflow, turboLabels }],
  ], [isWorkflow, turboLabels]);

  const baseRehype = useMemo(() => [
    [rehypeDocMathAnchors, anchorOffsets],
    [rehypeHighlight, {
      languages: common,
      detect: false,
      ignoreMissing: true,
      plainText: ['mermaid', 'mermaidjs', 'mmd', 'flow-diagram', 'agy-flow', 'math', 'carousel'],
    }],
  ], [anchorOffsets]);

  const rehypePlugins = useMemo(() => (mathChunk
    ? [[rehypeDocMathAnchors, anchorOffsets], [mathChunk.rehypeKatex, { strict: 'ignore', throwOnError: false }], baseRehype[1]]
    : baseRehype), [mathChunk, anchorOffsets, baseRehype]);

  const renderContext = useMemo(() => ({
    openFile,
    scrollToFragment,
    workspaceCwd: scope?.cwd,
    filePath,
    scope,
    betterSidebar,
    prefix,
    codeLabels,
    mermaidLabels,
    flowLabels,
    tableLabel: t('table'),
    fileErrorLabel: t('fileUnavailable'),
    anchorOffsets,
    enableCarousel,
    requestMath,
    mermaidStore,
    flowStore,
    slideRemarkPlugins,
    rehypePlugins,
    t,
  }), [
    openFile, scrollToFragment, scope, filePath, betterSidebar, prefix,
    codeLabels, mermaidLabels, flowLabels, t, anchorOffsets, enableCarousel,
    requestMath, mermaidStore, flowStore, slideRemarkPlugins, rehypePlugins,
  ]);

  const rehypeOptions = useMemo(() => ({
    clobberPrefix: prefix,
    footnoteLabel: t('footnotes'),
    footnoteLabelProperties: { className: ['dbp-visually-hidden'] },
  }), [prefix, t]);

  return (
    <DocRenderContext.Provider value={renderContext}>
      {mathChunk && <ManagedStyle styleId="dsh-better-view-math" cssText={mathChunk.mathCss} />}
      <ChunkManagedStyle store={mermaidStore} styleId="dsh-better-shared-mermaid" selectCss={selectMermaidCss} />
      <ChunkManagedStyle store={flowStore} styleId="dsh-better-shared-flow" selectCss={selectFlowCss} />
      <article className="dbv-document" ref={articleRef}>
        <MemoizedDocMarkdown
          markdown={docInfo.body}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          remarkRehypeOptions={rehypeOptions}
          components={markdownComponents}
        />
      </article>
    </DocRenderContext.Provider>
  );
});

export function isCompatibleBetterSidebar(betterSidebar) {
  const version = betterSidebar?.version;
  if (
    typeof version !== 'string'
    || typeof betterSidebar.registerFileViewer !== 'function'
    || typeof betterSidebar.openFile !== 'function'
  ) {
    return false;
  }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return !(major === 0 && (minor < 32 || (minor === 32 && patch < 1)));
}

export function apply(ctx) {
  ctx.inject(['betterSidebar', 'locale'], (scope) => {
    const { betterSidebar } = scope;
    if (!isCompatibleBetterSidebar(betterSidebar)) return;

    scope.effect(() => scope.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }), 'dsh-better-view: dictionaries');
    scope.effect(() => () => {
      const mod = loadedMermaidModule;
      loadedMermaidModule = undefined;
      mod?.disposeMermaidFrame?.();
    }, 'dsh-better-view: mermaid sandbox cleanup');

    const t = scope.locale.bind(LOCALE_NS);
    scope.effect(() => betterSidebar.registerFileViewer({
      id: VIEWER_ID,
      title: () => t('viewerTitle'),
      icon: size => betterSidebar.fileIcon?.('README.md', size),
      exts: ['md', 'markdown', 'mdx'],
      priority: 20,
      fetchStrategy: 'fsRead',
      settings: {
        pluginToggles: [
          {
            key: 'enableAgentDocCards',
            title: () => t('settingAgentCardsTitle'),
            desc: () => t('settingAgentCardsDesc'),
            defaultValue: true,
          },
          {
            key: 'enableCarousel',
            title: () => t('settingCarouselTitle'),
            desc: () => t('settingCarouselDesc'),
            defaultValue: true,
          },
          {
            key: 'enableAnnotations',
            title: () => t('settingAnnotationsTitle'),
            desc: () => t('settingAnnotationsDesc'),
            defaultValue: true,
          },
          {
            key: 'defaultShowToc',
            title: () => t('settingTocTitle'),
            desc: () => t('settingTocDesc'),
            defaultValue: false,
          },
        ],
      },
      component: viewerProps => <BetterDocViewer betterSidebar={betterSidebar} pluginCtx={scope} rootCtx={ctx} t={t} {...viewerProps} />,
    }), 'dsh-better-view: markdown & workflow viewer');

    scope.effect(() => betterSidebar.registerFileViewer({
      id: VIEWER_HTML_ID,
      title: () => t('htmlViewerTitle'),
      icon: size => betterSidebar.fileIcon?.('index.html', size),
      exts: ['html', 'htm'],
      priority: 20,
      fetchStrategy: 'fsRead',
      component: viewerProps => <BetterHtmlViewer betterSidebar={betterSidebar} pluginCtx={scope} rootCtx={ctx} t={t} {...viewerProps} />,
    }), 'dsh-better-view: interactive html & workflow viewer');
  });
}
