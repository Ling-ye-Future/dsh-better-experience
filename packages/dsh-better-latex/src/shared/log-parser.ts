import type { LatexDiagnostic } from './types.js';

function normalizeRelPath(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').replaceAll('\\', '/').replace(/^\.\//, '');
  return cleaned || fallback;
}

/**
 * Unwrap TeX's hard 79-column log line wrapping heuristics where safe.
 */
function unwrapLogLines(raw: string): string[] {
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    let cur = rawLines[i];
    while (
      cur.length === 79
      && i + 1 < rawLines.length
      && rawLines[i + 1].length > 0
      && !/^(?:! |l\.\d+|LaTeX Warning:|Package |Overfull |Underfull |\()/.test(rawLines[i + 1])
    ) {
      i += 1;
      cur += rawLines[i];
    }
    out.push(cur);
  }
  return out;
}

const FILE_LINE_ERR_RE = /^((?:\.[\\/]|[A-Za-z0-9_.-]+[\\/])?[^\s:]+\.(?:tex|ltx|sty|cls|bib|bbl)):(\d+):\s*(.+)$/i;
const LINE_MARKER_RE = /^l\.(\d+)\s*(.*)$/;
const WARN_START_RE = /^(?:LaTeX|Package\s+([^\s]+)|Class\s+([^\s]+))\s+Warning:\s*(.+)$/;
const UNDEF_CITE_OR_REF_RE = /^(?:LaTeX Warning:\s*)?(Citation|Reference)\s+[`']([^']+)'\s+on page\s+\S+\s+undefined(?:\s+on input line\s+(\d+))?/i;
const BADBOX_RE = /^(Overfull|Underfull)\s+\\[hv]box\s+\([^)]+\)\s+(?:in paragraph|in alignment|detected)?\s*at lines?\s+(\d+)(?:--(\d+))?/;
const SINGLE_LINE_NUM_RE = /on input line (\d+)/i;

function looksLikeTexFileCandidate(token: string): boolean {
  if (!token || token.length > 260) return false;
  if (/^(?:http|https):/i.test(token)) return false;
  return /\.(?:tex|ltx|sty|cls|bbl|tikz|bbx|cbx)$/i.test(token);
}

/**
 * Update TeX `(./file.tex ... )` open-file stack across a log line.
 */
function advanceFileStack(line: string, stack: string[], rootFile: string): void {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '(') {
      const rest = line.slice(i + 1);
      const match = /^("[^"]+"|[^\s()[\]]+)/.exec(rest);
      const token = match ? match[1].replace(/^"|"$/g, '') : '';
      if (looksLikeTexFileCandidate(token)) {
        // Ignore system TeX Live / MiKTeX absolute installation paths outside workspace relative refs
        const norm = token.replaceAll('\\', '/');
        const isSystemPkg = /^(?:\/usr\/|\/opt\/|[A-Za-z]:\/(?:texlive|Program Files|Users\/[^/]+\/AppData)\/)/i.test(norm);
        stack.push(isSystemPkg ? (stack[stack.length - 1] ?? rootFile) : normalizeRelPath(norm, rootFile));
        i += 1 + (match?.[0].length ?? 0);
        continue;
      }
      stack.push(stack[stack.length - 1] ?? rootFile);
    } else if (ch === ')') {
      if (stack.length > 1) stack.pop();
    }
    i += 1;
  }
}

export function parseLatexLog(
  logContent: string,
  rootFileRel: string,
  opts: { showBadBoxes?: boolean } = {},
): LatexDiagnostic[] {
  if (!logContent) return [];
  const rootNorm = normalizeRelPath(rootFileRel, 'main.tex');
  const lines = unwrapLogLines(logContent);
  const stack: string[] = [rootNorm];
  const diagnostics: LatexDiagnostic[] = [];
  const seen = new Set<string>();

  const pushDiag = (diag: Omit<LatexDiagnostic, 'id'>) => {
    const key = `${diag.severity}|${diag.file}|${diag.line}|${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push({
      ...diag,
      id: `log-${diagnostics.length + 1}`,
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const currentFile = stack[stack.length - 1] ?? rootNorm;

    // 1. -file-line-error format: path/file.tex:42: Error message
    const fleMatch = FILE_LINE_ERR_RE.exec(line);
    if (fleMatch) {
      const file = normalizeRelPath(fleMatch[1], currentFile);
      const lineNum = Math.max(1, Number.parseInt(fleMatch[2], 10) || 1);
      const msg = fleMatch[3].trim();
      const contextLines = lines.slice(i, Math.min(lines.length, i + 6)).join('\n');
      pushDiag({
        source: 'tex-log',
        severity: 'error',
        file,
        line: lineNum,
        message: msg,
        rawContext: contextLines,
      });
      advanceFileStack(line, stack, rootNorm);
      continue;
    }

    // 2. Classic `! LaTeX Error: ...` or `! Undefined control sequence.`
    if (line.startsWith('! ')) {
      const msg = line.slice(2).trim();
      let lineNum = 1;
      const ctxSlice: string[] = [line];
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j += 1) {
        ctxSlice.push(lines[j]);
        const lm = LINE_MARKER_RE.exec(lines[j]);
        if (lm) {
          lineNum = Math.max(1, Number.parseInt(lm[1], 10) || 1);
          if (j + 1 < lines.length) ctxSlice.push(lines[j + 1]);
          break;
        }
      }
      pushDiag({
        source: 'tex-log',
        severity: 'error',
        file: currentFile,
        line: lineNum,
        message: msg,
        rawContext: ctxSlice.join('\n'),
      });
      advanceFileStack(line, stack, rootNorm);
      continue;
    }

    // 3. Undefined citation / reference warning
    const undefMatch = UNDEF_CITE_OR_REF_RE.exec(line);
    if (undefMatch) {
      const kind = undefMatch[1];
      const key = undefMatch[2];
      const lineNum = undefMatch[3] ? Number.parseInt(undefMatch[3], 10) : 1;
      pushDiag({
        source: 'tex-log',
        severity: 'warning',
        file: currentFile,
        line: Math.max(1, lineNum),
        code: kind.toLowerCase() === 'citation' ? 'undefined-citation' : 'undefined-reference',
        message: `${kind} '${key}' undefined`,
        rawContext: line,
      });
      advanceFileStack(line, stack, rootNorm);
      continue;
    }

    // 4. General LaTeX / Package / Class Warning (may span continuation lines)
    const warnMatch = WARN_START_RE.exec(line);
    if (warnMatch) {
      const pkg = warnMatch[1] || warnMatch[2];
      let fullMsg = warnMatch[3].trim();
      let j = i + 1;
      while (j < Math.min(lines.length, i + 6) && /^\([A-Za-z0-9_.-]+\)\s+/.test(lines[j])) {
        fullMsg += ' ' + lines[j].replace(/^\([A-Za-z0-9_.-]+\)\s+/, '').trim();
        j += 1;
      }
      const lineHit = SINGLE_LINE_NUM_RE.exec(fullMsg);
      const lineNum = lineHit ? Math.max(1, Number.parseInt(lineHit[1], 10)) : 1;
      pushDiag({
        source: 'tex-log',
        severity: 'warning',
        file: currentFile,
        line: lineNum,
        code: pkg ? `pkg:${pkg}` : 'latex-warning',
        message: pkg ? `[${pkg}] ${fullMsg}` : fullMsg,
        rawContext: lines.slice(i, j).join('\n'),
      });
      advanceFileStack(line, stack, rootNorm);
      continue;
    }

    // 5. Overfull / Underfull hbox / vbox
    if (opts.showBadBoxes) {
      const boxMatch = BADBOX_RE.exec(line);
      if (boxMatch) {
        const startLine = Math.max(1, Number.parseInt(boxMatch[2], 10) || 1);
        const endLine = boxMatch[3] ? Math.max(startLine, Number.parseInt(boxMatch[3], 10)) : undefined;
        pushDiag({
          source: 'tex-log',
          severity: 'info',
          file: currentFile,
          line: startLine,
          endLine,
          code: 'badbox',
          message: line.trim(),
          rawContext: line,
        });
      }
    }

    advanceFileStack(line, stack, rootNorm);
  }

  return diagnostics;
}

/**
 * Parse BibTeX / Biber `.blg` warnings and errors.
 */
export function parseBibtexLog(blgContent: string, fallbackBibFile: string): LatexDiagnostic[] {
  if (!blgContent) return [];
  const out: LatexDiagnostic[] = [];
  const lines = blgContent.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const warn = /^Warning--(.+)$/.exec(line);
    if (warn) {
      let lineNum = 1;
      let file = fallbackBibFile;
      const next = lines[i + 1]?.trim() ?? '';
      const loc = /--line (\d+) of file (.+)$/.exec(next);
      if (loc) {
        lineNum = Math.max(1, Number.parseInt(loc[1], 10));
        file = normalizeRelPath(loc[2], fallbackBibFile);
      }
      out.push({
        id: `blg-${out.length + 1}`,
        source: 'bibtex',
        severity: 'warning',
        file,
        line: lineNum,
        message: warn[1].trim(),
        rawContext: loc ? `${line}\n${next}` : line,
      });
      continue;
    }
    const err = /^(?:I found no|Repeated entry|Syntax error)(.+ ---line (\d+) of file (.+))?$/i.exec(line);
    if (err) {
      out.push({
        id: `blg-${out.length + 1}`,
        source: 'bibtex',
        severity: 'error',
        file: err[3] ? normalizeRelPath(err[3], fallbackBibFile) : fallbackBibFile,
        line: err[2] ? Math.max(1, Number.parseInt(err[2], 10)) : 1,
        message: line,
        rawContext: line,
      });
    }
  }
  return out;
}

/**
 * Parse `chktex -q -f "%l:%c:%d:%k:%n:%m\n"` output.
 */
export function parseChktexOutput(output: string, fileRel: string): LatexDiagnostic[] {
  if (!output) return [];
  const out: LatexDiagnostic[] = [];
  for (const rawLine of output.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+):(\d+):(\d+):([^:]+):(\d+):(.+)$/.exec(trimmed);
    if (!match) continue;
    const line = Math.max(1, Number.parseInt(match[1], 10) || 1);
    const col = Math.max(1, Number.parseInt(match[2], 10) || 1);
    const kind = match[4].toLowerCase();
    const codeNum = match[5];
    const msg = match[6].trim();
    out.push({
      id: `chktex-${fileRel}-${line}-${col}-${codeNum}`,
      source: 'chktex',
      severity: kind.includes('error') ? 'error' : kind.includes('message') ? 'info' : 'warning',
      file: fileRel,
      line,
      column: col,
      code: `chktex:${codeNum}`,
      message: `[ChkTeX ${codeNum}] ${msg}`,
    });
  }
  return out;
}
