import { useEffect, useState } from 'react';
import { createChunkLoader } from '@local/dsh-better-shared/chunk-loader';
import { parseAbsPath } from '@local/dsh-better-shared/workspace-path';
import en from '../locale/en.json';
import zh from '../locale/zh.json';

export const VIEWER_ID = 'better-view:markdown';
export const VIEWER_HTML_ID = 'better-view:html';
const LOCALE_NS = 'betterView';

export const inject = ['betterSidebar', 'locale'];

export function computeRelativeWorkspacePath(filePath, cwd) {
  if (!filePath) return 'document.md';
  const normFile = String(filePath).replaceAll('\\', '/');
  if (!cwd) return normFile;
  const cwdParsed = parseAbsPath(String(cwd));
  const fileParsed = parseAbsPath(normFile);
  if (cwdParsed && fileParsed && cwdParsed.authority === fileParsed.authority) {
    if (fileParsed.segments.length > cwdParsed.segments.length) {
      let matches = true;
      for (let i = 0; i < cwdParsed.segments.length; i += 1) {
        const a = cwdParsed.segments[i];
        const b = fileParsed.segments[i];
        if (cwdParsed.caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return fileParsed.segments.slice(cwdParsed.segments.length).join('/');
      }
    }
    return normFile;
  }
  return normFile;
}

const loadPanelChunk = createChunkLoader(
  './client.panel.js',
  chunk => typeof chunk?.BetterDocViewer === 'function' && typeof chunk?.BetterHtmlViewer === 'function',
  typeof __dshLoadChunk === 'function' ? __dshLoadChunk : undefined,
);

export const HOVERABLE_KINDS = new Set([
  'paragraph', 'list-item', 'heading', 'code', 'table', 'mermaid', 'flow-diagram', 'math', 'carousel',
]);
export const MAX_HTML_HEIGHT = 24_000;
export const buildAugmentedHtmlDocument = (...args) => loadPanelChunk.getCached()?.buildAugmentedHtmlDocument?.(...args);
export const computeWholeBlockHoverPosition = (...args) => loadPanelChunk.getCached()?.computeWholeBlockHoverPosition?.(...args);
export const formatHtmlFixPrompt = (...args) => loadPanelChunk.getCached()?.formatHtmlFixPrompt?.(...args);
export const resolveHoverAnnotationBlock = (...args) => loadPanelChunk.getCached()?.resolveHoverAnnotationBlock?.(...args);

function useViewPanelChunk() {
  const cached = loadPanelChunk.getCached();
  const [mod, setMod] = useState(cached);
  useEffect(() => {
    if (cached) return undefined;
    let cancelled = false;
    loadPanelChunk().then(
      loaded => { if (!cancelled) setMod(loaded); },
      () => { /* fallback handled by null render */ },
    );
    return () => { cancelled = true; };
  }, [cached]);
  return cached ?? mod;
}

function LazyDocViewer(props) {
  const panel = useViewPanelChunk();
  if (!panel) {
    return <div className="dbv-root" style={{ padding: 14, opacity: 0.7 }}>{props.t?.('loading') ?? 'Loading...'}</div>;
  }
  const Comp = panel.BetterDocViewer;
  return <Comp {...props} />;
}

function LazyHtmlViewer(props) {
  const panel = useViewPanelChunk();
  if (!panel) {
    return <div className="dbv-root" style={{ padding: 14, opacity: 0.7 }}>{props.t?.('loading') ?? 'Loading...'}</div>;
  }
  const Comp = panel.BetterHtmlViewer;
  return <Comp {...props} />;
}

export { LazyDocViewer as BetterDocViewer, LazyHtmlViewer as BetterHtmlViewer };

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
      component: viewerProps => <LazyDocViewer betterSidebar={betterSidebar} pluginCtx={scope} rootCtx={ctx} t={t} {...viewerProps} />,
    }), 'dsh-better-view: markdown & workflow viewer');

    scope.effect(() => betterSidebar.registerFileViewer({
      id: VIEWER_HTML_ID,
      title: () => t('htmlViewerTitle'),
      icon: size => betterSidebar.fileIcon?.('index.html', size),
      exts: ['html', 'htm'],
      priority: 20,
      fetchStrategy: 'fsRead',
      component: viewerProps => <LazyHtmlViewer betterSidebar={betterSidebar} pluginCtx={scope} rootCtx={ctx} t={t} {...viewerProps} />,
    }), 'dsh-better-view: interactive html & workflow viewer');
  });
}
