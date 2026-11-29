import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { resolveDocImageSrc } from './workspace-media.js';

function isHostDarkTheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme') === true;
}

function useHostDarkTheme() {
  const [dark, setDark] = useState(isHostDarkTheme);
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || !document.body) return undefined;
    const observer = new MutationObserver(() => setDark(isHostDarkTheme()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

const THEME_TOKEN_CSS = `
:where(:root) {
  color-scheme: light;
  --background: #ffffff;
  --content: #f8fafc;
  --card: #f8fafc;
  --sidebar: #f1f5f9;
  --card-border: #d0d7de;
  --border: #94a3b8;
  --foreground: #1f2328;
  --muted-foreground: #57606a;
  --placeholder: #8c959f;
  --code-foreground: #0550ae;
  --primary: #2563eb;
  --primary-foreground: #ffffff;
  --secondary: #eef2f6;
  --secondary-foreground: #1f2328;
  --accent: #e0e7ff;
  --accent-foreground: #1e40af;
  --muted: #f1f5f9;
  --link: #0969da;
  --success: #16a34a;
  --warning: #d97706;
  --error: #dc2626;
  --chart-1: #2563eb;
  --chart-2: #7c3aed;
  --chart-3: #0891b2;
  --chart-4: #16a34a;
  --chart-5: #d97706;
  --chart-6: #e11d48;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --border-radius-md: 8px;
  --border-radius-lg: 12px;
  --color-background-primary: var(--background);
  --color-background-secondary: var(--card);
  --color-background-tertiary: var(--secondary);
  --color-background-info: color-mix(in srgb, var(--primary) 12%, var(--background));
  --color-background-success: color-mix(in srgb, var(--success) 12%, var(--background));
  --color-background-warning: color-mix(in srgb, var(--warning) 12%, var(--background));
  --color-background-danger: color-mix(in srgb, var(--error) 12%, var(--background));
  --color-text-primary: var(--foreground);
  --color-text-secondary: var(--muted-foreground);
  --color-text-tertiary: var(--placeholder);
  --color-text-info: var(--primary);
  --color-text-success: var(--success);
  --color-text-warning: var(--warning);
  --color-text-danger: var(--error);
  --color-border-primary: var(--border);
  --color-border-secondary: var(--card-border);
  --color-border-tertiary: color-mix(in srgb, var(--card-border) 68%, transparent);
  --bg: var(--background);
  --fg: var(--foreground);
  --surface: var(--card);
}
:where(:root.dark) {
  color-scheme: dark;
  --background: #0d1117;
  --content: #131922;
  --card: #161b22;
  --sidebar: #0f141b;
  --card-border: #30363d;
  --border: #6e7681;
  --foreground: #e6edf3;
  --muted-foreground: #8b949e;
  --placeholder: #6e7681;
  --code-foreground: #79c0ff;
  --primary: #58a6ff;
  --primary-foreground: #0d1117;
  --secondary: #21262d;
  --secondary-foreground: #c9d1d9;
  --accent: #1f3252;
  --accent-foreground: #93c5fd;
  --muted: #161b22;
  --link: #58a6ff;
  --success: #3fb950;
  --warning: #d29922;
  --error: #f85149;
  --chart-1: #58a6ff;
  --chart-2: #a78bfa;
  --chart-3: #22d3ee;
  --chart-4: #4ade80;
  --chart-5: #fbbf24;
  --chart-6: #fb7185;
}
:where(html) {
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  color: var(--foreground);
  background: var(--background);
}
:where(body) {
  margin: 0;
}
`.trim();

function buildBridgeScript(channelId, initialDark) {
  return `(function(){
  var CHANNEL=${JSON.stringify(channelId)};
  var root=document.documentElement;
  function setTheme(dark,emit){
    root.classList.toggle('dark',!!dark);
    root.classList.toggle('light',!dark);
    if(emit){try{window.dispatchEvent(new Event('themechange'));}catch(_){}}
  }
  setTheme(${initialDark ? 'true' : 'false'},false);
  window.addEventListener('message',function(ev){
    var d=ev&&ev.data;
    if(d&&d.type==='dbv-html-theme'&&d.channel===CHANNEL){setTheme(d.dark,true);}
  });
  var lastSentW=0,lastSentH=0,raf=0,throttleTimer=0;
  function measure(){
    raf=0;
    throttleTimer=0;
    var docEl=document.documentElement,body=document.body;
    if(!docEl)return;
    var winW=window.innerWidth||docEl.clientWidth||0;
    var detected=0;
    var svgs=document.querySelectorAll('svg');
    for(var i=0;i<svgs.length;i++){
      var svg=svgs[i];
      var vb=(svg.getAttribute('viewBox')||'').trim().split(/[\\s,]+/);
      var rawAttrW=svg.getAttribute('width')||'';
      var attrW=rawAttrW.indexOf('%')===-1?parseFloat(rawAttrW):0;
      var vw=Math.max(vb.length===4?parseFloat(vb[2]):0,attrW||0);
      if(vw>=420&&vw<=2400){
        var par=svg.parentElement;
        if(par&&vb.length===4){
          try{
            var scs=window.getComputedStyle(svg),pcs=window.getComputedStyle(par);
            if(scs.position==='absolute'&&pcs.position==='relative'){
              var hasFixedAbsSibling=false;
              for(var k=0;k<par.children.length;k++){
                var sib=par.children[k];
                if(sib!==svg&&window.getComputedStyle(sib).position==='absolute'){hasFixedAbsSibling=true;break;}
              }
              if(hasFixedAbsSibling&&par.style.maxWidth!==vw+'px'){
                par.style.maxWidth=vw+'px';
                par.style.marginInline='auto';
              }
            }
          }catch(_){}
        }
        var sr=svg.getBoundingClientRect();
        var pad=(winW>0&&sr.width>0&&winW>=sr.width&&winW-sr.width<=80)?Math.round(winW-sr.width):0;
        if(vw+pad>detected)detected=Math.ceil(vw+pad);
      }
    }
    var scrollW=Math.max(docEl.scrollWidth||0,body?body.scrollWidth||0:0);
    if(scrollW>winW+2&&scrollW>detected)detected=scrollW;
    var natW=detected>0?Math.min(2400,Math.ceil(detected)):Math.ceil(scrollW||winW||0);
    var rawH=Math.max(docEl.scrollHeight||0,body?Math.max(body.scrollHeight||0,body.offsetHeight||0):0);
    var natH=Math.ceil(rawH>0?rawH:0);
    if((natW>0&&Math.abs(natW-lastSentW)>1)||(natH>0&&Math.abs(natH-lastSentH)>4)){
      lastSentW=natW;
      lastSentH=natH;
      try{window.parent.postMessage({type:'dbv-html-metrics',channel:CHANNEL,naturalWidth:natW,naturalHeight:natH},'*');}catch(_){}
    }
  }
  function schedule(){
    if(raf||throttleTimer)return;
    throttleTimer=setTimeout(function(){
      throttleTimer=0;
      raf=requestAnimationFrame(measure);
    },50);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',measure);
  else raf=requestAnimationFrame(measure);
  window.addEventListener('load',measure);
  window.addEventListener('resize',schedule);
  if(typeof ResizeObserver==='function'){
    var ro=new ResizeObserver(schedule);
    ro.observe(root);
    if(document.body)ro.observe(document.body);
    else document.addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);});
  }
})();`.replace(/<\/script/gi, '\\x3C/script');
}

function rewriteLocalHtmlImages(rawHtml, mediaOpts) {
  if (!mediaOpts?.scope?.cwd || !mediaOpts?.scope?.sessionId) return rawHtml;
  return rawHtml.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, (full, prefix, quote, rawSrc) => {
    const trimmed = rawSrc.trim();
    if (!trimmed || /^(?:https?:|data:|blob:|#|\/\/|javascript:)/i.test(trimmed)) return full;
    const resolved = resolveDocImageSrc(trimmed, mediaOpts);
    return resolved ? `${prefix}${quote}${resolved}${quote}` : full;
  });
}

export function buildAugmentedHtmlDocument(rawHtml, { dark = false, channelId = 'dbv', filePath, scope, betterSidebar } = {}) {
  const source = rewriteLocalHtmlImages(typeof rawHtml === 'string' ? rawHtml : '', { filePath, scope, betterSidebar });
  const injection = `<style data-dbv-theme>${THEME_TOKEN_CSS}</style><script data-dbv-bridge>${buildBridgeScript(channelId, dark)}</script>`;

  const headMatch = /<head\b[^>]*>/i.exec(source);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return source.slice(0, at) + injection + source.slice(at);
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(source);
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length;
    return `${source.slice(0, at)}<head>${injection}</head>${source.slice(at)}`;
  }
  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(source);
  if (doctypeMatch) {
    const at = doctypeMatch.index + doctypeMatch[0].length;
    return `${source.slice(0, at)}<html><head><meta charset="utf-8">${injection}</head><body>${source.slice(at)}</body></html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${injection}</head><body>${source}</body></html>`;
}

function trapHtmlModalTabFocus(event, modal) {
  if (!modal) return;
  const controls = [...modal.querySelectorAll('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')];
  if (controls.length === 0) return;
  const first = controls[0];
  const last = controls[controls.length - 1];
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const outside = !modal.contains(active);
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault();
    last.focus?.({ preventScroll: true });
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault();
    first.focus?.({ preventScroll: true });
  }
}

function HtmlSandboxedStage({ htmlSource, dark, filePath, scope, betterSidebar, scaleMode, allowUpscale = false, className }) {
  const channelId = 'dbv-html-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const stageRef = useRef(null);
  const iframeRef = useRef(null);
  const darkRef = useRef(dark);
  darkRef.current = dark;

  const [metrics, setMetrics] = useState({ width: 0, height: 0 });
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });

  const augmentedHtml = useMemo(() => buildAugmentedHtmlDocument(htmlSource, {
    dark: darkRef.current,
    channelId,
    filePath,
    scope,
    betterSidebar,
  }), [htmlSource, channelId, filePath, scope, betterSidebar]);

  useEffect(() => {
    setMetrics({ width: 0, height: 0 });
  }, [augmentedHtml]);

  const syncIframeTheme = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'dbv-html-theme', channel: channelId, dark: darkRef.current },
      '*',
    );
  }, [channelId]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') return undefined;
    const blobUrl = URL.createObjectURL(new Blob([augmentedHtml], { type: 'text/html;charset=utf-8' }));
    iframe.src = blobUrl;
    return () => {
      URL.revokeObjectURL(blobUrl);
    };
  }, [augmentedHtml]);

  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage({ type: 'dbv-html-theme', channel: channelId, dark }, '*');
  }, [dark, channelId]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onMessage = (event) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      if (event.origin !== 'null' && event.origin !== '') return;
      const data = event.data;
      if (data?.type === 'dbv-html-metrics' && data.channel === channelId) {
        const nextW = Number.isFinite(data.naturalWidth) ? Math.round(data.naturalWidth) : 0;
        const nextH = Number.isFinite(data.naturalHeight) ? Math.round(data.naturalHeight) : 0;
        setMetrics((prev) => {
          const width = nextW > 0 ? nextW : prev.width;
          const height = nextH > 0 ? nextH : prev.height;
          return prev.width === width && prev.height === height ? prev : { width, height };
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [channelId]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const measureStage = () => {
      const style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null;
      const padX = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 0;
      const padY = style ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0) : 0;
      setStageSize({
        width: Math.max(0, Math.floor(el.clientWidth - padX)),
        height: Math.max(0, Math.floor(el.clientHeight - padY)),
      });
    };
    measureStage();
    const ro = new ResizeObserver(measureStage);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const naturalWidth = metrics.width;
  const naturalHeight = metrics.height;
  let scale = 1;
  if (scaleMode === 'fit' && stageSize.width > 0 && naturalWidth > 0) {
    if (naturalWidth > stageSize.width + 2) {
      scale = Math.max(0.32, stageSize.width / naturalWidth);
    } else if (allowUpscale && stageSize.height > 0 && naturalHeight > 0) {
      scale = Math.min(1.85, stageSize.width / naturalWidth, stageSize.height / naturalHeight);
      if (scale < 1.04) scale = 1;
    }
  }
  const isScaled = Math.abs(scale - 1) > 0.01;
  const baseWidth = isScaled ? naturalWidth : (scaleMode === 'actual' && naturalWidth > stageSize.width ? naturalWidth : 0);

  const frameStyle = isScaled
    ? {
      width: `${naturalWidth}px`,
      height: stageSize.height > 0 ? `${Math.ceil(stageSize.height / scale)}px` : '100%',
      transform: `scale(${scale})`,
      transformOrigin: 'top left',
    }
    : {
      width: baseWidth > 0 ? `${baseWidth}px` : '100%',
      height: '100%',
    };

  const wrapStyle = isScaled
    ? {
      width: `${Math.floor(naturalWidth * scale)}px`,
      height: stageSize.height > 0 ? `${stageSize.height}px` : '100%',
      marginInline: 'auto',
      overflow: 'hidden',
    }
    : {
      width: baseWidth > 0 ? `${baseWidth}px` : '100%',
      height: '100%',
    };

  return (
    <div
      ref={stageRef}
      className={className}
      data-scale-mode={scaleMode}
    >
      <div className="dbv-html-frame-wrap" style={wrapStyle}>
        <iframe
          ref={iframeRef}
          className="dbv-html-frame"
          sandbox="allow-scripts"
          title={filePath || 'HTML Preview'}
          style={frameStyle}
          onLoad={syncIframeTheme}
        />
      </div>
    </div>
  );
}

export function HtmlPreviewSurface({ content, filePath, scope, betterSidebar, hidden, t }) {
  const dark = useHostDarkTheme();
  const [scaleMode, setScaleMode] = useState('fit');
  const [zoomOpen, setZoomOpen] = useState(false);
  const modalRef = useRef(null);
  const closeBtnRef = useRef(null);

  useEffect(() => {
    if (hidden) setZoomOpen(false);
  }, [hidden]);

  const closeZoom = useCallback(() => setZoomOpen(false), []);

  useEffect(() => {
    if (!zoomOpen || typeof window === 'undefined') return undefined;
    const prevFocused = typeof document !== 'undefined' && typeof document.activeElement?.focus === 'function'
      ? document.activeElement
      : null;
    closeBtnRef.current?.focus?.({ preventScroll: true });
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeZoom();
      } else if (e.key === 'Tab') {
        trapHtmlModalTabFocus(e, modalRef.current);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      prevFocused?.focus?.({ preventScroll: true });
    };
  }, [zoomOpen, closeZoom]);

  return (
    <section className="dbv-preview dbv-html-preview" aria-label={filePath || 'HTML Preview'} hidden={hidden}>
      <div className="dbv-annotations dbv-html-bar">
        <div className="dbv-annotation-toolbar">
          <span className="dbv-annotation-summary">
            <strong>{t('htmlViewerBadge')}</strong>
          </span>
          <div className="dbv-toolbar-trailing">
            <div className="dbp-seg" role="group" aria-label={t('htmlViewerBadge')}>
              <button
                type="button"
                className={scaleMode === 'fit' ? 'is-active' : undefined}
                aria-pressed={scaleMode === 'fit'}
                onClick={() => setScaleMode('fit')}
              >
                {t('htmlFitWidth')}
              </button>
              <button
                type="button"
                className={scaleMode === 'actual' ? 'is-active' : undefined}
                aria-pressed={scaleMode === 'actual'}
                onClick={() => setScaleMode('actual')}
              >
                {t('htmlActualSize')}
              </button>
            </div>
            <button type="button" className="dbp-code-btn" onClick={() => setZoomOpen(true)}>
              {t('mermaidZoom')}
            </button>
          </div>
        </div>
      </div>

      {!hidden && (
        <HtmlSandboxedStage
          htmlSource={content}
          dark={dark}
          filePath={filePath}
          scope={scope}
          betterSidebar={betterSidebar}
          scaleMode={scaleMode}
          className="dbv-html-stage"
        />
      )}

      {zoomOpen && !hidden && typeof document !== 'undefined' && document.body && createPortal(
        <div
          ref={modalRef}
          className="dbv-html-modal"
          role="dialog"
          aria-modal="true"
          aria-label={filePath || t('htmlViewerTitle')}
          onClick={(e) => { if (e.target === e.currentTarget) closeZoom(); }}
        >
          <div className="dbv-html-modal-card">
            <div className="dbp-code-header">
              <span className="dbp-code-lang">{filePath?.split(/[\\/]/).pop() || t('htmlViewerTitle')}</span>
              <div className="dbp-code-actions">
                <button type="button" ref={closeBtnRef} className="dbp-code-btn" onClick={closeZoom}>
                  {t('mermaidClose')}
                </button>
              </div>
            </div>
            <HtmlSandboxedStage
              htmlSource={content}
              dark={dark}
              filePath={filePath}
              scope={scope}
              betterSidebar={betterSidebar}
              scaleMode="fit"
              allowUpscale={true}
              className="dbv-html-stage dbv-html-modal-stage"
            />
          </div>
        </div>,
        document.body,
      )}
    </section>
  );
}
