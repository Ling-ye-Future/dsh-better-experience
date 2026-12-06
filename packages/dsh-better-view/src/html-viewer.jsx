import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRafCoalescer } from '@local/dsh-better-shared/client';
import { useHostDarkTheme } from '@local/dsh-better-shared/stage-modal';
import { resolveDocImageSrc } from './workspace-media.js';

export const MAX_HTML_WIDTH = 2400;
export const MAX_HTML_HEIGHT = 24_000;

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
`.replace(/\r?\n\s*/g, ' ').trim();

function buildBridgeScript(channelId, initialDark, surfaceMode = 'inline') {
  const raw = `(function(){
  var CHANNEL=${JSON.stringify(channelId)};
  var SURFACE=${JSON.stringify(surfaceMode)};
  var root=document.documentElement;
  if(root)root.setAttribute('data-dbv-surface',SURFACE);
  var errCount=0,seenErr={};
  function reportErr(msg,line,col){
    if(!msg||errCount>=3)return;
    var clean=String(msg).trim().slice(0,320);
    var key=clean+'@'+(line||0);
    if(seenErr[key])return;
    seenErr[key]=1;
    errCount++;
    try{window.parent.postMessage({type:'dbv-html-error',channel:CHANNEL,message:clean,line:line>0?line:0,col:col>0?col:0},'*');}catch(_){}
  }
  window.addEventListener('error',function(ev){
    if(!ev)return;
    var t=ev.target;
    if(t&&t!==window&&t.tagName){
      var url=t.src||t.href||'';
      if(url)reportErr('Failed to load external '+String(t.tagName).toLowerCase()+': '+url,0,0);
      return;
    }
    var msg=ev.message||(ev.error&&ev.error.message)||'Uncaught script error';
    reportErr(msg,ev.lineno||0,ev.colno||0);
  },true);
  window.addEventListener('unhandledrejection',function(ev){
    var r=ev&&ev.reason;
    var msg=(r&&r.message)||String(r||'Unhandled promise rejection');
    reportErr(msg,0,0);
  });
  function setTheme(dark,emit){
    if(!root)return;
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
    var winH=window.innerHeight||docEl.clientHeight||0;
    var scrollY=window.scrollY||window.pageYOffset||0;
    var explicitMinW=parseFloat(docEl.getAttribute('data-dbv-min-width')||'0');
    var detected=explicitMinW>0?Math.ceil(explicitMinW):0;
    var maxSvgBottom=0;
    var pendingParWrites=[];
    var svgs=document.querySelectorAll('svg');
    for(var i=0;i<svgs.length;i++){
      var svg=svgs[i];
      var sr=svg.getBoundingClientRect();
      if(sr.height>0){
        var sb=sr.bottom+scrollY;
        if(sb>maxSvgBottom)maxSvgBottom=sb;
      }
      var vb=(svg.getAttribute('viewBox')||'').trim().split(/[\\s,]+/);
      var rawAttrW=svg.getAttribute('width')||'';
      var attrW=rawAttrW.indexOf('%')===-1?parseFloat(rawAttrW):0;
      var vw=Math.max(vb.length===4?parseFloat(vb[2]):0,attrW||0);
      if(vw>=420&&vw<=2400){
        var par=svg.parentElement;
        var skipFluidOverlay=svg.hasAttribute('data-dbv-fluid-svg');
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
                pendingParWrites.push({par:par,vw:vw});
              }else if(!hasFixedAbsSibling){
                skipFluidOverlay=true;
              }
            }
          }catch(_){}
        }
        if(!skipFluidOverlay){
          var pad=(winW>0&&sr.width>0&&winW>=sr.width&&winW-sr.width<=80)?Math.round(winW-sr.width):0;
          if(vw+pad>detected)detected=Math.ceil(vw+pad);
        }
      }
    }
    var scrollW=Math.max(docEl.scrollWidth||0,body?body.scrollWidth||0:0);
    if(scrollW>winW+1&&scrollW>detected)detected=scrollW;
    var natW=detected>0?Math.min(2400,Math.ceil(detected)):0;
    var bodyH=maxSvgBottom;
    if(body){
      var bcs=window.getComputedStyle?window.getComputedStyle(body):null;
      var bm=bcs?(parseFloat(bcs.marginTop)||0)+(parseFloat(bcs.marginBottom)||0):0;
      var bh=Math.max(body.scrollHeight||0,body.offsetHeight||0)+bm;
      if(bh>bodyH)bodyH=bh;
    }
    var docH=docEl.scrollHeight||0;
    for(var w=0;w<pendingParWrites.length;w++){
      var wp=pendingParWrites[w];
      par=wp.par;vw=wp.vw;
      if(par.style.maxWidth!==vw+'px'){
        par.style.maxWidth=vw+'px';
        par.style.marginInline='auto';
      }
    }
    var rawH=docH>winH+2?Math.max(docH,bodyH):(bodyH>0?bodyH:docH);
    var natH=Math.min(${MAX_HTML_HEIGHT},Math.ceil(rawH>0?rawH:0));
    var wChanged=natW>0&&Math.abs(natW-lastSentW)>1;
    var hChanged=natH>0&&Math.abs(natH-lastSentH)>2;
    if(wChanged||hChanged){
      if(wChanged)lastSentW=natW;
      if(hChanged)lastSentH=natH;
      try{window.parent.postMessage({type:'dbv-html-metrics',channel:CHANNEL,naturalWidth:lastSentW,naturalHeight:lastSentH},'*');}catch(_){}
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
})();`;
  return raw.replace(/\r?\n\s*/g, ' ').replace(/<\/script/gi, '\\x3C/script').trim();
}

function extractSafeLocalImgSource(resolvedUrl) {
  if (typeof resolvedUrl !== 'string' || !resolvedUrl) return null;
  if (/^dsh-app:/i.test(resolvedUrl)) return 'dsh-app:';
  if (resolvedUrl.startsWith('/')) {
    const loc = typeof window !== 'undefined' ? window.location : null;
    if (loc?.protocol === 'dsh-app:') return 'dsh-app:';
    if (loc?.origin && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(loc.origin)) {
      return loc.origin;
    }
    return "'self'";
  }
  try {
    const parsed = new URL(resolvedUrl);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    ) {
      return parsed.origin;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

function buildOfflineCsp(extraImgSources = []) {
  const imgSrc = ['data:', 'blob:', ...extraImgSources].join(' ');
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src ${imgSrc}`,
    'font-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ') + ';';
}

function rewriteLocalHtmlImages(rawHtml, mediaOpts) {
  const imgSources = new Set();
  if (!mediaOpts?.scope?.cwd || !mediaOpts?.scope?.sessionId) {
    return { html: rawHtml, imgSources: [] };
  }
  const html = rawHtml.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, (full, prefix, quote, rawSrc) => {
    const trimmed = rawSrc.trim();
    if (!trimmed || /^(?:https?:|data:|blob:|#|\/\/|javascript:)/i.test(trimmed)) return full;
    const resolved = resolveDocImageSrc(trimmed, mediaOpts);
    if (!resolved) return full;
    const localOrigin = extractSafeLocalImgSource(resolved);
    if (localOrigin) imgSources.add(localOrigin);
    return `${prefix}${quote}${resolved}${quote}`;
  });
  return { html, imgSources: [...imgSources] };
}

function findTagEnd(source, start) {
  let quote = 0;
  for (let i = start; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (quote) {
      if (ch === quote) quote = 0;
    } else if (ch === 0x22 || ch === 0x27) {
      quote = ch;
    } else if (ch === 0x3e) {
      return i + 1;
    }
  }
  return -1;
}

function findHtmlInjectionTargets(source) {
  const lower = source.toLowerCase();
  let headEnd = -1;
  let htmlEnd = -1;
  let doctypeEnd = -1;
  let i = 0;
  const len = source.length;

  while (i < len) {
    const lt = source.indexOf('<', i);
    if (lt === -1) break;

    if (source.startsWith('<!--', lt)) {
      const close = source.indexOf('-->', lt + 4);
      i = close === -1 ? len : close + 3;
      continue;
    }

    if (lower.startsWith('<!doctype', lt)) {
      const after = lt + 9;
      if (after >= len || /[\s>]/.test(lower[after])) {
        const end = findTagEnd(source, after);
        if (end === -1) break;
        if (doctypeEnd === -1) doctypeEnd = end;
        i = end;
        continue;
      }
    }

    const nameStart = lt + 1;
    if (nameStart >= len) break;
    const firstCode = lower.charCodeAt(nameStart);
    if (firstCode < 0x61 || firstCode > 0x7a) {
      i = lt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < len) {
      const c = lower.charCodeAt(nameEnd);
      if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x3a) {
        nameEnd += 1;
      } else {
        break;
      }
    }
    if (nameEnd < len && !/[\s/>]/.test(source[nameEnd])) {
      i = nameEnd;
      continue;
    }

    const tagName = lower.slice(nameStart, nameEnd);
    const tagEnd = findTagEnd(source, nameEnd);
    if (tagEnd === -1) break;

    if (tagName === 'script' || tagName === 'style' || tagName === 'textarea' || tagName === 'title') {
      const closeNeedle = `</${tagName}`;
      let search = tagEnd;
      let closedAt = len;
      while (search < len) {
        const idx = lower.indexOf(closeNeedle, search);
        if (idx === -1) break;
        const after = idx + closeNeedle.length;
        if (after >= len || /[\s>]/.test(lower[after])) {
          const endClose = source.indexOf('>', after);
          closedAt = endClose === -1 ? len : endClose + 1;
          break;
        }
        search = after;
      }
      i = closedAt;
      continue;
    }

    if (tagName === 'head') {
      headEnd = tagEnd;
      break;
    }
    if (tagName === 'html' && htmlEnd === -1) {
      htmlEnd = tagEnd;
    }
    i = tagEnd;
  }

  return { headEnd, htmlEnd, doctypeEnd };
}

export function buildAugmentedHtmlDocument(rawHtml, {
  dark = false,
  channelId = 'dbv',
  surfaceMode = 'inline',
  filePath,
  scope,
  betterSidebar,
  pageHref,
} = {}) {
  const { html: source, imgSources } = rewriteLocalHtmlImages(
    typeof rawHtml === 'string' ? rawHtml : '',
    { filePath, scope, betterSidebar, pageHref },
  );
  // Zero-newline single-line injection keeps original HTML source line numbers 1:1 intact for error reporting.
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${buildOfflineCsp(imgSources)}">`;
  const injection = `${cspMeta}<style data-dbv-theme>${THEME_TOKEN_CSS}</style><script data-dbv-bridge>${buildBridgeScript(channelId, dark, surfaceMode)}</script>`;

  const { headEnd, htmlEnd, doctypeEnd } = findHtmlInjectionTargets(source);
  if (headEnd !== -1) {
    return source.slice(0, headEnd) + injection + source.slice(headEnd);
  }
  if (htmlEnd !== -1) {
    return `${source.slice(0, htmlEnd)}<head>${injection}</head>${source.slice(htmlEnd)}`;
  }
  if (doctypeEnd !== -1) {
    return `${source.slice(0, doctypeEnd)}<html><head><meta charset="utf-8">${injection}</head><body>${source.slice(doctypeEnd)}</body></html>`;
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

function HtmlSandboxedStage({
  htmlSource,
  dark,
  surfaceMode = 'inline',
  filePath,
  scope,
  betterSidebar,
  scaleMode,
  allowUpscale = false,
  onErrorReport,
  className,
}) {
  const channelId = 'dbv-html-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const stageRef = useRef(null);
  const iframeRef = useRef(null);
  const darkRef = useRef(dark);
  darkRef.current = dark;
  const onErrorRef = useRef(onErrorReport);
  onErrorRef.current = onErrorReport;

  const [metrics, setMetrics] = useState({ width: 0, height: 0 });
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const downscaledRef = useRef(false);

  const scopeCwd = scope?.cwd;
  const scopeSessionId = scope?.sessionId;
  const augmentedHtml = useMemo(() => buildAugmentedHtmlDocument(htmlSource, {
    dark: darkRef.current,
    channelId,
    surfaceMode,
    filePath,
    scope: scopeCwd || scopeSessionId ? { cwd: scopeCwd, sessionId: scopeSessionId } : undefined,
    betterSidebar,
  }), [htmlSource, channelId, surfaceMode, filePath, scopeCwd, scopeSessionId, betterSidebar]);

  useEffect(() => {
    setMetrics({ width: 0, height: 0 });
    downscaledRef.current = false;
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
        const nextW = Number.isFinite(data.naturalWidth)
          ? Math.min(MAX_HTML_WIDTH, Math.max(0, Math.round(data.naturalWidth)))
          : 0;
        const nextH = Number.isFinite(data.naturalHeight)
          ? Math.min(MAX_HTML_HEIGHT, Math.max(0, Math.round(data.naturalHeight)))
          : 0;
        setMetrics((prev) => {
          const width = nextW > 0 ? nextW : prev.width;
          const height = nextH > 0 ? nextH : prev.height;
          return prev.width === width && prev.height === height ? prev : { width, height };
        });
      } else if (data?.type === 'dbv-html-error' && data.channel === channelId && typeof data.message === 'string') {
        onErrorRef.current?.({
          message: data.message,
          line: Number.isInteger(data.line) && data.line > 0 ? data.line : 0,
          col: Number.isInteger(data.col) && data.col > 0 ? data.col : 0,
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
      const width = Math.max(0, Math.floor(el.clientWidth - padX));
      const height = Math.max(0, Math.floor(el.clientHeight - padY));
      setStageSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const coalescer = createRafCoalescer(measureStage);
    const scheduleMeasure = () => {
      coalescer.schedule();
      if (typeof requestAnimationFrame !== 'function') coalescer.flush();
    };
    measureStage();
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    return () => {
      coalescer.cancel();
      ro.disconnect();
    };
  }, []);

  const naturalWidth = metrics.width;
  const naturalHeight = metrics.height;
  let scale = 1;
  let isDownscaled = false;
  let isUpscaled = false;
  if (scaleMode === 'fit' && stageSize.width > 0 && naturalWidth > 0) {
    const shouldDownscale = downscaledRef.current
      ? stageSize.width < naturalWidth + 1
      : stageSize.width < naturalWidth - 1;
    if (shouldDownscale && stageSize.width < naturalWidth) {
      scale = Math.max(0.32, stageSize.width / naturalWidth);
      isDownscaled = true;
    } else if (allowUpscale && stageSize.height > 0 && naturalHeight > 0) {
      const candidate = Math.min(1.85, stageSize.width / naturalWidth, stageSize.height / naturalHeight);
      if (candidate >= 1.04) {
        scale = candidate;
        isUpscaled = true;
      }
    }
  }
  downscaledRef.current = isDownscaled;
  const isScaled = isDownscaled || isUpscaled;
  const fitClamped = isDownscaled && naturalWidth * scale > stageSize.width + 1;
  const baseWidth = isScaled ? naturalWidth : (scaleMode === 'actual' && naturalWidth > stageSize.width ? naturalWidth : 0);

  const unscaledTargetH = isScaled
    ? Math.max(
      naturalHeight,
      stageSize.height > 0 ? Math.ceil(stageSize.height / scale) : 0,
    )
    : Math.max(naturalHeight, stageSize.height);
  const scaledWrapH = isScaled
    ? Math.max(
      stageSize.height,
      naturalHeight > 0 ? Math.ceil(naturalHeight * scale) : 0,
    )
    : unscaledTargetH;

  const frameStyle = isScaled
    ? {
      width: `${naturalWidth}px`,
      height: unscaledTargetH > 0 ? `${unscaledTargetH}px` : '100%',
      minHeight: '280px',
      transform: `scale(${scale})`,
      transformOrigin: 'top left',
    }
    : {
      width: baseWidth > 0 ? `${baseWidth}px` : '100%',
      height: unscaledTargetH > 0 ? `${unscaledTargetH}px` : '100%',
      minHeight: '280px',
    };

  const wrapStyle = isScaled
    ? {
      width: `${Math.floor(naturalWidth * scale)}px`,
      height: scaledWrapH > 0 ? `${scaledWrapH}px` : '100%',
      minHeight: '280px',
      marginInline: 'auto',
      overflow: 'hidden',
    }
    : {
      width: baseWidth > 0 ? `${baseWidth}px` : '100%',
      height: scaledWrapH > 0 ? `${scaledWrapH}px` : '100%',
      minHeight: '280px',
    };

  return (
    <div
      ref={stageRef}
      className={className}
      data-scale-mode={scaleMode}
      data-fit-clamped={String(fitClamped)}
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

export function formatHtmlFixPrompt(relativePath, errors) {
  const cleanPath = relativePath || 'document.html';
  const lines = (errors || []).map((err, idx) => {
    const loc = err.line > 0
      ? (err.col > 0 ? `L${err.line}:${err.col}` : `L${err.line}`)
      : 'runtime';
    return `${idx + 1}. \`${cleanPath}#${loc}\`: ${err.message}`;
  });
  return `Please inspect and fix the HTML preview error(s) in \`${cleanPath}\`:\n\n${lines.join('\n')}`;
}

export function HtmlPreviewSurface({
  content,
  filePath,
  relativePath,
  scope,
  betterSidebar,
  onRequestFix,
  hidden,
  t,
}) {
  const dark = useHostDarkTheme();
  const [scaleMode, setScaleMode] = useState('fit');
  const [zoomOpen, setZoomOpen] = useState(false);
  const [errors, setErrors] = useState([]);
  const [fixFeedback, setFixFeedback] = useState('');
  const fixTimerRef = useRef(0);
  const mountedRef = useRef(true);
  const modalRef = useRef(null);
  const closeBtnRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (fixTimerRef.current) {
        clearTimeout(fixTimerRef.current);
        fixTimerRef.current = 0;
      }
    };
  }, []);

  useEffect(() => {
    setErrors([]);
    setFixFeedback('');
  }, [content, filePath]);

  useEffect(() => {
    if (hidden) setZoomOpen(false);
  }, [hidden]);

  const handleErrorReport = useCallback((entry) => {
    setErrors((prev) => {
      if (prev.length >= 3) return prev;
      if (prev.some(e => e.message === entry.message && e.line === entry.line)) return prev;
      return [...prev, entry];
    });
  }, []);

  const handleSendFixToComposer = useCallback(async () => {
    if (!onRequestFix || errors.length === 0) return;
    const prompt = formatHtmlFixPrompt(relativePath || filePath?.split(/[\\/]/).pop() || 'preview.html', errors);
    const status = await onRequestFix(prompt);
    if (!mountedRef.current) return;
    const msg = status === 'inserted'
      ? t('insertedFeedback')
      : (status === 'copied' ? t('copied') : t('composerUnavailable'));
    setFixFeedback(msg);
    if (fixTimerRef.current) clearTimeout(fixTimerRef.current);
    fixTimerRef.current = window.setTimeout(() => {
      fixTimerRef.current = 0;
      if (mountedRef.current) setFixFeedback('');
    }, 1600);
  }, [onRequestFix, relativePath, filePath, errors, t]);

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

  const primaryError = errors[0];
  const primaryLoc = primaryError?.line > 0 ? `L${primaryError.line}: ` : '';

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

      {primaryError && (
        <div className="dbv-html-error-banner" role="alert">
          <div className="dbv-html-error-text">
            <strong>{t('htmlScriptError')}</strong>
            <span>{`${primaryLoc}${primaryError.message}${errors.length > 1 ? ` (+${errors.length - 1})` : ''}`}</span>
          </div>
          {onRequestFix && (
            <button type="button" className="dbp-code-btn dbv-html-fix-btn" onClick={handleSendFixToComposer}>
              {fixFeedback || t('htmlFixInComposer')}
            </button>
          )}
        </div>
      )}

      {!hidden && !zoomOpen && (
        <HtmlSandboxedStage
          htmlSource={content}
          dark={dark}
          surfaceMode="inline"
          filePath={filePath}
          scope={scope}
          betterSidebar={betterSidebar}
          scaleMode={scaleMode}
          onErrorReport={handleErrorReport}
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
            {primaryError && (
              <div className="dbv-html-error-banner" role="alert">
                <div className="dbv-html-error-text">
                  <strong>{t('htmlScriptError')}</strong>
                  <span>{`${primaryLoc}${primaryError.message}`}</span>
                </div>
                {onRequestFix && (
                  <button type="button" className="dbp-code-btn dbv-html-fix-btn" onClick={handleSendFixToComposer}>
                    {fixFeedback || t('htmlFixInComposer')}
                  </button>
                )}
              </div>
            )}
            <HtmlSandboxedStage
              htmlSource={content}
              dark={dark}
              surfaceMode="modal"
              filePath={filePath}
              scope={scope}
              betterSidebar={betterSidebar}
              scaleMode="fit"
              allowUpscale={true}
              onErrorReport={handleErrorReport}
              className="dbv-html-stage dbv-html-modal-stage"
            />
          </div>
        </div>,
        document.body,
      )}
    </section>
  );
}
