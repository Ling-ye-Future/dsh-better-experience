import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../../locale/en.json';
import zh from '../../locale/zh.json';
import baseCss from './better-latex.css';
import { ensureStyles } from './composer-bridge.js';
import { LatexIcon, PlayIcon, SplitPdfIcon } from './icons.js';
import { LazyPdfViewerMount, LazyTexEditorMount } from './lazy-mounts.js';
import { LatexStudioWorkbench } from './studio-shell.js';
import {
  disposeAllSessionStores,
  formatForwardSyncError,
  getSessionLatexStore,
  toRelativePath,
  WORKBENCH_TAB_ID,
} from './sync-bus.js';

export { WORKBENCH_TAB_ID };
export const TEX_VIEWER_ID = 'better-latex:tex-editor';
export const PDF_VIEWER_ID = 'better-latex:pdf-viewer';
const LOCALE_NS = 'betterLatex';
const COMBINED_CSS = `${minimalistCss}\n${baseCss}`;

export const inject = ['betterSidebar', 'locale'];

const TEX_EXTS = ['tex', 'ltx', 'sty', 'cls', 'bib', 'bst', 'bbx', 'cbx'] as const;

export { LatexIcon };

export function isCompatibleBetterSidebar(betterSidebar: any): boolean {
  const version = betterSidebar?.version;
  if (
    typeof version !== 'string'
    || typeof betterSidebar.registerTab !== 'function'
    || typeof betterSidebar.registerFileViewer !== 'function'
    || typeof betterSidebar.openFile !== 'function'
  ) {
    return false;
  }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return !(major === 0 && (minor < 32 || (minor === 32 && patch < 1)));
}

export function readSidebarPluginToggle(
  betterSidebar: any,
  hostId: string,
  key: string,
  fallback: boolean,
  propsSettings?: Record<string, any>,
): boolean {
  if (propsSettings && typeof propsSettings[key] === 'boolean') {
    return propsSettings[key];
  }
  try {
    if (typeof betterSidebar?.getPluginSetting === 'function') {
      const val = betterSidebar.getPluginSetting(hostId, key);
      if (typeof val === 'boolean') return val;
    }
    if (typeof betterSidebar?.getSetting === 'function') {
      const val = betterSidebar.getSetting(`${hostId}.${key}`);
      if (typeof val === 'boolean') return val;
    }
    const snap = betterSidebar?.settings?.getSnapshot?.() ?? betterSidebar?.settings;
    const fromSnap = snap?.pluginToggles?.[hostId]?.[key]
      ?? snap?.plugins?.[hostId]?.[key]
      ?? snap?.[hostId]?.[key];
    if (typeof fromSnap === 'boolean') return fromSnap;
  } catch {
    // Ignore optional settings lookup errors.
  }
  return fallback;
}

function isTexOrBibPath(filePath: string): boolean {
  return /\.(?:tex|ltx|sty|cls|bib|bst|bbx|cbx)$/i.test(String(filePath ?? ''));
}

export function apply(ctx: any): void {
  ctx.inject(['betterSidebar', 'locale'], (scope: any) => {
    const { betterSidebar } = scope;
    if (!isCompatibleBetterSidebar(betterSidebar)) return;

    ensureStyles('dsh-better-latex-core', COMBINED_CSS);

    scope.effect(
      () => scope.locale.register(LOCALE_NS, { en: en.ui, zh: zh.ui }),
      'dsh-better-latex: locale dictionaries',
    );
    scope.effect(() => () => disposeAllSessionStores(), 'dsh-better-latex: session store cleanup');

    const t = scope.locale.bind(LOCALE_NS);

    // 1. Register Overleaf-style All-in-One 3-Column LaTeX Workshop Tab
    scope.effect(
      () =>
        betterSidebar.registerTab({
          id: WORKBENCH_TAB_ID,
          title: () => t('tabTitle'),
          description: () => t('tabDesc'),
          single: true,
          order: 58,
          icon: (size: number) => <LatexIcon size={size} />,
          badge: (_ctx: any, sessionScope: any) => {
            const snap = getSessionLatexStore(betterSidebar, sessionScope).getSnapshot();
            if (snap.build.status === 'running') return '…';
            const errs = snap.diagnostics.filter(d => d.severity === 'error').length;
            return errs > 0 ? errs : null;
          },
          rightActions: (_ctx: any, sessionScope: any) => {
            const s = getSessionLatexStore(betterSidebar, sessionScope);
            return (
              <div className="dbl-strip-actions">
                <button
                  type="button"
                  className="dbl-strip-btn"
                  title={t('btnBuild')}
                  onClick={() => void s.triggerBuild()}
                >
                  <PlayIcon size={12} />
                </button>
                <button
                  type="button"
                  className="dbl-strip-btn"
                  title={t('btnViewPdf')}
                  onClick={() => s.openPdfToSide()}
                >
                  <SplitPdfIcon size={12} />
                </button>
              </div>
            );
          },
          settings: {
            pluginToggles: [
              {
                key: 'autoBuildOnSave',
                title: () => t('settingAutoBuildTitle'),
                desc: () => t('settingAutoBuildDesc'),
                defaultValue: true,
              },
              {
                key: 'enableChktex',
                title: () => t('settingChktexTitle'),
                desc: () => t('settingChktexDesc'),
                defaultValue: true,
              },
              {
                key: 'showBadBoxes',
                title: () => t('settingBadBoxTitle'),
                desc: () => t('settingBadBoxDesc'),
                defaultValue: false,
              },
            ],
          },
          component: (tabProps: any) => {
            const pluginToggles = {
              autoBuildOnSave: readSidebarPluginToggle(betterSidebar, WORKBENCH_TAB_ID, 'autoBuildOnSave', true, tabProps?.settings),
              enableChktex: readSidebarPluginToggle(betterSidebar, WORKBENCH_TAB_ID, 'enableChktex', true, tabProps?.settings),
              showBadBoxes: readSidebarPluginToggle(betterSidebar, WORKBENCH_TAB_ID, 'showBadBoxes', false, tabProps?.settings),
              defaultDarkPaper: readSidebarPluginToggle(betterSidebar, PDF_VIEWER_ID, 'defaultDarkPaper', false, tabProps?.settings),
            };
            return (
              <LatexStudioWorkbench
                betterSidebar={betterSidebar}
                scope={tabProps?.scope ?? {}}
                contexts={[tabProps?.ctx, scope, ctx]}
                visible={tabProps?.visible !== false}
                pluginToggles={pluginToggles}
                t={t}
              />
            );
          },
        }),
      'dsh-better-latex: workbench tab',
    );

    // 2. Register Standalone IDE .tex / .bib File Viewer
    scope.effect(
      () =>
        betterSidebar.registerFileViewer({
          id: TEX_VIEWER_ID,
          title: () => t('texViewerTitle'),
          icon: (size: number) => <LatexIcon size={size} />,
          exts: TEX_EXTS,
          priority: 25,
          fetchStrategy: 'fsRead',
          component: (viewerProps: any) => (
            <LazyTexEditorMount
              {...viewerProps}
              betterSidebar={betterSidebar}
              contexts={[viewerProps?.ctx, scope, ctx]}
              t={t}
            />
          ),
        }),
      'dsh-better-latex: tex & bib IDE viewer',
    );

    // 3. Register Standalone SyncTeX Hot-Reload PDF Viewer
    scope.effect(
      () =>
        betterSidebar.registerFileViewer({
          id: PDF_VIEWER_ID,
          title: () => t('pdfViewerTitle'),
          icon: (size: number) => <LatexIcon size={size} />,
          exts: ['pdf'],
          priority: 20,
          fetchStrategy: 'none',
          settings: {
            pluginToggles: [
              {
                key: 'defaultDarkPaper',
                title: () => t('settingPdfDarkTitle'),
                desc: () => t('settingPdfDarkDesc'),
                defaultValue: false,
              },
            ],
          },
          component: (viewerProps: any) => {
            const defaultDarkPaper = readSidebarPluginToggle(
              betterSidebar,
              PDF_VIEWER_ID,
              'defaultDarkPaper',
              false,
              viewerProps?.settings,
            );
            return (
              <LazyPdfViewerMount
                {...viewerProps}
                betterSidebar={betterSidebar}
                contexts={[viewerProps?.ctx, scope, ctx]}
                defaultDarkPaper={defaultDarkPaper}
                t={t}
              />
            );
          },
        }),
      'dsh-better-latex: synctex pdf viewer',
    );

    // 4. Register Editor Header Tab Actions
    if (typeof betterSidebar.registerTabAction === 'function') {
      scope.effect(() => {
        const d1 = betterSidebar.registerTabAction({
          id: 'better-latex:tab-build',
          label: () => t('actionBuildTex'),
          title: () => t('actionBuildTex'),
          order: 10,
          when: (actx: any) => actx.tabType === 'editor' && isTexOrBibPath(actx.path),
          run: async (actx: any) => {
            const s = getSessionLatexStore(betterSidebar, { sessionId: actx.sessionId });
            if (/\.(?:tex|ltx)$/i.test(actx.path)) await s.setActiveTexFile(actx.path);
            await s.triggerBuild();
          },
        });
        const d3 = betterSidebar.registerTabAction({
          id: 'better-latex:tab-synctex',
          label: () => t('actionSyncTex'),
          title: () => t('actionSyncTex'),
          order: 12,
          when: (actx: any) => actx.tabType === 'editor' && /\.(?:tex|ltx)$/i.test(actx.path),
          run: async (actx: any) => {
            const s = getSessionLatexStore(betterSidebar, { sessionId: actx.sessionId });
            try {
              await s.requestForwardSync({ file: actx.path, sourceHeader: true, revealWorkbench: true });
            } catch (error) {
              throw new Error(formatForwardSyncError(error, t));
            }
          },
        });
        return () => {
          d1?.();
          d3?.();
        };
      }, 'dsh-better-latex: editor header actions');
    }

    // 5. Register File Tree Actions
    if (typeof betterSidebar.registerFileAction === 'function') {
      scope.effect(() => {
        const d1 = betterSidebar.registerFileAction({
          id: 'better-latex:file-build',
          label: () => t('actionBuildTex'),
          icon: (size: number) => <PlayIcon size={size} />,
          row: true,
          order: 15,
          when: (row: any) => !row.isDir && /\.(?:tex|ltx)$/i.test(row.path),
          run: async (fctx: any) => {
            const s = getSessionLatexStore(betterSidebar, { sessionId: fctx.sessionId, cwd: fctx.root });
            const rel = toRelativePath(fctx.path, fctx.root);
            await s.triggerBuild({ rootFile: rel });
          },
        });
        const d2 = betterSidebar.registerFileAction({
          id: 'better-latex:file-pin-root',
          label: () => t('actionSetRoot'),
          icon: (size: number) => <LatexIcon size={size} />,
          row: false,
          order: 16,
          when: (row: any) => !row.isDir && /\.(?:tex|ltx)$/i.test(row.path),
          run: async (fctx: any) => {
            const s = getSessionLatexStore(betterSidebar, { sessionId: fctx.sessionId, cwd: fctx.root });
            const rel = toRelativePath(fctx.path, fctx.root);
            await s.updateConfig({ pinnedRootFile: rel });
          },
        });
        return () => {
          d1?.();
          d2?.();
        };
      }, 'dsh-better-latex: file tree actions');
    }

    // 6. Register LaTeX Ecosystem File Icons
    if (typeof betterSidebar.registerFileIcon === 'function') {
      scope.effect(() => {
        const dTex = betterSidebar.registerFileIcon({
          id: 'better-latex:icon-tex',
          exts: ['tex', 'ltx', 'sty', 'cls'],
          priority: 15,
          icon: (_p: string, size: number) => <LatexIcon size={size} />,
        });
        const dBib = betterSidebar.registerFileIcon({
          id: 'better-latex:icon-bib',
          exts: ['bib', 'bst', 'bbx', 'cbx'],
          priority: 15,
          icon: (_p: string, size: number) => <LatexIcon size={size} />,
        });
        return () => {
          dTex?.();
          dBib?.();
        };
      }, 'dsh-better-latex: file icons');
    }
  });
}
