import type {
  LabelEntry,
  MacroEntry,
  OutlineNode,
  OutlineNodeKind,
  WordCountResult,
} from './types.js';

export interface FlatSectionItem {
  kind: OutlineNodeKind;
  depth: number;
  title: string;
  file: string;
  line: number;
  label?: string;
  mathLatex?: string;
}

export interface TexIncludeEdge {
  kind: 'input' | 'include' | 'subfile' | 'import';
  target: string;
  line: number;
}

export interface ScannedTexFile {
  file: string;
  hasDocumentClass: boolean;
  hasBeginDocument: boolean;
  documentClass?: string;
  sections: FlatSectionItem[];
  includes: TexIncludeEdge[];
  bibFiles: string[];
  labels: LabelEntry[];
  macros: MacroEntry[];
  packages: string[];
}

const SECTION_DEPTH: Record<string, { kind: OutlineNodeKind; depth: number }> = {
  part: { kind: 'part', depth: 0 },
  chapter: { kind: 'chapter', depth: 1 },
  section: { kind: 'section', depth: 2 },
  subsection: { kind: 'subsection', depth: 3 },
  subsubsection: { kind: 'subsubsection', depth: 4 },
  paragraph: { kind: 'paragraph', depth: 5 },
};

/**
 * Strip unescaped `%` comment from one line while keeping character length optional.
 */
export function stripLineComment(line: string): { code: string; comment: string } {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '%') {
      let backslashes = 0;
      for (let b = i - 1; b >= 0 && line[b] === '\\'; b -= 1) backslashes += 1;
      if (backslashes % 2 === 0) {
        return { code: line.slice(0, i), comment: line.slice(i + 1) };
      }
    }
  }
  return { code: line, comment: '' };
}

/**
 * Read balanced `{...}` starting at `openBraceIdx` (`source[openBraceIdx] === '{'`).
 */
export function readBalancedBraces(
  source: string,
  openBraceIdx: number,
): { content: string; endIdx: number } | null {
  if (source[openBraceIdx] !== '{') return null;
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { content: source.slice(openBraceIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

function skipOptionalBracket(source: string, idx: number): number {
  let i = idx;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  if (source[i] !== '[') return i;
  let depth = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue; }
    if (source[i] === '[') depth += 1;
    else if (source[i] === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return idx;
}

function normalizeTexTarget(raw: string): string {
  const clean = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!clean) return '';
  return /\.[a-z0-9]+$/i.test(clean) ? clean : `${clean}.tex`;
}

function normalizeBibTarget(raw: string): string {
  const clean = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!clean) return '';
  return /\.bib$/i.test(clean) ? clean : `${clean}.bib`;
}

const MATH_ENV_SET = new Set([
  'equation', 'equation*',
  'align', 'align*',
  'gather', 'gather*',
  'multline', 'multline*',
  'flalign', 'flalign*',
  'alignat', 'alignat*',
  'eqnarray', 'eqnarray*',
]);

const ALIGNED_LIKE_ENVS = new Set([
  'align', 'align*', 'flalign', 'flalign*', 'alignat', 'alignat*', 'eqnarray', 'eqnarray*',
]);
const GATHERED_LIKE_ENVS = new Set([
  'gather', 'gather*', 'multline', 'multline*',
]);

const BLOCK_PARAGRAPH_ENV_SET = new Set([
  ...MATH_ENV_SET,
  'figure', 'figure*',
  'table', 'table*',
  'tabular', 'tabular*', 'tabularx',
  'theorem', 'lemma', 'proposition', 'corollary', 'definition', 'proof', 'remark', 'example',
  'algorithm', 'algorithmic',
  'verbatim', 'lstlisting', 'minted',
  'quote', 'quotation', 'verse', 'center', 'minipage',
]);

const LIST_ENV_SET = new Set(['itemize', 'enumerate', 'description']);
const SECTION_CMD_LINE_RE = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?=\s*\[|\s*\{)/;
const MAX_PARAGRAPH_SPAN = 40;

function countPrecedingBackslashes(line: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) count += 1;
  return count;
}

function findUnescapedDelimiter(line: string, delim: '\\[' | '\\]' | '$$', fromIdx = 0): number {
  let idx = line.indexOf(delim, fromIdx);
  while (idx !== -1) {
    const bs = countPrecedingBackslashes(line, idx);
    if (bs % 2 === 0) return idx;
    idx = line.indexOf(delim, idx + delim.length);
  }
  return -1;
}

function normalizeMathForKatex(rawBody: string, envName?: string): string {
  let body = rawBody
    .replace(/\\label\{[^}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\b/g, '')
    .replace(/\\tag\*?\{[^}]*\}/g, '')
    .trim();
  if (!body) return '';
  if (envName) {
    const esc = envName.replace(/\*/g, '\\*');
    body = body
      .replace(new RegExp(`^\\\\begin\\{${esc}\\}(?:\\{[^}]*\\})?\\s*`), '')
      .replace(new RegExp(`\\s*\\\\end\\{${esc}\\}$`), '')
      .trim();
    if (!body) return '';
    if (ALIGNED_LIKE_ENVS.has(envName)) {
      body = `\\begin{aligned}${body}\\end{aligned}`;
    } else if (GATHERED_LIKE_ENVS.has(envName)) {
      body = `\\begin{gathered}${body}\\end{gathered}`;
    }
  }
  return body.length > 512 ? body.slice(0, 512) : body;
}

function summarizeEquationTitle(rawBody: string, label: string | undefined, fallbackLabel: string): string {
  const compact = rawBody
    .replace(/\\begin\{[A-Za-z*]+\}(?:\{[^}]*\})?/g, ' ')
    .replace(/\\end\{[A-Za-z*]+\}/g, ' ')
    .replace(/\\label\{[^}]*\}/g, ' ')
    .replace(/\\(?:nonumber|notag|quad|qquad|hspace\{[^}]*\})\b/g, ' ')
    .replace(/\\tag\*?\{[^}]*\}/g, ' ')
    .replace(/(?:^|\s)&(?:\s|$)/g, ' ')
    .replace(/\\\\(?:\[[^\]]*\])?/g, ' ; ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = compact.length > 56 ? `${compact.slice(0, 55)}…` : compact;
  if (label) {
    return clipped ? `${label} · ${clipped}` : label;
  }
  return clipped || fallbackLabel;
}

/**
 * Determine the 1-based inclusive `[startLine, endLine]` range of the LaTeX paragraph
 * or semantic block enclosing `targetLine`. Shared by host SyncTeX & client editor flash.
 */
export function findTexParagraphRange(
  source: string,
  targetLine: number,
): { startLine: number; endLine: number } {
  const rawLines = String(source ?? '').replace(/\r\n/g, '\n').split('\n');
  const total = rawLines.length;
  if (total === 0) return { startLine: 1, endLine: 1 };
  const clamped = Math.min(total, Math.max(1, Math.floor(targetLine)));
  const targetIdx = clamped - 1;

  // 1. Check if target line sits inside a block environment or display math block
  const envStack: Array<{ env: string; startIdx: number }> = [];
  let displayDelim: { kind: '\\[' | '$$'; startIdx: number } | null = null;
  let enclosingBlock: { startIdx: number; endIdx: number } | null = null;
  let enclosingList: { startIdx: number; endIdx: number } | null = null;

  for (let i = 0; i < total; i += 1) {
    const { code } = stripLineComment(rawLines[i]);

    // Check \[ ... \] and $$ ... $$ display math blocks
    if (!displayDelim) {
      const openBracket = findUnescapedDelimiter(code, '\\[');
      const openDollars = findUnescapedDelimiter(code, '$$');
      if (openBracket !== -1 && (openDollars === -1 || openBracket < openDollars)) {
        const closeBracket = findUnescapedDelimiter(code, '\\]', openBracket + 2);
        if (closeBracket !== -1) {
          if (i === targetIdx) return { startLine: i + 1, endLine: i + 1 };
        } else {
          displayDelim = { kind: '\\[', startIdx: i };
        }
      } else if (openDollars !== -1) {
        const closeDollars = findUnescapedDelimiter(code, '$$', openDollars + 2);
        if (closeDollars !== -1) {
          if (i === targetIdx) return { startLine: i + 1, endLine: i + 1 };
        } else {
          displayDelim = { kind: '$$', startIdx: i };
        }
      }
    } else {
      const closeDelim = displayDelim.kind === '\\[' ? '\\]' : '$$';
      if (findUnescapedDelimiter(code, closeDelim) !== -1) {
        if (targetIdx >= displayDelim.startIdx && targetIdx <= i) {
          return { startLine: displayDelim.startIdx + 1, endLine: i + 1 };
        }
        displayDelim = null;
      }
    }

    // Track \begin{...} / \end{...} on this line
    const tokenRe = /\\(begin|end)\{([A-Za-z*]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(code)) !== null) {
      const action = m[1];
      const env = m[2];
      if (action === 'begin') {
        envStack.push({ env, startIdx: i });
      } else {
        for (let s = envStack.length - 1; s >= 0; s -= 1) {
          if (envStack[s].env === env) {
            const popped = envStack.splice(s, 1)[0];
            if (targetIdx >= popped.startIdx && targetIdx <= i) {
              if (BLOCK_PARAGRAPH_ENV_SET.has(env) && !enclosingBlock) {
                enclosingBlock = { startIdx: popped.startIdx, endIdx: i };
              } else if (LIST_ENV_SET.has(env) && !enclosingList) {
                enclosingList = { startIdx: popped.startIdx, endIdx: i };
              }
            }
            break;
          }
        }
      }
    }
  }

  if (enclosingBlock && (enclosingBlock.endIdx - enclosingBlock.startIdx + 1) <= MAX_PARAGRAPH_SPAN * 2) {
    return { startLine: enclosingBlock.startIdx + 1, endLine: enclosingBlock.endIdx + 1 };
  }

  // 2. If inside a list environment (itemize/enumerate/description), narrow to the enclosing \item
  if (enclosingList) {
    const minIdx = enclosingList.startIdx + 1;
    const maxIdx = enclosingList.endIdx - 1;
    let startIdx = targetIdx;
    while (startIdx > minIdx) {
      const curCode = stripLineComment(rawLines[startIdx]).code;
      if (/^\s*\\item(?:\b|\[)/.test(curCode)) break;
      const prevCode = stripLineComment(rawLines[startIdx - 1]).code.trim();
      if (!prevCode || /\\par\b/.test(prevCode)) break;
      startIdx -= 1;
    }
    let endIdx = targetIdx;
    while (endIdx < maxIdx) {
      const nextCode = stripLineComment(rawLines[endIdx + 1]).code.trim();
      if (!nextCode || /^\\item(?:\b|\[)/.test(nextCode) || /\\par\b/.test(nextCode)) break;
      endIdx += 1;
    }
    return {
      startLine: Math.max(1, startIdx + 1),
      endLine: Math.min(total, endIdx + 1),
    };
  }

  // 3. Check if target line itself is a heading or blank/comment-only line
  const targetCode = stripLineComment(rawLines[targetIdx]).code;
  if (!targetCode.trim()) return { startLine: clamped, endLine: clamped };
  if (SECTION_CMD_LINE_RE.test(targetCode)) {
    return { startLine: clamped, endLine: clamped };
  }

  const isBoundaryLine = (lineText: string): boolean => {
    const code = stripLineComment(lineText).code.trim();
    if (!code) return true;
    if (SECTION_CMD_LINE_RE.test(code)) return true;
    if (/^\\(?:begin|end)\{[A-Za-z*]+\}/.test(code)) return true;
    if (/^\\par\b/.test(code)) return true;
    if (/^\\(?:documentclass|usepackage|maketitle|tableofcontents|bibliography|bibliographystyle|input|include|subfile|newpage|clearpage|pagebreak|noindent\s*$)\b/.test(code)) {
      return true;
    }
    if (findUnescapedDelimiter(code, '\\[') !== -1 || findUnescapedDelimiter(code, '\\]') !== -1 || findUnescapedDelimiter(code, '$$') !== -1) {
      return true;
    }
    return false;
  };

  if (isBoundaryLine(rawLines[targetIdx])) {
    return { startLine: clamped, endLine: clamped };
  }

  // 4. Normal prose paragraph: scan up & down until blank/structural boundary
  let startIdx = targetIdx;
  while (startIdx > 0 && (targetIdx - startIdx) < MAX_PARAGRAPH_SPAN) {
    const prevRaw = rawLines[startIdx - 1];
    if (isBoundaryLine(prevRaw)) break;
    const prevCode = stripLineComment(prevRaw).code;
    if (/\\par\s*$/.test(prevCode.trim())) break;
    startIdx -= 1;
  }

  let endIdx = targetIdx;
  while (endIdx < total - 1 && (endIdx - startIdx + 1) < MAX_PARAGRAPH_SPAN) {
    const curCode = stripLineComment(rawLines[endIdx]).code;
    if (/\\par\s*$/.test(curCode.trim())) break;
    const nextRaw = rawLines[endIdx + 1];
    if (isBoundaryLine(nextRaw)) break;
    endIdx += 1;
  }

  return { startLine: startIdx + 1, endLine: endIdx + 1 };
}

export function scanTexDocument(source: string, fileRel: string): ScannedTexFile {
  const rawLines = source.replace(/\r\n/g, '\n').split('\n');
  const sections: FlatSectionItem[] = [];
  const includes: TexIncludeEdge[] = [];
  const bibSet = new Set<string>();
  const labels: LabelEntry[] = [];
  const macros: MacroEntry[] = [];
  const pkgSet = new Set<string>();

  let hasDocumentClass = false;
  let hasBeginDocument = false;
  let documentClass: string | undefined;
  let inVerbatimEnv: string | null = null;
  let currentSectionTitle: string | undefined;

  // Track active float/math environment for richer outline & label previews
  let activeFloat: { kind: 'figure' | 'table'; startLine: number; caption?: string; label?: string } | null = null;
  let activeMathEnv: { env: string; startLine: number; lines: string[]; label?: string } | null = null;
  let activeDisplayMath: { delim: '\\[' | '$$'; startLine: number; lines: string[]; label?: string } | null = null;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNum = idx + 1;
    const rawLine = rawLines[idx];

    if (inVerbatimEnv) {
      if (rawLine.includes(`\\end{${inVerbatimEnv}}`)) inVerbatimEnv = null;
      continue;
    }

    const { code, comment } = stripLineComment(rawLine);

    // Check TODO / FIXME comments
    const todoMatch = /^\s*(?:TODO|FIXME)\b[:\s-]*(.+)$/i.exec(comment);
    if (todoMatch) {
      sections.push({
        kind: 'todo',
        depth: 6,
        title: todoMatch[1].trim(),
        file: fileRel,
        line: lineNum,
      });
    }

    const verbBegin = /\\begin\{(verbatim|lstlisting|minted)\}/.exec(code);
    if (verbBegin && !code.includes(`\\end{${verbBegin[1]}}`)) {
      inVerbatimEnv = verbBegin[1];
      continue;
    }

    if (!code.trim()) {
      if (activeMathEnv) activeMathEnv.lines.push('');
      if (activeDisplayMath) activeDisplayMath.lines.push('');
      continue;
    }

    // Document class & begin{document}
    const docClassMatch = /\\documentclass(?:\[[^\]]*\])?\{([^}]+)\}/.exec(code);
    if (docClassMatch) {
      hasDocumentClass = true;
      documentClass = docClassMatch[1].trim();
    }
    if (code.includes('\\begin{document}')) {
      hasBeginDocument = true;
    }

    // Packages
    const pkgRegex = /\\usepackage(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let pm: RegExpExecArray | null;
    while ((pm = pkgRegex.exec(code)) !== null) {
      for (const p of pm[1].split(',')) {
        const clean = p.trim();
        if (clean) pkgSet.add(clean);
      }
    }

    // Section headings
    const secRegex = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?=\s*\[|\s*\{)/g;
    let sm: RegExpExecArray | null;
    while ((sm = secRegex.exec(code)) !== null) {
      const cmd = sm[1];
      const meta = SECTION_DEPTH[cmd];
      const afterOpt = skipOptionalBracket(code, sm.index + sm[0].length);
      let openIdx = afterOpt;
      while (openIdx < code.length && /\s/.test(code[openIdx])) openIdx += 1;
      const braced = readBalancedBraces(code, openIdx);
      if (braced && meta) {
        const title = braced.content.replace(/\s+/g, ' ').trim() || `(${cmd})`;
        currentSectionTitle = title;
        sections.push({
          kind: meta.kind,
          depth: meta.depth,
          title,
          file: fileRel,
          line: lineNum,
        });
      }
    }

    // Float environments (figure / table)
    const floatBegin = /\\begin\{(figure|table)\*?\}/.exec(code);
    if (floatBegin) {
      activeFloat = { kind: floatBegin[1] as 'figure' | 'table', startLine: lineNum };
    }
    if (activeFloat) {
      const capIdx = code.indexOf('\\caption');
      if (capIdx !== -1) {
        const afterOpt = skipOptionalBracket(code, capIdx + '\\caption'.length + (code[capIdx + 8] === '*' ? 1 : 0));
        let openIdx = afterOpt;
        while (openIdx < code.length && /\s/.test(code[openIdx])) openIdx += 1;
        const braced = readBalancedBraces(code, openIdx);
        if (braced) activeFloat.caption = braced.content.replace(/\s+/g, ' ').trim();
      }
      const lblMatch = /\\label\{([^}]+)\}/.exec(code);
      if (lblMatch) activeFloat.label = lblMatch[1].trim();

      if (new RegExp(`\\\\end\\{${activeFloat.kind}\\*?\\}`).test(code)) {
        sections.push({
          kind: activeFloat.kind,
          depth: 6,
          title: activeFloat.caption || activeFloat.label || `${activeFloat.kind} (L${activeFloat.startLine})`,
          file: fileRel,
          line: activeFloat.startLine,
          label: activeFloat.label,
        });
        activeFloat = null;
      }
    }

    // Math environments & display math blocks (for outline equations + \ref hover previews)
    const envBeginMatch = /\\begin\{([A-Za-z*]+)\}/.exec(code);
    if (envBeginMatch && MATH_ENV_SET.has(envBeginMatch[1])) {
      activeMathEnv = { env: envBeginMatch[1], startLine: lineNum, lines: [code] };
    } else if (activeMathEnv) {
      activeMathEnv.lines.push(code);
    }

    if (!activeMathEnv) {
      if (!activeDisplayMath) {
        const openBracket = findUnescapedDelimiter(code, '\\[');
        const openDollars = findUnescapedDelimiter(code, '$$');
        if (openBracket !== -1 && (openDollars === -1 || openBracket < openDollars)) {
          const closeBracket = findUnescapedDelimiter(code, '\\]', openBracket + 2);
          if (closeBracket !== -1) {
            const inner = code.slice(openBracket + 2, closeBracket);
            const eqLabel = /\\label\{([^}]+)\}/.exec(inner)?.[1]?.trim();
            const mathLatex = normalizeMathForKatex(inner);
            sections.push({
              kind: 'equation',
              depth: 6,
              title: summarizeEquationTitle(inner, eqLabel, `equation (L${lineNum})`),
              file: fileRel,
              line: lineNum,
              ...(eqLabel ? { label: eqLabel } : {}),
              ...(mathLatex ? { mathLatex } : {}),
            });
          } else {
            activeDisplayMath = {
              delim: '\\[',
              startLine: lineNum,
              lines: [code.slice(openBracket + 2)],
            };
          }
        } else if (openDollars !== -1) {
          const closeDollars = findUnescapedDelimiter(code, '$$', openDollars + 2);
          if (closeDollars !== -1) {
            const inner = code.slice(openDollars + 2, closeDollars);
            const eqLabel = /\\label\{([^}]+)\}/.exec(inner)?.[1]?.trim();
            const mathLatex = normalizeMathForKatex(inner);
            sections.push({
              kind: 'equation',
              depth: 6,
              title: summarizeEquationTitle(inner, eqLabel, `equation (L${lineNum})`),
              file: fileRel,
              line: lineNum,
              ...(eqLabel ? { label: eqLabel } : {}),
              ...(mathLatex ? { mathLatex } : {}),
            });
          } else {
            activeDisplayMath = {
              delim: '$$',
              startLine: lineNum,
              lines: [code.slice(openDollars + 2)],
            };
          }
        }
      } else {
        const closeDelim = activeDisplayMath.delim === '\\[' ? '\\]' : '$$';
        const closeIdx = findUnescapedDelimiter(code, closeDelim);
        if (closeIdx !== -1) {
          activeDisplayMath.lines.push(code.slice(0, closeIdx));
          const rawInner = activeDisplayMath.lines.join('\n');
          const eqLabel = activeDisplayMath.label || /\\label\{([^}]+)\}/.exec(rawInner)?.[1]?.trim();
          const mathLatex = normalizeMathForKatex(rawInner);
          sections.push({
            kind: 'equation',
            depth: 6,
            title: summarizeEquationTitle(rawInner, eqLabel, `equation (L${activeDisplayMath.startLine})`),
            file: fileRel,
            line: activeDisplayMath.startLine,
            ...(eqLabel ? { label: eqLabel } : {}),
            ...(mathLatex ? { mathLatex } : {}),
          });
          if (mathLatex) {
            for (const l of labels) {
              if (l.file === fileRel && l.line >= activeDisplayMath.startLine && l.line <= lineNum) {
                l.mathPreview = mathLatex;
              }
            }
          }
          activeDisplayMath = null;
        } else {
          activeDisplayMath.lines.push(code);
        }
      }
    }

    // Includes (\input, \include, \subfile, \import)
    const incRegex = /\\(input|include|subfile)\{([^}]+)\}/g;
    let im: RegExpExecArray | null;
    while ((im = incRegex.exec(code)) !== null) {
      const target = normalizeTexTarget(im[2]);
      if (target) {
        includes.push({
          kind: im[1] as 'input' | 'include' | 'subfile',
          target,
          line: lineNum,
        });
      }
    }
    const importRegex = /\\(?:sub)?import\{([^}]+)\}\{([^}]+)\}/g;
    while ((im = importRegex.exec(code)) !== null) {
      const dir = im[1].trim().replaceAll('\\', '/').replace(/\/+$/, '');
      const file = normalizeTexTarget(im[2]);
      if (file) {
        includes.push({
          kind: 'import',
          target: dir ? `${dir}/${file}` : file,
          line: lineNum,
        });
      }
    }

    // Bibliography files (\bibliography{a,b}, \addbibresource{refs.bib})
    const bibRegex = /\\(bibliography|addbibresource)(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let bm: RegExpExecArray | null;
    while ((bm = bibRegex.exec(code)) !== null) {
      for (const item of bm[2].split(',')) {
        const target = normalizeBibTarget(item);
        if (target) bibSet.add(target);
      }
    }

    // Labels
    const labelRegex = /\\label\{([^}]+)\}/g;
    let lm: RegExpExecArray | null;
    while ((lm = labelRegex.exec(code)) !== null) {
      const labelName = lm[1].trim();
      if (!labelName) continue;
      const startCtx = Math.max(0, idx - 2);
      const endCtx = Math.min(rawLines.length, idx + 3);
      const snippet = rawLines.slice(startCtx, endCtx).join('\n').trim();
      labels.push({
        label: labelName,
        file: fileRel,
        line: lineNum,
        contextSnippet: snippet,
        sectionTitle: currentSectionTitle,
      });
      if (activeMathEnv && !activeMathEnv.label) activeMathEnv.label = labelName;
      if (activeDisplayMath && !activeDisplayMath.label) activeDisplayMath.label = labelName;
    }

    if (activeMathEnv && code.includes(`\\end{${activeMathEnv.env}}`)) {
      const fullMath = activeMathEnv.lines.join('\n');
      const cleanedMath = fullMath
        .replace(/\\label\{[^}]+\}/g, '')
        .trim();
      const mathLatex = normalizeMathForKatex(fullMath, activeMathEnv.env);
      const eqLabel = activeMathEnv.label || /\\label\{([^}]+)\}/.exec(fullMath)?.[1]?.trim();
      sections.push({
        kind: 'equation',
        depth: 6,
        title: summarizeEquationTitle(fullMath, eqLabel, `${activeMathEnv.env} (L${activeMathEnv.startLine})`),
        file: fileRel,
        line: activeMathEnv.startLine,
        ...(eqLabel ? { label: eqLabel } : {}),
        ...(mathLatex ? { mathLatex } : {}),
      });
      for (const l of labels) {
        if (l.file === fileRel && l.line >= activeMathEnv.startLine && l.line <= lineNum) {
          l.mathPreview = cleanedMath;
        }
      }
      activeMathEnv = null;
    }

    // Custom macros (\newcommand{\foo}[2]{...}, \DeclareMathOperator{\argmin}{...})
    const macroRegex = /\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\{\\([A-Za-z@]+)\}(?:\[(\d+)\])?/g;
    let mm: RegExpExecArray | null;
    while ((mm = macroRegex.exec(code)) !== null) {
      macros.push({
        name: mm[1],
        argCount: mm[2] ? Number.parseInt(mm[2], 10) : 0,
        file: fileRel,
        line: lineNum,
        definition: code.trim(),
      });
    }
    const mathOpRegex = /\\DeclareMathOperator\*?\{\\([A-Za-z@]+)\}\{([^}]*)\}/g;
    while ((mm = mathOpRegex.exec(code)) !== null) {
      macros.push({
        name: mm[1],
        argCount: 0,
        file: fileRel,
        line: lineNum,
        definition: `\\operatorname{${mm[2]}}`,
      });
    }
  }

  return {
    file: fileRel,
    hasDocumentClass,
    hasBeginDocument,
    documentClass,
    sections,
    includes,
    bibFiles: [...bibSet],
    labels,
    macros,
    packages: [...pkgSet],
  };
}

/**
 * Assemble a nested `OutlineNode[]` tree from an ordered list of `FlatSectionItem`s.
 */
export function buildOutlineTree(items: FlatSectionItem[]): OutlineNode[] {
  const root: OutlineNode[] = [];
  const stack: Array<{ depth: number; node: OutlineNode }> = [];

  items.forEach((item, index) => {
    const node: OutlineNode = {
      id: `outline-${index}-${item.file}:${item.line}`,
      kind: item.kind,
      title: item.title,
      file: item.file,
      line: item.line,
      ...(item.label ? { label: item.label } : {}),
      ...(item.mathLatex ? { mathLatex: item.mathLatex } : {}),
      children: [],
    };

    if (item.depth >= 6) {
      // Attach figures/tables/todos under active deepest heading, or top-level if none
      const parent = stack[stack.length - 1]?.node;
      if (parent) parent.children.push(node);
      else root.push(node);
      return;
    }

    while (stack.length > 0 && stack[stack.length - 1].depth >= item.depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]?.node;
    if (parent) parent.children.push(node);
    else root.push(node);

    stack.push({ depth: item.depth, node });
  });

  return root;
}

export interface MathHoverSpan {
  latex: string;
  displayMode: boolean;
  from: number;
  to: number;
}

/**
 * Locate enclosing math formula (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`, or math environments)
 * around character `offset` in `source` for live KaTeX hover rendering.
 */
export function findMathSpanAtOffset(source: string, offset: number): MathHoverSpan | null {
  if (!source || offset < 0 || offset > source.length) return null;

  // Bounded window around offset (8 KB) keeps hover O(1) even in large manuscripts
  const winStart = Math.max(0, offset - 4096);
  const winEnd = Math.min(source.length, offset + 4096);
  const slice = source.slice(winStart, winEnd);
  const relPos = offset - winStart;

  // 1. Display environments: \begin{equation|align|gather|multline|...}...\end{...}
  const envRe = /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|flalign\*?|cases|[pbvBV]?matrix)\}([\s\S]*?)\\end\{\1\}/g;
  let m: RegExpExecArray | null;
  while ((m = envRe.exec(slice)) !== null) {
    const from = m.index;
    const to = m.index + m[0].length;
    if (relPos >= from && relPos <= to) {
      const inner = m[0].replace(/\\label\{[^}]*\}/g, '').trim();
      return { latex: inner, displayMode: true, from: winStart + from, to: winStart + to };
    }
  }

  // 2. \[ ... \] and \( ... \)
  const bracketRe = /(\\\[([\s\S]*?)\\\])|(\\\(([\s\S]*?)\\\))/g;
  while ((m = bracketRe.exec(slice)) !== null) {
    const from = m.index;
    const to = m.index + m[0].length;
    if (relPos >= from && relPos <= to) {
      const isDisplay = m[1] !== undefined;
      const body = (isDisplay ? m[2] : m[4]).replace(/\\label\{[^}]*\}/g, '').trim();
      if (!body) return null;
      return { latex: body, displayMode: isDisplay, from: winStart + from, to: winStart + to };
    }
  }

  // 3. $$ ... $$ and inline $ ... $
  const dollarRe = /(\$\$([\s\S]*?)\$\$)|((?<!\\)\$(?!\$)([^\n$]+?)(?<!\\)\$)/g;
  while ((m = dollarRe.exec(slice)) !== null) {
    const from = m.index;
    const to = m.index + m[0].length;
    if (relPos >= from && relPos <= to) {
      const isDisplay = m[1] !== undefined;
      const body = (isDisplay ? m[2] : m[4]).trim();
      if (!body) return null;
      return { latex: body, displayMode: isDisplay, from: winStart + from, to: winStart + to };
    }
  }

  return null;
}

export type LatexHoverTarget =
  | { kind: 'cite'; keys: string[]; activeKey: string; from: number; to: number }
  | { kind: 'ref'; label: string; from: number; to: number }
  | { kind: 'math'; span: MathHoverSpan };

/**
 * Inspect token at `offset` for `\cite*{...}`, `\ref*{...}`, or math spans.
 */
export function findLatexHoverTarget(source: string, offset: number): LatexHoverTarget | null {
  const lineStart = source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const lineEndIdx = source.indexOf('\n', offset);
  const lineEnd = lineEndIdx === -1 ? source.length : lineEndIdx;
  const line = source.slice(lineStart, lineEnd);
  const col = offset - lineStart;

  const cmdRe = /\\(cite[a-zA-Z*]*|parencite\*?|footcite|textcite|autocite|ref|eqref|autoref|cref|Cref|pageref)(?:\[[^\]]*\])*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (col >= start && col <= end) {
      const cmdName = m[1];
      const argText = m[2];
      const braceStartCol = m.index + m[0].lastIndexOf('{') + 1;
      if (cmdName.includes('cite')) {
        const keys = argText.split(',').map(s => s.trim()).filter(Boolean);
        let activeKey = keys[0] ?? '';
        let scanCol = braceStartCol;
        for (const rawPart of argText.split(',')) {
          const partEnd = scanCol + rawPart.length;
          if (col >= scanCol && col <= partEnd && rawPart.trim()) {
            activeKey = rawPart.trim();
            break;
          }
          scanCol = partEnd + 1;
        }
        if (keys.length > 0) {
          return {
            kind: 'cite',
            keys,
            activeKey,
            from: lineStart + start,
            to: lineStart + end,
          };
        }
      } else if (argText.trim()) {
        return {
          kind: 'ref',
          label: argText.trim(),
          from: lineStart + start,
          to: lineStart + end,
        };
      }
    }
  }

  const mathSpan = findMathSpanAtOffset(source, offset);
  if (mathSpan) return { kind: 'math', span: mathSpan };
  return null;
}

/**
 * Pure TypeScript fallback word counter when `texcount` is unavailable.
 */
export function countTexWordsFallback(files: Array<{ file: string; content: string }>): WordCountResult {
  let wordsInText = 0;
  let wordsInHeaders = 0;
  let wordsInCaptions = 0;
  let cjkChars = 0;
  let mathInline = 0;
  let mathDisplay = 0;

  const countWordsAndCjk = (text: string): { latin: number; cjk: number } => {
    const cjkMatches = text.match(/[\u4E00-\u9FFF\u3400-\u4DBF]/g);
    const cjk = cjkMatches ? cjkMatches.length : 0;
    const withoutCjk = text.replace(/[\u4E00-\u9FFF\u3400-\u4DBF]/g, ' ');
    const latinMatches = withoutCjk.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g);
    return { latin: latinMatches ? latinMatches.length : 0, cjk };
  };

  for (const { content } of files) {
    // Focus on document body if \begin{document} exists
    const beginIdx = content.indexOf('\\begin{document}');
    const endIdx = content.lastIndexOf('\\end{document}');
    let body = beginIdx !== -1
      ? content.slice(beginIdx + '\\begin{document}'.length, endIdx !== -1 ? endIdx : undefined)
      : content;

    // Strip comments
    body = body
      .split(/\r?\n/)
      .map(l => stripLineComment(l).code)
      .join('\n');

    // Count & remove display math
    body = body.replace(/\\begin\{(?:equation|align|gather|multline|flalign)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline|flalign)\*?\}/g, () => {
      mathDisplay += 1;
      return ' ';
    });
    body = body.replace(/(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g, () => {
      mathDisplay += 1;
      return ' ';
    });

    // Count & remove inline math
    body = body.replace(/((?<!\\)\$(?!\$)[^\n$]+?(?<!\\)\$|\\\([\s\S]*?\\\))/g, () => {
      mathInline += 1;
      return ' ';
    });

    // Extract section headers
    body = body.replace(/\\(?:part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{([^}]*)\}/g, (_, title) => {
      const c = countWordsAndCjk(title);
      wordsInHeaders += c.latin + c.cjk;
      cjkChars += c.cjk;
      return ' ';
    });

    // Extract captions
    body = body.replace(/\\caption\*?(?:\[[^\]]*\])?\{([^}]*)\}/g, (_, cap) => {
      const c = countWordsAndCjk(cap);
      wordsInCaptions += c.latin + c.cjk;
      cjkChars += c.cjk;
      return ' ';
    });

    // Strip non-prose commands
    body = body
      .replace(/\\(?:cite[a-zA-Z*]*|ref|eqref|autoref|cref|label|usepackage|input|include|bibliography|addbibresource|includegraphics)(?:\[[^\]]*\])*\{[^}]*\}/g, ' ')
      .replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
      .replace(/\\[A-Za-z@]+\*?/g, ' ')
      .replace(/[{}[\]~]/g, ' ');

    const bodyCount = countWordsAndCjk(body);
    wordsInText += bodyCount.latin;
    cjkChars += bodyCount.cjk;
  }

  const total = wordsInText + cjkChars + wordsInHeaders + wordsInCaptions;
  return {
    source: 'builtin',
    wordsInText: wordsInText + cjkChars,
    wordsInHeaders,
    wordsInCaptions,
    cjkChars,
    mathInline,
    mathDisplay,
    total,
  };
}
