export type AutoBuildMode = 'onChange' | 'onSave' | 'never';

export interface LatexToolSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface LatexRecipeSpec {
  id: string;
  label: string;
  description?: string;
  tools: string[];
  requiresShellEscape?: boolean;
  requiresCustomTools?: boolean;
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface LatexDiagnostic {
  id: string;
  source: 'tex-log' | 'chktex' | 'bibtex';
  severity: DiagnosticSeverity;
  file: string;
  line: number;
  column?: number;
  endLine?: number;
  code?: string;
  message: string;
  rawContext?: string;
}

export type OutlineNodeKind =
  | 'part'
  | 'chapter'
  | 'section'
  | 'subsection'
  | 'subsubsection'
  | 'paragraph'
  | 'figure'
  | 'table'
  | 'equation'
  | 'todo';

export interface OutlineNode {
  id: string;
  kind: OutlineNodeKind;
  title: string;
  file: string;
  line: number;
  label?: string;
  mathLatex?: string;
  children: OutlineNode[];
}

export interface LabelEntry {
  label: string;
  file: string;
  line: number;
  contextSnippet: string;
  mathPreview?: string;
  sectionTitle?: string;
}

export interface MacroEntry {
  name: string;
  argCount: number;
  file: string;
  line: number;
  definition?: string;
}

export interface BibEntry {
  key: string;
  entryType: string;
  title: string;
  author: string;
  year: string;
  venue?: string;
  doi?: string;
  file: string;
  line: number;
}

export interface ProjectIndex {
  rootFile: string | null;
  activeFile: string | null;
  expectedPdfFile: string | null;
  rootReason: 'pinned' | 'magic-comment' | 'inclusion-graph' | 'documentclass' | 'none';
  candidateRoots: string[];
  texFiles: string[];
  bibFiles: string[];
  linkedBibFiles: string[];
  pdfFiles: string[];
  outline: OutlineNode[];
  labels: LabelEntry[];
  citations: BibEntry[];
  macros: MacroEntry[];
  packages: string[];
  updatedAt: number;
}

export type BuildStatus = 'idle' | 'running' | 'success' | 'error' | 'cancelled';

export interface BuildState {
  status: BuildStatus;
  recipeId: string;
  rootFile: string | null;
  pdfPath: string | null;
  pdfMtimeMs: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  stepIndex: number;
  stepTotal: number;
  currentTool: string | null;
  logTail: string;
  errorMessage?: string;
}

export interface WordCountResult {
  source: 'texcount' | 'builtin';
  wordsInText: number;
  wordsInHeaders: number;
  wordsInCaptions: number;
  cjkChars: number;
  mathInline: number;
  mathDisplay: number;
  total: number;
  rawSummary?: string;
}

export interface SyncTexHighlightRect {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  primary?: boolean;
}

export interface SyncTexForwardBox {
  pdfPath: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rects?: SyncTexHighlightRect[];
}

export interface SyncTexInverseTarget {
  file: string;
  line: number;
  column: number;
  startLine?: number;
  endLine?: number;
}

export interface WorkspaceLatexConfig {
  defaultRecipe: string;
  autoBuildMode: AutoBuildMode;
  autoBuildDelayMs: number;
  outDir: string;
  pinnedRootFile: string;
  enableChktex: boolean;
  showBadBoxes: boolean;
  allowShellEscape: boolean;
  allowCustomTools: boolean;
  enableAgentTools: boolean;
}

export interface LatexSessionSnapshot {
  cwd: string;
  hasLatexProject: boolean;
  config: WorkspaceLatexConfig;
  recipes: LatexRecipeSpec[];
  build: BuildState;
  diagnostics: LatexDiagnostic[];
  index: ProjectIndex;
}

export type LatexSseEvent =
  | { type: 'snapshot'; snapshot: LatexSessionSnapshot }
  | { type: 'build-state'; build: BuildState }
  | { type: 'build-log'; chunk: string }
  | { type: 'diagnostics'; diagnostics: LatexDiagnostic[] }
  | { type: 'index'; index: ProjectIndex }
  | { type: 'files-changed'; files: string[] }
  | { type: 'pdf-updated'; pdfPath: string; mtimeMs: number }
  | { type: 'synctex-forward'; box: SyncTexForwardBox };
