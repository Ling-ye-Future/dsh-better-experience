import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const jsTokensModule = require('js-tokens');
const jsTokensRegex = jsTokensModule.default;
const matchToToken = jsTokensModule.matchToToken;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_COMPLEXITY_EXCLUSIVE = 15;

const CONTROL_BLOCK_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
const BRANCH_KEYWORDS = new Set(['if', 'for', 'while', 'do', 'case', 'catch']);
const BRANCH_PUNCTUATORS = new Set(['&&', '||', '??', '&&=', '||=', '??=', '?']);
const NAMED_DECL_PREFIXES = new Set(['const', 'let', 'var', ',', '.']);

function mergeModernPunctuators(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const cur = raw[i];
    const next = raw[i + 1];
    if (cur.value === '?' && next && cur.end === next.start) {
      if (next.value === '?') {
        const third = raw[i + 2];
        if (third && next.end === third.start && third.value === '=') {
          out.push({ type: 'punctuator', value: '??=', start: cur.start, end: third.end });
          i += 2;
          continue;
        }
        out.push({ type: 'punctuator', value: '??', start: cur.start, end: next.end });
        i += 1;
        continue;
      }
      if (next.value === '.') {
        out.push({ type: 'punctuator', value: '?.', start: cur.start, end: next.end });
        i += 1;
        continue;
      }
    }
    out.push(cur);
  }
  return out;
}

function tokenizeSource(source, isJsx) {
  const { code } = transformSync(source, {
    loader: isJsx ? 'jsx' : 'js',
    format: 'esm',
    target: 'es2022',
    supported: { 'template-literal': false },
  });
  const raw = [];
  jsTokensRegex.lastIndex = 0;
  for (const match of code.matchAll(jsTokensRegex)) {
    const tok = matchToToken(match);
    if (tok.type === 'whitespace' || tok.type === 'comment') continue;
    raw.push({ type: tok.type, value: tok.value, start: match.index, end: match.index + tok.value.length });
  }
  return mergeModernPunctuators(raw);
}

function findMatchingForward(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].value === openVal) depth += 1;
    else if (tokens[i].value === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function findMatchingBackward(tokens, closeIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i -= 1) {
    if (tokens[i].value === closeVal) depth += 1;
    else if (tokens[i].value === openVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return 0;
}

function isClosingDelimiter(val) {
  return val === ')' || val === ']' || val === '}';
}

function isOpeningDelimiter(val) {
  return val === '(' || val === '[' || val === '{';
}

function findConciseArrowEnd(tokens, startIdx) {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    if (isOpeningDelimiter(val)) depth += 1;
    else if (isClosingDelimiter(val)) {
      if (depth === 0) return i - 1;
      depth -= 1;
    } else if (depth === 0 && (val === ',' || val === ';')) {
      return i - 1;
    }
  }
  return tokens.length - 1;
}

function inferAssignedName(tokens, exprStartIdx) {
  const leadIdx = tokens[exprStartIdx - 1]?.value === 'async' ? exprStartIdx - 2 : exprStartIdx - 1;
  const op = tokens[leadIdx]?.value;
  const ident = tokens[leadIdx - 1];
  if (ident?.type !== 'name') return null;
  if (op === '=' && NAMED_DECL_PREFIXES.has(tokens[leadIdx - 2]?.value)) return ident.value;
  if (op === ':' && (tokens[leadIdx - 2]?.value === '{' || tokens[leadIdx - 2]?.value === ',')) return ident.value;
  return null;
}

function tryReadFunctionKeyword(tokens, i) {
  let cursor = tokens[i + 1]?.value === '*' ? i + 2 : i + 1;
  let name = null;
  if (tokens[cursor]?.type === 'name') {
    name = tokens[cursor].value;
    cursor += 1;
  } else {
    name = inferAssignedName(tokens, i);
  }
  if (tokens[cursor]?.value !== '(') return null;
  const closeParen = findMatchingForward(tokens, cursor, '(', ')');
  if (tokens[closeParen + 1]?.value !== '{') return null;
  const bodyClose = findMatchingForward(tokens, closeParen + 1, '{', '}');
  return { name: name ?? '<anonymous>', anonymous: !name, start: cursor, end: bodyClose };
}

function tryReadArrowFunction(tokens, i) {
  const paramStart = tokens[i - 1]?.value === ')'
    ? findMatchingBackward(tokens, i - 1, '(', ')')
    : i - 1;
  const name = inferAssignedName(tokens, paramStart);
  const bodyEnd = tokens[i + 1]?.value === '{'
    ? findMatchingForward(tokens, i + 1, '{', '}')
    : findConciseArrowEnd(tokens, i + 1);
  return { name: name ?? '<anonymous>', anonymous: !name, start: paramStart, end: bodyEnd };
}

function isMethodCandidate(tokens, i) {
  const tok = tokens[i];
  if (tok.type !== 'name' || CONTROL_BLOCK_KEYWORDS.has(tok.value) || tok.value === 'function') return false;
  if (tokens[i + 1]?.value !== '(') return false;
  const prev = tokens[i - 1]?.value;
  return prev !== 'function' && prev !== '*' && prev !== '.' && prev !== '?.';
}

function tryReadMethodShorthand(tokens, i) {
  if (!isMethodCandidate(tokens, i)) return null;
  const closeParen = findMatchingForward(tokens, i + 1, '(', ')');
  if (tokens[closeParen + 1]?.value !== '{') return null;
  const bodyClose = findMatchingForward(tokens, closeParen + 1, '{', '}');
  return { name: tokens[i].value, anonymous: false, start: i + 1, end: bodyClose };
}

function collectFunctionScopes(tokens) {
  const scopes = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    const fn = val === 'function'
      ? tryReadFunctionKeyword(tokens, i)
      : val === '=>'
        ? tryReadArrowFunction(tokens, i)
        : tryReadMethodShorthand(tokens, i);
    if (fn) scopes.push({ ...fn, ownBranches: 0, rolledBranches: 0 });
  }
  scopes.sort((a, b) => (a.start - b.start) || ((b.end - b.start) - (a.end - a.start)));
  return scopes;
}

function isBranchDecisionToken(tok, prevTok) {
  if (tok.type === 'punctuator') return BRANCH_PUNCTUATORS.has(tok.value);
  if (tok.type === 'name' && BRANCH_KEYWORDS.has(tok.value)) {
    return prevTok?.value !== '.' && prevTok?.value !== '?.';
  }
  return false;
}

function attributeTokenBranch(scopes, tokenIndex) {
  const containing = scopes.filter(s => tokenIndex >= s.start && tokenIndex <= s.end);
  if (containing.length === 0) return;
  const innermost = containing[containing.length - 1];
  innermost.ownBranches += 1;
  for (let i = containing.length - 1; i >= 0; i -= 1) {
    if (!containing[i].anonymous) {
      containing[i].rolledBranches += 1;
      return;
    }
  }
}

function analyzeSourceComplexity(source, isJsx) {
  const tokens = tokenizeSource(source, isJsx);
  const scopes = collectFunctionScopes(tokens);
  for (let i = 0; i < tokens.length; i += 1) {
    if (isBranchDecisionToken(tokens[i], tokens[i - 1])) {
      attributeTokenBranch(scopes, i);
    }
  }
  return scopes.map(s => ({
    name: s.name,
    anonymous: s.anonymous,
    ownComplexity: 1 + s.ownBranches,
    rolledComplexity: 1 + (s.anonymous ? s.ownBranches : s.rolledBranches),
  }));
}

function extractExportedNames(source, isJsx) {
  const { code } = transformSync(source, { loader: isJsx ? 'jsx' : 'js', format: 'esm', target: 'es2022' });
  const names = new Set();
  for (const m of code.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of code.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z0-9_$]+)$/.exec(cleaned);
      names.add(asMatch ? asMatch[1] : cleaned);
    }
  }
  return [...names].sort();
}

test('all functions across src/* stay strictly below Archify cyclomatic complexity threshold (< 15)', async () => {
  const srcDir = path.join(repoRoot, 'src');
  const entries = (await readdir(srcDir)).filter(name => /\.(?:js|jsx)$/.test(name)).sort();
  assert.ok(entries.length >= 13, 'Expected all source modules including client-annotations.jsx');

  const violations = [];
  for (const file of entries) {
    const content = await readFile(path.join(srcDir, file), 'utf8');
    const results = analyzeSourceComplexity(content, file.endsWith('.jsx'));
    for (const fn of results) {
      if (fn.rolledComplexity >= MAX_COMPLEXITY_EXCLUSIVE || fn.ownComplexity >= MAX_COMPLEXITY_EXCLUSIVE) {
        violations.push(`src/${file} -> ${fn.name}: rolled=${fn.rolledComplexity}, own=${fn.ownComplexity}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Functions exceeding complexity < ${MAX_COMPLEXITY_EXCLUSIVE}:\n${violations.join('\n')}`);
});

test('generated bundles carry @generated headers, linguist-generated attributes, and jsconfig exclusion', async () => {
  for (const bundle of ['lib/index.js', 'lib/client.js', 'lib/client.math.js', 'lib/client.mermaid.js']) {
    const content = await readFile(path.join(repoRoot, bundle), 'utf8');
    const firstLine = content.split('\n', 1)[0];
    assert.match(firstLine, /^\/\/ @generated\b/, `${bundle} must start with // @generated`);
  }

  const gitattributes = await readFile(path.join(repoRoot, '.gitattributes'), 'utf8');
  assert.match(gitattributes, /^lib\/\*\*\s+-text\s+linguist-generated=true$/m);

  const jsconfig = JSON.parse(await readFile(path.join(repoRoot, 'jsconfig.json'), 'utf8'));
  assert.ok(Array.isArray(jsconfig.exclude) && jsconfig.exclude.includes('lib'), 'jsconfig.json must exclude lib');
});

test('refactored source modules preserve their exact public export surface without internal leaks', async () => {
  const expectedExports = {
    'src/plan-data.js': ['fileSession', 'parsePlanAddress', 'planLink', 'selectPlan'],
    'src/plan-annotations.js': [
      'annotationBlockProps',
      'annotationButtonPosition',
      'annotationCodeRange',
      'annotationLimits',
      'annotationTargetSelector',
      'canAnswerPlanReview',
      'createAnnotationDrafts',
      'findAnnotationBlock',
      'matchPlanReview',
      'normalizePlanRange',
      'readPlanSelection',
      'selectionPopupPosition',
      'wholeAnnotationAnchor',
    ],
    'src/mermaid-sanitize.js': ['sanitizeSvg'],
    'src/mermaid-frame.js': [
      'MermaidDiagramError',
      'MermaidFrameError',
      'acceptFrameMessage',
      'disposeMermaidFrame',
      'renderMermaidDiagram',
      'resetMermaidFrameForTests',
      'setMermaidFrameRendererForTests',
    ],
    'src/client.jsx': ['apply', 'inject'],
    'src/client-annotations.jsx': ['PlanAnnotationBinding'],
    'src/client.mermaid.jsx': ['MermaidBlock', 'disposeMermaidFrame', 'mermaidCss'],
  };

  for (const [relPath, expected] of Object.entries(expectedExports)) {
    const source = await readFile(path.join(repoRoot, relPath), 'utf8');
    const actual = extractExportedNames(source, relPath.endsWith('.jsx'));
    assert.deepEqual(actual, expected, `Export surface mismatch in ${relPath}`);
  }
});
