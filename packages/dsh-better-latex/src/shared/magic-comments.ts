export interface MagicComments {
  root?: string;
  program?: string;
  bibProgram?: string;
  encoding?: string;
  spellcheck?: string;
}

const MAGIC_LINE_RE = /^[ \t]*%[ \t]*!(?:TeX|BIB)[ \t]+([A-Za-z-]+)[ \t]*=[ \t]*(.+?)[ \t]*$/i;

/**
 * Parse `% !TEX root = ...`, `% !TEX program = ...`, `% !BIB program = ...`
 * from the leading 25 lines of a TeX file.
 */
export function parseMagicComments(source: string): MagicComments {
  const result: MagicComments = {};
  if (!source) return result;
  const lines = source.split(/\r?\n/, 25);
  for (const line of lines) {
    const match = MAGIC_LINE_RE.exec(line);
    if (!match) continue;
    const isBibDirective = /^[ \t]*%[ \t]*!BIB/i.test(line);
    const key = match[1].toLowerCase();
    const val = match[2].trim();
    if (!val) continue;
    if (isBibDirective && (key === 'program' || key === 'ts-program')) {
      result.bibProgram = val.toLowerCase();
      continue;
    }
    switch (key) {
      case 'root':
        result.root = val.replaceAll('\\', '/');
        break;
      case 'program':
      case 'ts-program':
        result.program = val.toLowerCase();
        break;
      case 'bib':
      case 'bib-program':
        result.bibProgram = val.toLowerCase();
        break;
      case 'encoding':
        result.encoding = val;
        break;
      case 'spellcheck':
        result.spellcheck = val;
        break;
    }
  }
  return result;
}
