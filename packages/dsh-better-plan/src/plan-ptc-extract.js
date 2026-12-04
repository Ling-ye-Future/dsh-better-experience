const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const CR = String.fromCharCode(13);
const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);
const SQ = String.fromCharCode(39);
const DOLLAR = String.fromCharCode(36);

function isQuote(ch) {
  return ch === DQ || ch === SQ || ch === BT;
}

function isWs(ch) {
  return ch === ' ' || ch === TAB || ch === CR || ch === NL;
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function planCallRe() {
  return new RegExp(BS + 'b' + '(?:tools' + BS + 's*' + BS + '.' + BS + 's*)?exit_plan_mode' + BS + 's*' + BS + '(' + BS + 's*' + BS + '{', 'g');
}

function planKeyRe() {
  return new RegExp(BS + 'b' + 'plan' + BS + 's*:', 'g');
}

function planShorthandRe() {
  return new RegExp(BS + 'b' + 'plan' + BS + 'b');
}

function declRe(name) {
  return new RegExp(BS + 'b' + '(?:const|let|var)' + BS + 's+' + name + BS + 's*=' + BS + 's*');
}

function unescapeString(body) {
  let out = '';
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch !== BS) { out += ch; i += 1; continue; }
    const nx = body[i + 1];
    if (nx === undefined) { out += BS; i += 1; continue; }
    if (nx === 'n') { out += NL; i += 2; }
    else if (nx === 't') { out += TAB; i += 2; }
    else if (nx === 'r') { out += CR; i += 2; }
    else if (nx === 'u') {
      const hex = body.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 6; }
      else { out += 'u'; i += 2; }
    }
    else { out += nx; i += 2; }
  }
  return out;
}

function readLiteral(token) {
  const raw = String(token ?? '').trim();
  const q = raw[0];
  if (!isQuote(q)) return null;
  if (raw.length < 2) return null;
  if (raw[raw.length - 1] !== q) return null;
  const body = raw.slice(1, -1);
  if (q === BT && body.includes(DOLLAR + '{')) return null;
  return unescapeString(body);
}

function skipWsComma(text, i) {
  while (i < text.length && (isWs(text[i]) || text[i] === ',')) i += 1;
  return i;
}

function readArrayItem(text, i) {
  const q = text[i];
  if (!isQuote(q)) return null;
  let j = i + 1;
  let body = '';
  while (j < text.length) {
    const c = text[j];
    if (c === q) break;
    if (c === BS) { body += c + (text[j + 1] ?? ''); j += 2; continue; }
    body += c;
    j += 1;
  }
  if (j >= text.length) return null;
  return { value: unescapeString(body), next: j + 1 };
}

function readArrayLiteral(token) {
  const raw = String(token ?? '').trim();
  if (raw[0] !== '[') return null;
  if (raw[raw.length - 1] !== ']') return null;
  const inner = raw.slice(1, -1);
  const out = [];
  let i = skipWsComma(inner, 0);
  while (i < inner.length) {
    const item = readArrayItem(inner, i);
    if (item === null) return null;
    out.push(item.value);
    i = skipWsComma(inner, item.next);
  }
  return out;
}

function readStringLiteralAt(code, i) {
  const q = code[i];
  if (!isQuote(q)) return null;
  let j = i + 1;
  let body = '';
  while (j < code.length) {
    const c = code[j];
    if (c === BS) { body += c + (code[j + 1] ?? ''); j += 2; continue; }
    if (c === q) break;
    body += c;
    j += 1;
  }
  if (j >= code.length) return null;
  return unescapeString(body);
}

function readArrayAt(code, i) {
  let depth = 0;
  let inStr = '';
  let end = -1;
  for (let k = i; k < code.length; k += 1) {
    const c = code[k];
    if (inStr) {
      if (c === BS) { k += 1; continue; }
      if (c === inStr) inStr = '';
      continue;
    }
    if (isQuote(c)) { inStr = c; continue; }
    if (c === '[') depth += 1;
    else if (c === ']') { depth -= 1; if (depth === 0) { end = k; break; } }
  }
  if (end === -1) return '';
  const arr = readArrayLiteral(code.slice(i, end + 1));
  if (arr === null) return '';
  return arr.join(NL);
}

function resolveIdentifier(code, name) {
  const m = declRe(name).exec(code);
  if (!m) return '';
  const i = m.index + m[0].length;
  const ch = code[i];
  if (isQuote(ch)) {
    const lit = readStringLiteralAt(code, i);
    return lit === null ? '' : lit;
  }
  if (ch === '[') return readArrayAt(code, i);
  return '';
}

function readPlanValue(code, body, start) {
  let i = start;
  while (i < body.length && isWs(body[i])) i += 1;
  const ch = body[i];
  if (isQuote(ch)) {
    const lit = readStringLiteralAt(body, i);
    if (lit === null) return '';
    return lit.trim();
  }
  if (ch === '[') return readArrayAt(body, i);
  let j = i;
  while (j < body.length && isIdentChar(body[j])) j += 1;
  const name = body.slice(i, j);
  if (isIdentifier(name)) return resolveIdentifier(code, name).trim();
  return '';
}

function planFromObjectBody(code, body) {
  const re = planKeyRe();
  let pm = re.exec(body);
  while (pm !== null) {
    const value = readPlanValue(code, body, pm.index + pm[0].length);
    if (value) return value;
    pm = re.exec(body);
  }
  const sm = planShorthandRe().exec(body);
  if (sm !== null) {
    let k = sm.index + sm[0].length;
    while (k < body.length && isWs(body[k])) k += 1;
    if (body[k] !== ':') return resolveIdentifier(code, 'plan').trim();
  }
  return '';
}

function findBalancedObjectEnd(code, openBrace) {
  let depth = 0;
  let inStr = '';
  for (let i = openBrace; i < code.length; i += 1) {
    const ch = code[i];
    if (inStr) {
      if (ch === BS) { i += 1; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (isQuote(ch)) { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function planFromCall(code, idx, len) {
  const openBrace = idx + len - 1;
  const end = findBalancedObjectEnd(code, openBrace);
  if (end === -1) return '';
  return planFromObjectBody(code, code.slice(openBrace + 1, end));
}

function findPlanInCode(code) {
  const re = planCallRe();
  let m = re.exec(code);
  while (m !== null) {
    const found = planFromCall(code, m.index, m[0].length);
    if (found) return found;
    m = re.exec(code);
  }
  return '';
}

export function extractPtcExitPlanMarkdown(code) {
  if (typeof code !== 'string') return '';
  if (!code) return '';
  return findPlanInCode(code);
}

