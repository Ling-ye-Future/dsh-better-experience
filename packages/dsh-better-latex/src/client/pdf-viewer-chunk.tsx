import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import baseCss from './better-latex.css';
import { ensureStyles, resolveLatexHostUrl } from './composer-bridge.js';
import { DownloadIcon, FileIcon, MoonIcon, PopOutIcon } from './icons.js';
import {
  sameLatexPath,
  shallowEqual,
  toRelativePath,
  useLatexSelector,
  type SessionLatexStore,
} from './sync-bus.js';

const COMBINED_CSS = `${minimalistCss}\n${baseCss}`;

function buildNativePdfSrc(blobUrl: string, page: number, navNonce: number): string {
  const safePage = Math.max(1, Math.floor(page || 1));
  // Chromium PDFium honors `#page=N&view=FitH`; varying the query-less fragment forces
  // repeat jumps to the same page after manual scrolling without re-fetching PDF bytes.
  return `${blobUrl}#page=${safePage}&view=FitH&dshNav=${navNonce}`;
}

export function LatexPdfViewer(props: {
  betterSidebar: any;
  store: SessionLatexStore;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  path: string;
  title?: string;
  defaultDarkPaper?: boolean;
  visible?: boolean;
  inStudio?: boolean;
  onInverseNavigate?: (fileRel: string, line: number, range?: { startLine?: number; endLine?: number }) => void;
  onPopOut?: () => void;
  t: (k: string) => string;
}) {
  const {
    betterSidebar,
    store,
    scope,
    path: filePath,
    title,
    defaultDarkPaper = false,
    visible = true,
    inStudio = false,
    onPopOut,
    t,
  } = props;

  ensureStyles('dsh-better-latex-core', COMBINED_CSS);

  // Standalone PDF viewer uses lazy subscription so non-LaTeX workspaces avoid SSE/fs.watch overhead.
  const latexSlice = useLatexSelector(
    store,
    s => ({
      cwd: s.cwd,
      pdfRevision: s.pdfRevision,
      forwardBox: inStudio ? s.studioForwardBox : s.lastForwardBox,
    }),
    shallowEqual,
    { lazy: !inStudio },
  );

  const effectiveCwd = scope?.cwd || latexSlice.cwd;
  const relPath = useMemo(() => toRelativePath(filePath, effectiveCwd), [filePath, effectiveCwd]);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const [targetPage, setTargetPage] = useState<number>(1);
  const [pageInput, setPageInput] = useState<string>('1');
  const [navNonce, setNavNonce] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [darkPaper, setDarkPaper] = useState<boolean>(() => Boolean(defaultDarkPaper));
  const darkPaperTouchedRef = useRef(false);
  const [loadedRevisionKey, setLoadedRevisionKey] = useState<string>('');
  const lastForwardKeyRef = useRef<string>('');

  useEffect(() => {
    if (!darkPaperTouchedRef.current) {
      setDarkPaper(Boolean(defaultDarkPaper));
    }
  }, [defaultDarkPaper]);

  const pdfEndpointHref = useMemo(() => {
    const params = new URLSearchParams();
    if (scope?.sessionId) params.set('sessionId', scope.sessionId);
    params.set('path', filePath);
    params.set('rev', String(latexSlice.pdfRevision));
    return resolveLatexHostUrl(betterSidebar, `better-latex/api/pdf?${params.toString()}`);
  }, [betterSidebar, filePath, latexSlice.pdfRevision, scope?.sessionId]);

  const downloadHref = useMemo(() => {
    const params = new URLSearchParams();
    if (scope?.sessionId) params.set('sessionId', scope.sessionId);
    params.set('path', filePath);
    return resolveLatexHostUrl(betterSidebar, `better-latex/api/pdf?${params.toString()}`);
  }, [betterSidebar, filePath, scope?.sessionId]);

  const revokeBlobUrl = useCallback(() => {
    if (blobUrlRef.current) {
      try { URL.revokeObjectURL(blobUrlRef.current); } catch { /* ignore */ }
      blobUrlRef.current = null;
    }
  }, []);

  useEffect(() => () => revokeBlobUrl(), [revokeBlobUrl]);

  // Visibility gate: defer PDF fetches while hidden, then refresh immediately when shown.
  useEffect(() => {
    if (!visible) return undefined;
    if (loadedRevisionKey === pdfEndpointHref && blobUrlRef.current) return undefined;

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    fetch(pdfEndpointHref, {
      credentials: 'same-origin',
      ...(controller ? { signal: controller.signal } : {}),
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        const nextUrl = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
        revokeBlobUrl();
        blobUrlRef.current = nextUrl;
        setBlobUrl(nextUrl);
        setLoadedRevisionKey(pdfEndpointHref);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [visible, pdfEndpointHref, loadedRevisionKey, revokeBlobUrl]);

  // Page-level forward SyncTeX jump (`#page=N`) into Chromium's native PDFium viewer.
  useEffect(() => {
    const box = latexSlice.forwardBox;
    if (!box || !sameLatexPath(box.pdfPath, relPath)) return;
    const key = `${box.pdfPath}:${box.page}:${box.x}:${box.y}`;
    if (lastForwardKeyRef.current === key) return;
    lastForwardKeyRef.current = key;
    const nextPage = Math.max(1, Math.floor(box.page || 1));
    setTargetPage(nextPage);
    setPageInput(String(nextPage));
    setNavNonce(n => n + 1);
  }, [latexSlice.forwardBox, relPath]);

  const jumpToInputPage = useCallback((raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setPageInput(String(targetPage));
      return;
    }
    setTargetPage(parsed);
    setPageInput(String(parsed));
    setNavNonce(n => n + 1);
  }, [targetPage]);

  const iframeSrc = useMemo(() => (
    blobUrl ? buildNativePdfSrc(blobUrl, targetPage, navNonce) : ''
  ), [blobUrl, targetPage, navNonce]);

  const displayName = title || relPath.split('/').pop() || relPath || 'PDF';

  return (
    <div className={`dbl-root dbl-pdf-shell${darkPaper ? ' is-dark-paper' : ''}`}>
      <div className="dbl-pdf-toolbar">
        <div className="dbl-pdf-toolbar-left">
          <FileIcon size={13} />
          <span className="dbl-pdf-title" title={relPath}>{displayName}</span>
        </div>
        <div className="dbl-pdf-toolbar-right">
          <label className="dbl-pdf-page-jump" title={t('pdfPageJump') || 'Page'}>
            <span>#</span>
            <input
              type="number"
              min={1}
              className="dbl-pdf-page-input"
              value={pageInput}
              aria-label={t('pdfPageJump') || 'Page'}
              onChange={e => setPageInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') jumpToInputPage(pageInput);
              }}
              onBlur={() => jumpToInputPage(pageInput)}
            />
          </label>
          <button
            type="button"
            className={`dbl-icon-btn${darkPaper ? ' is-active' : ''}`}
            title={t('pdfToggleDark')}
            aria-pressed={darkPaper}
            onClick={() => {
              darkPaperTouchedRef.current = true;
              setDarkPaper(v => !v);
            }}
          >
            <MoonIcon size={13} />
          </button>
          <a
            className="dbl-icon-btn"
            href={downloadHref}
            download={displayName}
            title={t('pdfDownload')}
          >
            <DownloadIcon size={13} />
          </a>
          {onPopOut && (
            <button
              type="button"
              className="dbl-icon-btn"
              title={t('pdfPopOut')}
              onClick={onPopOut}
            >
              <PopOutIcon size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="dbl-pdf-native-stage" style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}>
        {loadError && (
          <div className="dbl-pdf-empty" style={{ padding: 16, color: 'var(--dbl-err)' }}>
            {t('pdfLoadFailed')}: {loadError}
          </div>
        )}
        {!loadError && !iframeSrc && (
          <div className="dbl-pdf-empty" style={{ padding: 16, color: 'var(--dbl-muted)' }}>
            {loading ? t('pdfLoading') : t('pdfNoOutput')}
          </div>
        )}
        {!loadError && iframeSrc && (
          <iframe
            key={`${blobUrl}#${navNonce}`}
            src={iframeSrc}
            title={displayName}
            className="dbl-pdf-native-frame"
            style={{
              width: '100%',
              height: '100%',
              border: 0,
              flex: 1,
              background: '#fff',
              filter: darkPaper ? 'invert(0.88) hue-rotate(180deg)' : undefined,
            }}
          />
        )}
      </div>
    </div>
  );
}
