import type { BibEntry } from './types.js';

function cleanBibValue(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/\\&/g, '&')
    .replace(/\{([^{}]*)\}/g, '$1')
    .replace(/\{([^{}]*)\}/g, '$1')
    .trim();
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function parseBibFields(body: string, stringMacros: Map<string, string>): Record<string, string> {
  const fields: Record<string, string> = {};
  let i = 0;
  const n = body.length;

  const skipWsAndComma = () => {
    while (i < n && (/\s/.test(body[i]) || body[i] === ',')) i += 1;
  };

  while (i < n) {
    skipWsAndComma();
    if (i >= n) break;

    const nameStart = i;
    while (i < n && /[A-Za-z0-9_:-]/.test(body[i])) i += 1;
    const fieldName = body.slice(nameStart, i).toLowerCase();
    while (i < n && /\s/.test(body[i])) i += 1;
    if (!fieldName || body[i] !== '=') {
      while (i < n && body[i] !== ',') i += 1;
      continue;
    }
    i += 1; // skip '='

    const parts: string[] = [];
    while (i < n) {
      while (i < n && /\s/.test(body[i])) i += 1;
      if (i >= n) break;

      if (body[i] === '{') {
        let depth = 0;
        const start = i + 1;
        for (; i < n; i += 1) {
          if (body[i] === '\\') { i += 1; continue; }
          if (body[i] === '{') depth += 1;
          else if (body[i] === '}') {
            depth -= 1;
            if (depth === 0) {
              parts.push(body.slice(start, i));
              i += 1;
              break;
            }
          }
        }
      } else if (body[i] === '"') {
        i += 1;
        const start = i;
        let braceDepth = 0;
        for (; i < n; i += 1) {
          if (body[i] === '\\') { i += 1; continue; }
          if (body[i] === '{') braceDepth += 1;
          else if (body[i] === '}' && braceDepth > 0) braceDepth -= 1;
          else if (body[i] === '"' && braceDepth === 0) {
            parts.push(body.slice(start, i));
            i += 1;
            break;
          }
        }
      } else {
        const tokStart = i;
        while (i < n && !/[\s,#{}]/.test(body[i])) i += 1;
        const tok = body.slice(tokStart, i);
        if (tok) {
          parts.push(stringMacros.get(tok.toLowerCase()) ?? tok);
        }
      }

      while (i < n && /\s/.test(body[i])) i += 1;
      if (body[i] === '#') {
        i += 1;
        continue;
      }
      break;
    }

    fields[fieldName] = cleanBibValue(parts.join(''));
    while (i < n && body[i] !== ',') i += 1;
  }

  return fields;
}

/**
 * Parse a BibTeX / biblatex `.bib` document into structured `BibEntry[]`.
 */
export function parseBibFile(source: string, fileRel: string): BibEntry[] {
  if (!source) return [];
  const entries: BibEntry[] = [];
  const stringMacros = new Map<string, string>([
    ['jan', 'Jan'], ['feb', 'Feb'], ['mar', 'Mar'], ['apr', 'Apr'],
    ['may', 'May'], ['jun', 'Jun'], ['jul', 'Jul'], ['aug', 'Aug'],
    ['sep', 'Sep'], ['oct', 'Oct'], ['nov', 'Nov'], ['dec', 'Dec'],
  ]);
  const lineStarts = buildLineStarts(source);
  const n = source.length;
  let i = 0;

  while (i < n) {
    if (source[i] === '%') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (source[i] !== '@') {
      i += 1;
      continue;
    }

    const entryStart = i;
    i += 1;
    while (i < n && /\s/.test(source[i])) i += 1;
    const typeStart = i;
    while (i < n && /[A-Za-z0-9_-]/.test(source[i])) i += 1;
    const entryType = source.slice(typeStart, i).toLowerCase();
    while (i < n && /\s/.test(source[i])) i += 1;

    const openCh = source[i];
    if (!entryType || (openCh !== '{' && openCh !== '(')) continue;
    const closeCh = openCh === '{' ? '}' : ')';
    const bodyStart = i + 1;
    let depth = 0;
    let bodyEnd = -1;

    for (; i < n; i += 1) {
      if (source[i] === '\\') { i += 1; continue; }
      if (source[i] === openCh || source[i] === '{') depth += 1;
      else if (source[i] === closeCh || source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          bodyEnd = i;
          i += 1;
          break;
        }
      }
    }
    if (bodyEnd === -1) break;

    if (entryType === 'comment' || entryType === 'preamble') continue;
    const inner = source.slice(bodyStart, bodyEnd);

    if (entryType === 'string') {
      const macroFields = parseBibFields(inner, stringMacros);
      for (const [k, v] of Object.entries(macroFields)) stringMacros.set(k, v);
      continue;
    }

    const commaIdx = inner.indexOf(',');
    if (commaIdx === -1) continue;
    const key = inner.slice(0, commaIdx).trim();
    if (!key) continue;

    const fields = parseBibFields(inner.slice(commaIdx + 1), stringMacros);
    const yearMatch = /\b(19|20)\d{2}\b/.exec(fields.year || fields.date || '');

    entries.push({
      key,
      entryType,
      title: fields.title || '(Untitled)',
      author: fields.author || fields.editor || '',
      year: yearMatch ? yearMatch[0] : (fields.year || fields.date || ''),
      venue: fields.journal || fields.journaltitle || fields.booktitle || fields.publisher,
      doi: fields.doi,
      file: fileRel,
      line: lineAtOffset(lineStarts, entryStart),
      raw: source.slice(entryStart, bodyEnd + 1).trim(),
    });
  }

  return entries;
}
