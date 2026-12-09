const UNSUPPORTED_MESSAGE = 'Diagram type is not included in the compact Mermaid core bundle (supported: flowchart, sequence, class, state, er, gantt, gitGraph). Switch to Source tab to inspect raw code.';

const COMMIT_TYPES = new Set(['NORMAL', 'REVERSE', 'HIGHLIGHT']);

function stripCommentOutsideQuotes(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '%' && line[i + 1] === '%') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(raw) {
  if (raw.length >= 2 && ((raw[0] === '"' && raw.at(-1) === '"') || (raw[0] === "'" && raw.at(-1) === "'"))) {
    return raw.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return raw;
}

function tokenizeArgs(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /[\s;]/.test(input[i])) i += 1;
    if (i >= input.length) break;
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < input.length) {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(unquote(input.slice(start, i)));
      continue;
    }
    const start = i;
    while (i < input.length && !/[\s;:]/.test(input[i])) i += 1;
    if (input[i] === ':') {
      i += 1;
      tokens.push(input.slice(start, i));
    } else {
      tokens.push(input.slice(start, i));
    }
  }
  return tokens;
}

function parseAttributes(tokens, startIdx, allowed) {
  const attrs = { tags: [] };
  for (let i = startIdx; i < tokens.length; i += 1) {
    const rawKey = tokens[i];
    if (!rawKey.endsWith(':')) {
      throw new Error(`Unexpected gitGraph token "${rawKey}"`);
    }
    const key = rawKey.slice(0, -1).toLowerCase();
    if (!allowed.has(key)) {
      throw new Error(`Unsupported gitGraph attribute "${rawKey}"`);
    }
    const val = tokens[i + 1];
    if (val === undefined) {
      throw new Error(`Missing value for gitGraph attribute "${rawKey}"`);
    }
    i += 1;
    if (key === 'tag') {
      attrs.tags.push(val);
    } else if (key === 'type') {
      const upper = val.toUpperCase();
      if (!COMMIT_TYPES.has(upper)) {
        throw new Error(`Invalid gitGraph commit type "${val}"`);
      }
      attrs.type = upper;
    } else if (key === 'order') {
      const parsed = Number.parseInt(val, 10);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid gitGraph branch order "${val}"`);
      }
      attrs.order = parsed;
    } else if (key === 'msg') {
      attrs.message = val;
    } else {
      attrs[key] = val;
    }
  }
  return attrs;
}

function parseStatementLine(line) {
  const tokens = tokenizeArgs(line);
  if (!tokens.length) return null;
  const cmd = tokens[0].toLowerCase();

  if (cmd === 'commit') {
    const attrs = parseAttributes(tokens, 1, new Set(['id', 'msg', 'tag', 'type']));
    return {
      $type: 'Commit',
      ...(attrs.id !== undefined ? { id: attrs.id } : {}),
      ...(attrs.message !== undefined ? { message: attrs.message } : {}),
      ...(attrs.type !== undefined ? { type: attrs.type } : {}),
      ...(attrs.tags.length ? { tags: attrs.tags } : {}),
    };
  }

  if (cmd === 'branch') {
    if (!tokens[1]) throw new Error('Missing branch name in gitGraph');
    const attrs = parseAttributes(tokens, 2, new Set(['order']));
    return {
      $type: 'Branch',
      name: tokens[1],
      ...(attrs.order !== undefined ? { order: attrs.order } : {}),
    };
  }

  if (cmd === 'checkout' || cmd === 'switch') {
    if (!tokens[1]) throw new Error(`Missing branch name for ${cmd} in gitGraph`);
    return { $type: 'Checkout', branch: tokens[1] };
  }

  if (cmd === 'merge') {
    if (!tokens[1]) throw new Error('Missing branch name for merge in gitGraph');
    const attrs = parseAttributes(tokens, 2, new Set(['id', 'tag', 'type']));
    return {
      $type: 'Merge',
      branch: tokens[1],
      ...(attrs.id !== undefined ? { id: attrs.id } : {}),
      ...(attrs.type !== undefined ? { type: attrs.type } : {}),
      ...(attrs.tags.length ? { tags: attrs.tags } : {}),
    };
  }

  if (cmd === 'cherry-pick') {
    const attrs = parseAttributes(tokens, 1, new Set(['id', 'parent', 'tag']));
    return {
      $type: 'CherryPicking',
      ...(attrs.id !== undefined ? { id: attrs.id } : {}),
      ...(attrs.parent !== undefined ? { parent: attrs.parent } : {}),
      tags: attrs.tags,
    };
  }

  throw new Error(`Unsupported gitGraph statement: ${line}`);
}

export function parseGitGraph(text) {
  let source = String(text ?? '');
  source = source.replace(/^\s*---[\t ]*\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, '');
  source = source.replace(/%%\{[\s\S]*?\}%%/g, '');

  const ast = { $type: 'GitGraph', statements: [] };
  source = source.replace(/^[\t ]*accDescr\s*\{([\s\S]*?)\}/gm, (_, body) => {
    ast.accDescr = body.trim();
    return '';
  });

  let sawHeader = false;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripCommentOutsideQuotes(rawLine).trim().replace(/;+\s*$/, '');
    if (!line) continue;

    if (!sawHeader) {
      const header = /^gitGraph(?:\s+(LR|TB|BT))?\s*:?(.*)$/i.exec(line);
      if (header) {
        sawHeader = true;
        if (header[1]) ast.dir = header[1].toUpperCase();
        const trailing = header[2].trim();
        if (trailing) {
          const stmt = parseStatementLine(trailing);
          if (stmt) ast.statements.push(stmt);
        }
        continue;
      }
    }

    const titleMatch = /^title(?:\s+(.*))?$/i.exec(line);
    if (titleMatch) {
      ast.title = (titleMatch[1] ?? '').trim();
      continue;
    }
    const accTitleMatch = /^accTitle\s*:\s*(.*)$/i.exec(line);
    if (accTitleMatch) {
      ast.accTitle = accTitleMatch[1].trim();
      continue;
    }
    const accDescrMatch = /^accDescr\s*:\s*(.*)$/i.exec(line);
    if (accDescrMatch) {
      ast.accDescr = accDescrMatch[1].trim();
      continue;
    }

    const stmt = parseStatementLine(line);
    if (stmt) ast.statements.push(stmt);
  }

  if (!sawHeader) {
    throw new Error('Missing gitGraph header');
  }
  return ast;
}

export async function parse(diagramType, text) {
  if (diagramType === 'gitGraph') {
    return parseGitGraph(text);
  }
  throw new Error(UNSUPPORTED_MESSAGE);
}
