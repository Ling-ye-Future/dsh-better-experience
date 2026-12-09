import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { linter, setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  hoverTooltip,
  keymap,
  lineNumbers,
  type DecorationSet,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import katex from 'katex';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import katexCss from 'virtual:katex-css';
import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import baseCss from './better-latex.css';
import { COMMON_LATEX_COMMANDS, COMMON_LATEX_ENVIRONMENTS } from '../shared/symbols-catalog.js';
import { findLatexHoverTarget } from '../shared/tex-parser.js';
import type { LatexDiagnostic, ProjectIndex } from '../shared/types.js';
import {
  deliverTextToComposer,
  ensureStyles,
  formatDiagnosticsFixPrompt,
  formatQuotePrompt,
} from './composer-bridge.js';
import { PlayIcon, SearchIcon, SparkleIcon, SyncIcon } from './icons.js';
import { createLatexSearchPanel, toggleReplaceRowEffect } from './search-panel.js';
import {
  formatForwardSyncError,
  toRelativePath,
  useLatexSelector,
  type SessionLatexStore,
} from './sync-bus.js';

const stexStreamLanguage = StreamLanguage.define(stex);
const COMBINED_LATEX_CSS = `${minimalistCss}\n${baseCss}`;

const bibtexStreamParser = StreamLanguage.define({
  startState: () => ({ inBraces: 0, inString: false }),
  token(stream, state) {
    if (stream.eatSpace()) return null;
    if (!state.inString && stream.peek() === '%') {
      stream.skipToEnd();
      return 'comment';
    }
    if (state.inString) {
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') stream.next();
        else if (ch === '"') {
          state.inString = false;
          break;
        }
      }
      return 'string';
    }
    if (stream.peek() === '"') {
      stream.next();
      state.inString = true;
      return 'string';
    }
    if (stream.match(/^@[A-Za-z0-9_-]+/)) {
      return 'keyword';
    }
    if (stream.eat('{')) {
      state.inBraces += 1;
      return 'bracket';
    }
    if (stream.eat('}')) {
      state.inBraces = Math.max(0, state.inBraces - 1);
      return 'bracket';
    }
    if (stream.eat('=')) return 'operator';
    if (stream.eat(',') || stream.eat('#')) return 'punctuation';
    if (stream.match(/^\d+/)) return 'number';
    if (state.inBraces === 1 && stream.match(/^[A-Za-z0-9_:-]+(?=\s*=)/)) {
      return 'propertyName';
    }
    if (state.inBraces === 1 && stream.match(/^[A-Za-z0-9_.:/-]+(?=\s*,)/)) {
      return 'labelName';
    }
    stream.next();
    return null;
  },
});

const latexHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--dbl-syn-kw)', fontWeight: '600' },
  { tag: tags.atom, color: 'var(--dbl-syn-atom)' },
  { tag: tags.comment, color: 'var(--dbl-syn-comment)', fontStyle: 'italic' },
  { tag: tags.string, color: 'var(--dbl-syn-string)' },
  { tag: tags.number, color: 'var(--dbl-syn-number)' },
  { tag: tags.propertyName, color: 'var(--dbl-syn-prop)' },
  { tag: tags.labelName, color: 'var(--dbl-syn-label)', fontWeight: '600' },
  { tag: tags.bracket, color: 'var(--dbl-syn-bracket)' },
  { tag: tags.tagName, color: 'var(--dbl-syn-tag)' },
]);

const editorBaseTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'inherit',
  },
  '.cm-content': {
    caretColor: 'var(--dbl-accent)',
    padding: '8px 0 36px',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: '1px solid var(--dbl-border)',
    color: 'var(--dbl-muted)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--dbl-soft-surface)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--dbl-soft-surface)',
    color: 'var(--dbl-text)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--dbl-accent) 22%, transparent) !important',
  },
  '.cm-line-flash': {
    backgroundColor: 'rgba(250, 204, 21, 0.26)',
    transition: 'background-color 0.4s ease',
  },
  '.cm-tooltip': {
    border: 'none',
    backgroundColor: 'transparent',
  },
  '.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--dbl-card) !important',
    border: '1px solid var(--dbl-border) !important',
    borderRadius: '7px',
    color: 'var(--dbl-text)',
    boxShadow: 'var(--dbl-popover-shadow)',
  },
});

const setFlashRangeEffect = StateEffect.define<{ fromLine: number; toLine: number } | null>();

const flashRangeField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const ef of tr.effects) {
      if (ef.is(setFlashRangeEffect)) {
        if (!ef.value) return Decoration.none;
        const marks = [];
        const maxLine = tr.state.doc.lines;
        const start = Math.max(1, Math.min(maxLine, ef.value.fromLine));
        const end = Math.max(start, Math.min(maxLine, ef.value.toLine));
        for (let ln = start; ln <= end; ln += 1) {
          const lineObj = tr.state.doc.line(ln);
          marks.push(Decoration.line({ class: 'cm-line-flash' }).range(lineObj.from));
        }
        return Decoration.set(marks);
      }
    }
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

function applySnippetAtSelection(view: EditorView, template: string): boolean {
  if (!view || !view.dom?.isConnected) return false;
  const sel = view.state.selection.main;
  const selectedText = view.state.sliceDoc(sel.from, sel.to);
  const withSelection = template.includes('$SELECTION')
    ? template.replace('$SELECTION', () => selectedText)
    : template;
  const cursorMarkerIdx = withSelection.indexOf('$1');
  const cleanInsert = cursorMarkerIdx !== -1
    ? withSelection.slice(0, cursorMarkerIdx) + withSelection.slice(cursorMarkerIdx + 2)
    : withSelection;
  const nextCursor = sel.from + (cursorMarkerIdx !== -1 ? cursorMarkerIdx : cleanInsert.length);
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: cleanInsert },
    selection: { anchor: nextCursor },
    scrollIntoView: true,
  });
  try {
    view.focus();
  } catch { /* ignore focus errors in non-interactive hosts */ }
  return true;
}

function buildLatexCompletionSource(getIndex: () => ProjectIndex) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);

    const citeM = /\\(?:cite[a-zA-Z*]*|parencite\*?|textcite|autocite)(?:\[[^\]]*\])*\{([^}]*)$/.exec(before);
    if (citeM) {
      const arg = citeM[1];
      const lastComma = arg.lastIndexOf(',');
      const prefix = (lastComma === -1 ? arg : arg.slice(lastComma + 1)).trimStart();
      const from = context.pos - prefix.length;
      const index = getIndex();
      const options: Completion[] = index.citations.map(c => ({
        label: c.key,
        type: 'constant',
        detail: c.year ? `(${c.year})` : c.entryType,
        info: `${c.title}${c.author ? ` — ${c.author}` : ''}`,
      }));
      return { from, options, validFor: /^[A-Za-z0-9_.:-]*$/ };
    }

    const refM = /\\(?:ref|eqref|autoref|cref|Cref|pageref)\{([^}]*)$/.exec(before);
    if (refM) {
      const prefix = refM[1];
      const from = context.pos - prefix.length;
      const index = getIndex();
      const options: Completion[] = index.labels.map(l => ({
        label: l.label,
        type: 'variable',
        detail: `${l.file.split('/').pop()}:${l.line}`,
        info: l.sectionTitle ? `[${l.sectionTitle}]\n${l.contextSnippet}` : l.contextSnippet,
      }));
      return { from, options, validFor: /^[A-Za-z0-9_.:-]*$/ };
    }

    const beginM = /\\begin\{([A-Za-z*]*)$/.exec(before);
    if (beginM) {
      const prefix = beginM[1];
      const from = context.pos - prefix.length;
      const afterText = line.text.slice(context.pos - line.from);
      const hasClosingBrace = afterText.startsWith('}');
      const options: Completion[] = COMMON_LATEX_ENVIRONMENTS.map(env => ({
        label: env,
        type: 'keyword',
        detail: 'environment',
        apply: (view, _comp, fromPos, toPos) => {
          const endReplace = hasClosingBrace ? toPos + 1 : toPos;
          const insertText = `${env}}\n  $1\n\\end{${env}}`;
          const marker = insertText.indexOf('$1');
          const clean = insertText.replace('$1', '');
          view.dispatch({
            changes: { from: fromPos, to: endReplace, insert: clean },
            selection: { anchor: fromPos + marker },
          });
        },
      }));
      return { from, options, validFor: /^[A-Za-z*]*$/ };
    }

    const pathM = /\\(?:input|include|subfile|bibliography|addbibresource)\{([^}]*)$/.exec(before);
    if (pathM) {
      const prefix = pathM[1];
      const from = context.pos - prefix.length;
      const isBib = /\\(?:bibliography|addbibresource)\{[^}]*$/.test(before);
      const index = getIndex();
      const files = isBib ? index.bibFiles : index.texFiles;
      const options: Completion[] = files.map(f => ({
        label: isBib && before.includes('\\bibliography{') ? f.replace(/\.bib$/i, '') : f,
        type: 'text',
        detail: isBib ? 'BibTeX file' : 'TeX file',
      }));
      return { from, options, validFor: /^[A-Za-z0-9_./-]*$/ };
    }

    const cmdM = /\\([A-Za-z@]*)$/.exec(before);
    if (cmdM && (cmdM[1].length >= 1 || context.explicit)) {
      const prefix = cmdM[1];
      const from = context.pos - prefix.length - 1;
      const index = getIndex();
      const customOpts: Completion[] = index.macros.map(m => ({
        label: `\\${m.name}`,
        type: 'function',
        detail: m.argCount > 0 ? `${m.argCount} arg(s) · ${m.file.split('/').pop()}` : `macro · ${m.file.split('/').pop()}`,
        info: m.definition,
        apply: (view, _c, fromPos, toPos) => {
          const braces = m.argCount > 0 ? '{$1}' + '{}'.repeat(m.argCount - 1) : '';
          const tpl = `\\${m.name}${braces}`;
          const idx = tpl.indexOf('$1');
          const clean = tpl.replace('$1', '');
          view.dispatch({
            changes: { from: fromPos, to: toPos, insert: clean },
            selection: { anchor: fromPos + (idx !== -1 ? idx : clean.length) },
          });
        },
      }));

      const stdOpts: Completion[] = COMMON_LATEX_COMMANDS.map(item => ({
        label: `\\${item.cmd}`,
        type: 'keyword',
        detail: item.detail,
        apply: item.snippet
          ? (view, _c, fromPos, toPos) => {
              const idx = item.snippet!.indexOf('$1');
              const clean = item.snippet!.replace('$1', '');
              view.dispatch({
                changes: { from: fromPos, to: toPos, insert: clean },
                selection: { anchor: fromPos + (idx !== -1 ? idx : clean.length) },
              });
            }
          : undefined,
      }));

      return {
        from,
        options: [...customOpts, ...stdOpts],
        validFor: /^\\[A-Za-z@]*$/,
      };
    }

    return null;
  };
}

function buildLatexHoverExtension(opts: {
  getIndex: () => ProjectIndex;
  onJumpToFileLine: (file: string, line: number) => void;
  jumpLabel: () => string;
}) {
  return hoverTooltip((view, pos) => {
    const doc = view.state.doc;
    const line = doc.lineAt(pos);
    const winStart = Math.max(0, Math.min(line.from, pos - 4096));
    const winEnd = Math.min(doc.length, Math.max(line.to, pos + 4096));
    const windowText = view.state.sliceDoc(winStart, winEnd);
    const target = findLatexHoverTarget(windowText, pos - winStart);
    if (!target) return null;

    const index = opts.getIndex();

    if (target.kind === 'math') {
      const { latex, displayMode, from, to } = target.span;
      return {
        pos: winStart + from,
        end: winStart + to,
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'dbl-hover-card';
          const mathBox = document.createElement('div');
          mathBox.className = 'dbl-hover-math';
          try {
            mathBox.innerHTML = katex.renderToString(latex, {
              displayMode,
              throwOnError: false,
              strict: 'ignore',
              trust: false,
            });
          } catch (err: any) {
            mathBox.textContent = err instanceof Error ? err.message : String(err);
          }
          dom.appendChild(mathBox);
          return { dom };
        },
      };
    }

    if (target.kind === 'cite') {
      const entry = index.citations.find(c => c.key === target.activeKey);
      return {
        pos: winStart + target.from,
        end: winStart + target.to,
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'dbl-hover-card';
          if (!entry) {
            dom.textContent = `Citation "${target.activeKey}" not found in workspace .bib files.`;
            return { dom };
          }
          const header = document.createElement('div');
          header.className = 'dbl-hover-header';

          const keySpan = document.createElement('strong');
          keySpan.className = 'dbl-hover-accent';
          keySpan.textContent = `@${entry.entryType}{${entry.key}} ${entry.year ? `(${entry.year})` : ''}`;
          header.appendChild(keySpan);

          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'dbl-btn dbl-btn-sm';
          jumpBtn.textContent = opts.jumpLabel();
          jumpBtn.onclick = () => opts.onJumpToFileLine(entry.file, entry.line);
          header.appendChild(jumpBtn);
          dom.appendChild(header);

          const titleEl = document.createElement('div');
          titleEl.className = 'dbl-hover-title';
          titleEl.textContent = entry.title;
          dom.appendChild(titleEl);

          if (entry.author) {
            const authorEl = document.createElement('div');
            authorEl.className = 'dbl-hover-meta';
            authorEl.textContent = entry.author;
            dom.appendChild(authorEl);
          }
          if (entry.venue) {
            const venueEl = document.createElement('div');
            venueEl.className = 'dbl-hover-venue';
            venueEl.textContent = entry.venue;
            dom.appendChild(venueEl);
          }
          return { dom };
        },
      };
    }

    if (target.kind === 'ref') {
      const found = index.labels.find(l => l.label === target.label);
      return {
        pos: winStart + target.from,
        end: winStart + target.to,
        above: true,
        create() {
          const dom = document.createElement('div');
          dom.className = 'dbl-hover-card';
          if (!found) {
            dom.textContent = `Label "${target.label}" is not defined in indexed .tex files.`;
            return { dom };
          }
          const header = document.createElement('div');
          header.className = 'dbl-hover-header';

          const locSpan = document.createElement('span');
          locSpan.className = 'dbl-hover-accent';
          locSpan.textContent = `${found.file}:${found.line}${found.sectionTitle ? ` · ${found.sectionTitle}` : ''}`;
          header.appendChild(locSpan);

          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'dbl-btn dbl-btn-sm';
          jumpBtn.textContent = opts.jumpLabel();
          jumpBtn.onclick = () => opts.onJumpToFileLine(found.file, found.line);
          header.appendChild(jumpBtn);
          dom.appendChild(header);

          if (found.mathPreview) {
            const mathDiv = document.createElement('div');
            mathDiv.className = 'dbl-hover-math';
            try {
              mathDiv.innerHTML = katex.renderToString(found.mathPreview, {
                displayMode: true,
                throwOnError: false,
                strict: 'ignore',
                trust: false,
              });
              dom.appendChild(mathDiv);
            } catch { /* fall through to snippet */ }
          }

          const pre = document.createElement('pre');
          pre.className = 'dbl-hover-code';
          pre.textContent = found.contextSnippet;
          dom.appendChild(pre);
          return { dom };
        },
      };
    }

    return null;
  });
}

function mapDiagnosticsToCodeMirror(
  view: EditorView,
  diagnostics: LatexDiagnostic[],
  currentRelPath: string,
  onFixInChat: (diag: LatexDiagnostic) => void,
  fixLabel: string,
): CmDiagnostic[] {
  const normCur = currentRelPath.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
  const out: CmDiagnostic[] = [];
  const doc = view.state.doc;

  for (const d of diagnostics) {
    const normDiag = d.file.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
    if (normDiag !== normCur && normDiag.split('/').pop() !== normCur.split('/').pop()) continue;

    const lineNum = Math.max(1, Math.min(doc.lines, d.line || 1));
    const lineObj = doc.line(lineNum);
    const colOffset = d.column ? Math.min(lineObj.length, Math.max(0, d.column - 1)) : 0;
    const from = lineObj.from + colOffset;
    const endLineNum = d.endLine ? Math.max(lineNum, Math.min(doc.lines, d.endLine)) : lineNum;
    const to = Math.max(from + 1, doc.line(endLineNum).to);

    out.push({
      from: Math.min(from, doc.length),
      to: Math.min(to, doc.length),
      severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info',
      source: d.source,
      message: d.message,
      actions: [
        {
          name: fixLabel,
          apply: () => onFixInChat(d),
        },
      ],
    });
  }
  return out;
}

export function renderLatexMathToHtml(latex: string, displayMode = true): string | null {
  const clean = String(latex ?? '').trim();
  if (!clean) return null;
  try {
    ensureStyles('dsh-better-latex-katex', katexCss);
    return katex.renderToString(clean, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
  } catch {
    return null;
  }
}

export function LatexCodeEditor(props: {
  store: SessionLatexStore;
  scope: { sessionId?: string; cwd?: string };
  contexts: any[];
  path: string;
  title?: string;
  content?: string;
  mtimeMs?: number;
  largeFile?: { size: number };
  externalModified?: boolean;
  line?: number;
  lineEnd?: number;
  flashStartLine?: number;
  flashEndLine?: number;
  onLineConsumed?: () => void;
  toolbar?: 'self' | 'host';
  visible?: boolean;
  onToolbarState?: (state: any) => void;
  onToolbarControls?: (controls: any) => void;
  onReload?: () => void;
  onNavigateFile?: (fileRel: string, line?: number) => void;
  onOpenPdf?: (pdfRel?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onContentSaved?: (content: string, mtimeMs: number) => void;
  onEditorReady?: (handle: { insertTemplate: (template: string) => boolean } | null) => void;
  t: (k: string) => string;
}) {
  ensureStyles('dsh-better-latex-core', COMBINED_LATEX_CSS);
  const {
    store,
    scope,
    contexts,
    path: filePath,
    content = '',
    mtimeMs,
    largeFile,
    externalModified = false,
    line,
    lineEnd,
    flashStartLine,
    flashEndLine,
    onLineConsumed,
    toolbar,
    visible,
    onToolbarState,
    onToolbarControls,
    onReload,
    onNavigateFile,
    onOpenPdf,
    onDirtyChange,
    onContentSaved,
    onEditorReady,
    t,
  } = props;

  useEffect(() => {
    ensureStyles('dsh-better-latex-katex', katexCss);
  }, []);

  // Sliced selector prevents build-log SSE updates from re-rendering the editor
  const latexState = useLatexSelector(store, s => ({
    cwd: s.cwd,
    index: s.index,
    diagnostics: s.diagnostics,
  }));
  const effectiveCwd = scope?.cwd || latexState.cwd;
  const relPath = useMemo(() => toRelativePath(filePath, effectiveCwd), [filePath, effectiveCwd]);
  const isBib = /\.bib$|\.bst$/i.test(filePath);
  const relPathRef = useRef(relPath);
  relPathRef.current = relPath;

  const hostDivRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const indexRef = useRef<ProjectIndex>(latexState.index);
  indexRef.current = latexState.index;

  const mtimeRef = useRef<number | undefined>(mtimeMs);
  const baselineTextRef = useRef<string>(content);
  const lastDirtyRef = useRef(false);
  const savingRef = useRef(false);

  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [conflict, setConflict] = useState(false);
  const [selectionQuote, setSelectionQuote] = useState<{ lineStart: number; lineEnd: number; text: string } | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const bannerTimer = useRef(0);
  const showTransientBanner = useCallback((message: string, duration = 2000) => {
    window.clearTimeout(bannerTimer.current);
    setBannerMsg(message);
    bannerTimer.current = window.setTimeout(() => {
      setBannerMsg(current => current === message ? null : current);
    }, duration);
  }, []);
  useEffect(() => () => window.clearTimeout(bannerTimer.current), []);

  useEffect(() => {
    mtimeRef.current = mtimeMs;
  }, [mtimeMs, filePath]);

  const handleSave = useCallback(async () => {
    const view = viewRef.current;
    if (!view || savingRef.current || largeFile) return;
    const text = view.state.doc.toString();
    savingRef.current = true;
    setSaveState('saving');
    try {
      const res = await store.rpc<{ mtimeMs: number }>('fs-save', {
        path: filePath,
        content: text,
        expectedMtimeMs: mtimeRef.current ?? null,
      });
      if (viewRef.current !== view) return;
      if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
      baselineTextRef.current = text;
      setConflict(false);
      const nowDirty = view.state.doc.length !== text.length || view.state.doc.toString() !== text;
      if (nowDirty !== lastDirtyRef.current) {
        lastDirtyRef.current = nowDirty;
        onDirtyChange?.(nowDirty);
      }
      setDirty(nowDirty);
      onContentSaved?.(text, typeof res.mtimeMs === 'number' ? res.mtimeMs : Date.now());
      setSaveState(nowDirty ? 'idle' : 'saved');
    } catch (err: any) {
      if (viewRef.current !== view) return;
      if (err?.code === 'fs-conflict') {
        setConflict(true);
        setSaveState('idle');
      } else {
        setSaveState('failed');
        setBannerMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      savingRef.current = false;
    }
  }, [store, filePath, largeFile, onDirtyChange, onContentSaved]);

  const saveRef = useRef(handleSave);
  saveRef.current = handleSave;

  useEffect(() => {
    onToolbarState?.({
      modes: false,
      mode: 'edit',
      dirty,
      editable: !largeFile,
      largeFile: Boolean(largeFile),
      saveState,
    });
  }, [dirty, largeFile, saveState, onToolbarState]);

  useEffect(() => {
    onToolbarControls?.({
      setMode: () => {},
      save: () => void saveRef.current(),
      search: () => {
        if (viewRef.current) openSearchPanel(viewRef.current);
      },
    });
    return () => {
      onToolbarControls?.(null);
    };
  }, [onToolbarControls]);

  const onNavigateFileRef = useRef(onNavigateFile);
  onNavigateFileRef.current = onNavigateFile;
  const onOpenPdfRef = useRef(onOpenPdf);
  onOpenPdfRef.current = onOpenPdf;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onEditorReadyRef = useRef(onEditorReady);
  onEditorReadyRef.current = onEditorReady;
  const editorHandleRef = useRef<import('./sync-bus.js').ActiveEditorHandle | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const tRef = useRef(t);
  tRef.current = t;

  const jumpToFileLine = useCallback((targetFile: string, targetLine: number) => {
    if (onNavigateFileRef.current) onNavigateFileRef.current(targetFile, targetLine);
    else store.openFileInEditor(targetFile, targetLine);
  }, [store]);

  const triggerSyncForwardFrom = useCallback((lineNum: number, colNum: number) => {
    void store.requestForwardSync({
      file: relPathRef.current,
      line: lineNum,
      column: colNum,
      revealWorkbench: !onOpenPdfRef.current,
    }).catch(error => showTransientBanner(formatForwardSyncError(error, t), 5000));
  }, [showTransientBanner, store, t]);

  const handleFixDiagnostic = useCallback((diag: LatexDiagnostic) => {
    const prompt = formatDiagnosticsFixPrompt([diag], indexRef.current.rootFile);
    const channel = deliverTextToComposer(contexts, scope?.sessionId, prompt);
    showTransientBanner(channel === 'composer' ? t('sentToChat') : t('copiedFallback'));
  }, [contexts, scope?.sessionId, showTransientBanner, t]);

  useEffect(() => {
    const container = hostDivRef.current;
    if (!container || largeFile) return undefined;

    baselineTextRef.current = content;
    lastDirtyRef.current = false;
    setDirty(false);
    setConflict(false);
    setSaveState('idle');
    void store.refreshState(relPath);

    const readOnlyComp = new Compartment();
    const langSupport = isBib ? bibtexStreamParser : stexStreamLanguage;

    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        history(),
        search({ top: true, createPanel: createLatexSearchPanel(key => tRef.current(key)) }),
        EditorView.lineWrapping,
        langSupport,
        syntaxHighlighting(latexHighlightStyle),
        editorBaseTheme,
        flashRangeField,
        linter(() => []),
        autocompletion({
          override: isBib ? undefined : [buildLatexCompletionSource(() => indexRef.current)],
          activateOnTyping: true,
        }),
        buildLatexHoverExtension({
          getIndex: () => indexRef.current,
          onJumpToFileLine: jumpToFileLine,
          jumpLabel: () => t('jumpToDef'),
        }),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              void saveRef.current();
              return true;
            },
          },
          {
            key: 'Mod-Alt-b',
            run: () => {
              void store.triggerBuild();
              return true;
            },
          },
          {
            key: 'Mod-Alt-v',
            run: () => {
              if (onOpenPdfRef.current) onOpenPdfRef.current();
              else store.revealWorkbenchPdf();
              return true;
            },
          },
          {
            key: 'Mod-h',
            run: (view) => {
              openSearchPanel(view);
              view.dispatch({ effects: toggleReplaceRowEffect.of(true) });
              return true;
            },
          },
          {
            key: 'Mod-Alt-j',
            run: (view) => {
              const head = view.state.selection.main.head;
              const ln = view.state.doc.lineAt(head);
              triggerSyncForwardFrom(ln.number, head - ln.from + 1);
              return true;
            },
          },
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.domEventHandlers({
          dblclick(event, view) {
            if (event.altKey && !isBib) {
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos !== null) {
                const ln = view.state.doc.lineAt(pos);
                triggerSyncForwardFrom(ln.number, pos - ln.from + 1);
                return true;
              }
            }
            return false;
          },
          focus() {
            store.focusEditor(editorHandle);
            if (!isBib) {
              void store.setActiveTexFile(relPathRef.current);
            }
          },
          mousedown() {
            store.focusEditor(editorHandle);
          },
        }),
        EditorView.updateListener.of((update) => {
          if ((update.focusChanged && update.view.hasFocus) || (update.selectionSet && visibleRef.current !== false)) {
            store.focusEditor(editorHandle);
          }
          if (update.docChanged) {
            const baseline = baselineTextRef.current;
            const isNowDirty = update.state.doc.length !== baseline.length
              || update.state.doc.toString() !== baseline;
            if (isNowDirty !== lastDirtyRef.current) {
              lastDirtyRef.current = isNowDirty;
              setDirty(isNowDirty);
              onDirtyChangeRef.current?.(isNowDirty);
            }
            if (isNowDirty) {
              setSaveState(prev => (prev === 'idle' ? prev : 'idle'));
            }
          }
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            if (sel.empty) {
              setSelectionQuote(prev => (prev === null ? prev : null));
            } else {
              const textSlice = update.state.sliceDoc(sel.from, sel.to);
              if (textSlice.trim().length > 1) {
                const l1 = update.state.doc.lineAt(sel.from).number;
                const l2 = update.state.doc.lineAt(sel.to).number;
                setSelectionQuote(prev => (
                  prev && prev.lineStart === l1 && prev.lineEnd === l2 && prev.text === textSlice
                    ? prev
                    : { lineStart: l1, lineEnd: l2, text: textSlice }
                ));
              } else {
                setSelectionQuote(prev => (prev === null ? prev : null));
              }
            }
          }
        }),
        readOnlyComp.of(EditorState.readOnly.of(false)),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    const editorHandle = {
      inStudio: Boolean(onOpenPdfRef.current),
      filePath,
      get relPath() {
        return relPathRef.current;
      },
      getCursor: () => {
        const head = view.state.selection.main.head;
        const ln = view.state.doc.lineAt(head);
        return { line: ln.number, column: head - ln.from + 1 };
      },
      insertTemplate: (tpl: string) => applySnippetAtSelection(view, tpl),
      isConnected: () => Boolean(view.dom?.isConnected),
      isVisible: () => {
        if (visibleRef.current === false || !view.dom?.isConnected) return false;
        return typeof view.dom.getClientRects === 'function' ? view.dom.getClientRects().length > 0 : true;
      },
    };
    editorHandleRef.current = editorHandle;
    const unregisterActive = store.registerActiveEditor(editorHandle, {
      focus: visibleRef.current !== false,
    });
    onEditorReadyRef.current?.(editorHandle);

    return () => {
      onEditorReadyRef.current?.(null);
      if (editorHandleRef.current === editorHandle) {
        editorHandleRef.current = null;
      }
      unregisterActive();
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, largeFile, store]);

  useEffect(() => {
    const handle = editorHandleRef.current;
    if (handle) {
      store.setEditorVisibility(handle, visible !== false);
    }
    if (visible === false || isBib || !relPath) return;
    void store.setActiveTexFile(relPath);
  }, [visible, isBib, relPath, store]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || dirty) return;
    const current = view.state.doc.toString();
    if (current !== content) {
      baselineTextRef.current = content;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
      });
    }
  }, [content, dirty]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || typeof line !== 'number' || line < 1) return undefined;
    const totalLines = view.state.doc.lines;
    const targetLine = Math.min(totalLines, Math.max(1, line));
    const fromFlash = typeof flashStartLine === 'number' && flashStartLine >= 1
      ? Math.min(targetLine, Math.max(1, flashStartLine))
      : targetLine;
    const rawEnd = typeof flashEndLine === 'number' && flashEndLine >= 1
      ? flashEndLine
      : (lineEnd ?? targetLine);
    const toFlash = Math.min(totalLines, Math.max(targetLine, rawEnd));
    const lineObj = view.state.doc.line(targetLine);

    view.dispatch({
      selection: { anchor: lineObj.from },
      effects: [
        EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
        setFlashRangeEffect.of({ fromLine: fromFlash, toLine: toFlash }),
      ],
    });
    if (visibleRef.current !== false && editorHandleRef.current) {
      store.focusEditor(editorHandleRef.current);
    }
    onLineConsumed?.();

    const timer = window.setTimeout(() => {
      if (viewRef.current === view) {
        view.dispatch({ effects: setFlashRangeEffect.of(null) });
      }
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [line, lineEnd, flashStartLine, flashEndLine, filePath, onLineConsumed]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cmDiags = mapDiagnosticsToCodeMirror(
      view,
      latexState.diagnostics,
      relPath,
      handleFixDiagnostic,
      t('fixInChat'),
    );
    view.dispatch(setDiagnostics(view.state, cmDiags));
  }, [latexState.diagnostics, relPath, handleFixDiagnostic, t]);

  if (largeFile) {
    return (
      <div className="dbl-root" style={{ padding: 14, color: 'var(--dbl-muted)' }}>
        {t('editorLargeFile').replace('{kb}', String(Math.round(largeFile.size / 1024)))}
      </div>
    );
  }

  return (
    <div className="dbl-editor-shell dbl-root">
      {toolbar !== 'host' && (
        <div className="dbl-pdf-toolbar">
          <div className="dbl-pdf-toolbar-group" style={{ flex: '1 1 120px' }}>
            <span className="dbl-toolbar-path" title={relPath}>{relPath}</span>
            {dirty && (
              <span className="dbl-status-chip">
                <span className="dsh-sdot" data-tone="warn" aria-hidden="true" />
                <span>{t('editorUnsaved')}</span>
              </span>
            )}
            {saveState === 'saved' && !dirty && (
              <span className="dbl-status-chip">
                <span className="dsh-sdot" data-tone="pass" aria-hidden="true" />
                <span>{t('editorSaved')}</span>
              </span>
            )}
          </div>
          <div className="dbl-pdf-toolbar-group">
            <button
              type="button"
              className="dbl-btn dbl-btn-sm dbl-icon-btn"
              title={t('searchBtn')}
              aria-label={t('searchBtn')}
              onClick={() => {
                if (viewRef.current) {
                  openSearchPanel(viewRef.current);
                }
              }}
            >
              <SearchIcon size={12} />
            </button>
            <button type="button" className="dbl-btn dbl-btn-sm" onClick={() => void handleSave()}>
              {t('btnSave')}
            </button>
            <button type="button" className="dbl-btn dbl-btn-sm is-primary" onClick={() => void store.triggerBuild()}>
              <PlayIcon size={11} />
              <span>{t('actionBuildTex')}</span>
            </button>
            {!isBib && (
              <button
                type="button"
                className="dbl-btn dbl-btn-sm"
                onClick={() => {
                  const view = viewRef.current;
                  if (view) {
                    const head = view.state.selection.main.head;
                    const ln = view.state.doc.lineAt(head);
                    triggerSyncForwardFrom(ln.number, head - ln.from + 1);
                  } else {
                    triggerSyncForwardFrom(1, 1);
                  }
                }}
              >
                <SyncIcon size={11} />
                <span>{t('actionSyncTex')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {(conflict || externalModified) && (
        <div className="dbl-editor-banner">
          <span>{conflict ? t('conflictWarning') : t('externalModifiedNotice')}</span>
          <button
            type="button"
            className="dbl-btn dbl-btn-sm"
            onClick={() => {
              setConflict(false);
              lastDirtyRef.current = false;
              setDirty(false);
              onReload?.();
            }}
          >
            {t('reloadFile')}
          </button>
        </div>
      )}

      {bannerMsg && (
        <div className="dbl-toast" style={{ margin: '6px 10px 0' }}>
          {bannerMsg}
        </div>
      )}

      <div className="dbl-editor-cm" ref={hostDivRef} />

      {selectionQuote && (
        <div className="dbl-selection-bar">
          <button
            type="button"
            className="dbl-btn dbl-btn-sm is-primary"
            onClick={() => {
              const prompt = formatQuotePrompt(
                relPath,
                selectionQuote.lineStart,
                selectionQuote.lineEnd,
                selectionQuote.text,
              );
              const ch = deliverTextToComposer(contexts, scope?.sessionId, prompt);
              showTransientBanner(ch === 'composer' ? t('sentToChat') : t('copiedFallback'));
              setSelectionQuote(null);
            }}
          >
            <SparkleIcon size={11} />
            <span>
              {t('quoteToChat')} (L{selectionQuote.lineStart}
              {selectionQuote.lineEnd !== selectionQuote.lineStart ? `-L${selectionQuote.lineEnd}` : ''})
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
