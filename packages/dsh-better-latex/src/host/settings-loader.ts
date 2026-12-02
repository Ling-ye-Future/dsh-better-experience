import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AutoBuildMode,
  LatexRecipeSpec,
  LatexToolSpec,
  WorkspaceLatexConfig,
} from '../shared/types.js';
import { isStandardTexToolCommand } from './security.js';

export const BUILTIN_TOOLS: Record<string, LatexToolSpec> = {
  'latexmk-xelatex': {
    name: 'latexmk-xelatex',
    command: 'latexmk',
    args: ['-xelatex', '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_ARG%', '%DOC%'],
  },
  'latexmk-pdflatex': {
    name: 'latexmk-pdflatex',
    command: 'latexmk',
    args: ['-pdf', '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_ARG%', '%DOC%'],
  },
  'latexmk-lualatex': {
    name: 'latexmk-lualatex',
    command: 'latexmk',
    args: ['-lualatex', '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_ARG%', '%DOC%'],
  },
  'latexmk-minted': {
    name: 'latexmk-minted',
    command: 'latexmk',
    args: ['-xelatex', '-shell-escape', '-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_ARG%', '%DOC%'],
  },
  xelatex: {
    name: 'xelatex',
    command: 'xelatex',
    args: ['-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_OPT%', '%DOC%'],
  },
  pdflatex: {
    name: 'pdflatex',
    command: 'pdflatex',
    args: ['-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_OPT%', '%DOC%'],
  },
  lualatex: {
    name: 'lualatex',
    command: 'lualatex',
    args: ['-synctex=1', '-interaction=nonstopmode', '-file-line-error', '%OUTDIR_OPT%', '%DOC%'],
  },
  bibtex: {
    name: 'bibtex',
    command: 'bibtex',
    args: ['%AUXFILE%'],
  },
  biber: {
    name: 'biber',
    command: 'biber',
    args: ['%OUTDIR_BIBER%', '%DOCFILE%'],
  },
  tectonic: {
    name: 'tectonic',
    command: 'tectonic',
    args: ['-X', 'compile', '--synctex', '--keep-logs', '%OUTDIR_TECTONIC%', '%DOC%'],
  },
};

export const BUILTIN_RECIPES: readonly LatexRecipeSpec[] = [
  {
    id: 'latexmk-xelatex',
    label: 'latexmk (XeLaTeX)',
    description: 'Recommended for CJK & modern OpenType fonts',
    tools: ['latexmk-xelatex'],
  },
  {
    id: 'latexmk-pdflatex',
    label: 'latexmk (pdfLaTeX)',
    description: 'Standard for IEEE / ACM / arXiv English papers',
    tools: ['latexmk-pdflatex'],
  },
  {
    id: 'latexmk-lualatex',
    label: 'latexmk (LuaLaTeX)',
    description: 'Lua-scriptable TeX engine via latexmk',
    tools: ['latexmk-lualatex'],
  },
  {
    id: 'xelatex-bibtex',
    label: 'XeLaTeX → BibTeX → XeLaTeX ×2',
    description: 'Classic multi-pass XeLaTeX + BibTeX chain',
    tools: ['xelatex', 'bibtex', 'xelatex', 'xelatex'],
  },
  {
    id: 'pdflatex-bibtex',
    label: 'pdfLaTeX → BibTeX → pdfLaTeX ×2',
    description: 'Classic multi-pass pdfLaTeX + BibTeX chain',
    tools: ['pdflatex', 'bibtex', 'pdflatex', 'pdflatex'],
  },
  {
    id: 'xelatex-biber',
    label: 'XeLaTeX → Biber → XeLaTeX ×2',
    description: 'Multi-pass XeLaTeX + BibLaTeX/Biber chain',
    tools: ['xelatex', 'biber', 'xelatex', 'xelatex'],
  },
  {
    id: 'tectonic',
    label: 'Tectonic',
    description: 'Self-contained Tectonic compiler with SyncTeX',
    tools: ['tectonic'],
  },
  {
    id: 'latexmk-minted',
    label: 'latexmk (XeLaTeX + -shell-escape)',
    description: 'For minted / externalized TikZ (requires allowShellEscape)',
    tools: ['latexmk-minted'],
    requiresShellEscape: true,
  },
];

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from `.vscode/settings.json` (JSONC).
 */
export function parseJsoncObject(raw: string): Record<string, any> {
  let out = '';
  let inStr = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  const parsed = JSON.parse(withoutTrailingCommas);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

export interface LoadedWorkspaceSettings {
  config: WorkspaceLatexConfig;
  tools: Map<string, LatexToolSpec>;
  recipes: LatexRecipeSpec[];
}

function mapVscodeAutoBuild(raw: unknown): AutoBuildMode | undefined {
  if (raw === 'onFileChange') return 'onChange';
  if (raw === 'onSave') return 'onSave';
  if (raw === 'never') return 'never';
  return undefined;
}

export async function loadEffectiveWorkspaceSettings(
  cwd: string,
  hostDefaults: WorkspaceLatexConfig,
  overrides: Partial<WorkspaceLatexConfig> = {},
): Promise<LoadedWorkspaceSettings> {
  const tools = new Map<string, LatexToolSpec>(Object.entries(BUILTIN_TOOLS));
  const recipes: LatexRecipeSpec[] = [...BUILTIN_RECIPES];
  const mergedConfig: WorkspaceLatexConfig = { ...hostDefaults };

  try {
    const vscodePath = path.join(cwd, '.vscode', 'settings.json');
    const raw = await readFile(vscodePath, 'utf8');
    const settings = parseJsoncObject(raw);

    const wsOutDir = settings['latex-workshop.latex.outDir'];
    if (typeof wsOutDir === 'string' && wsOutDir.trim()) {
      mergedConfig.outDir = wsOutDir.replace(/^%DIR%\/?/, '').trim();
    }

    const wsRoot = settings['latex-workshop.latex.rootFile.name'];
    if (typeof wsRoot === 'string' && wsRoot.trim()) {
      mergedConfig.pinnedRootFile = wsRoot.trim().replaceAll('\\', '/');
    }

    const wsAuto = mapVscodeAutoBuild(settings['latex-workshop.latex.autoBuild.run']);
    if (wsAuto) mergedConfig.autoBuildMode = wsAuto;

    const wsTools = settings['latex-workshop.latex.tools'];
    if (Array.isArray(wsTools)) {
      for (const item of wsTools) {
        if (item && typeof item.name === 'string' && typeof item.command === 'string') {
          tools.set(item.name, {
            name: item.name,
            command: item.command,
            args: Array.isArray(item.args) ? item.args.map(String) : [],
            ...(item.env && typeof item.env === 'object' ? { env: item.env } : {}),
          });
        }
      }
    }

    const wsRecipes = settings['latex-workshop.latex.recipes'];
    if (Array.isArray(wsRecipes) && wsRecipes.length > 0) {
      wsRecipes.forEach((r, idx) => {
        if (r && typeof r.name === 'string' && Array.isArray(r.tools)) {
          const toolNames = r.tools.map(String);
          const id = `vscode:${idx}:${r.name}`;
          const requiresShell = toolNames.some((tn: string) => {
            const spec = tools.get(tn);
            return spec?.args.some(a => /shell-escape|enable-write18/i.test(a));
          });
          const requiresCustomTools = toolNames.some((tn: string) => {
            const spec = tools.get(tn);
            return Boolean(spec && !isStandardTexToolCommand(spec.command));
          });
          recipes.unshift({
            id,
            label: `${r.name} (.vscode)`,
            tools: toolNames,
            requiresShellEscape: requiresShell,
            requiresCustomTools,
          });
        }
      });
    }
  } catch {
    // No .vscode/settings.json or unreadable — use defaults cleanly.
  }

  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) {
      (mergedConfig as any)[k] = v;
    }
  }

  return { config: mergedConfig, tools, recipes };
}

/**
 * Expand LaTeX Workshop placeholders (`%DOC%`, `%DOCFILE%`, `%DIR%`, `%OUTDIR%`, etc.)
 * into concrete CLI arguments without invoking a shell.
 */
export function expandToolArgs(
  rawArgs: readonly string[],
  context: {
    cwd: string;
    rootAbs: string;
    outDirAbs: string;
    hasCustomOutDir: boolean;
  },
): string[] {
  const rootDir = path.dirname(context.rootAbs);
  const ext = path.extname(context.rootAbs);
  const docFile = path.basename(context.rootAbs, ext);
  const docNoExtAbs = path.join(rootDir, docFile);
  const auxTarget = context.hasCustomOutDir ? path.join(context.outDirAbs, docFile) : docFile;

  const expanded: string[] = [];
  for (const raw of rawArgs) {
    if (raw === '%OUTDIR_ARG%') {
      if (context.hasCustomOutDir) expanded.push(`-outdir=${context.outDirAbs}`);
      continue;
    }
    if (raw === '%OUTDIR_OPT%') {
      if (context.hasCustomOutDir) expanded.push(`-output-directory=${context.outDirAbs}`);
      continue;
    }
    if (raw === '%OUTDIR_BIBER%') {
      if (context.hasCustomOutDir) expanded.push(`--output-directory=${context.outDirAbs}`);
      continue;
    }
    if (raw === '%OUTDIR_TECTONIC%') {
      if (context.hasCustomOutDir) expanded.push('--outdir', context.outDirAbs);
      continue;
    }
    const replaced = raw
      .replaceAll('%WORKSPACE_FOLDER%', context.cwd)
      .replaceAll('%DIR%', rootDir)
      .replaceAll('%OUTDIR%', context.outDirAbs)
      .replaceAll('%DOC%', docNoExtAbs)
      .replaceAll('%DOC_EXT%', context.rootAbs)
      .replaceAll('%DOCFILE%', docFile)
      .replaceAll('%AUXFILE%', auxTarget);
    if (replaced !== '') expanded.push(replaced);
  }
  return expanded;
}
