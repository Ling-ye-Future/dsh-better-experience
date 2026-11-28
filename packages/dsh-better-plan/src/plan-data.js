const modeNames = new Set(['one-shot', 'continuable', 'unknown']);

// Match only the two resource shapes already supplied by the native plan plugin.
export function parsePlanAddress(address) {
  if (typeof address !== 'string') return;
  const match = /^dsh-resource:\/\/(plan|plan-review)\/([^?#]+)$/.exec(address);
  if (!match) return;
  let parts;
  try { parts = match[2].split('/').map(decodeURIComponent); }
  catch { return; }
  if (parts.some(part => !part)) return;
  const [first, second, third, fourth, fifth] = parts;
  if (match[1] === 'plan-review') {
    return parts.length === 2 ? { kind: 'review', sessionId: first, requestKey: second } : undefined;
  }
  if (parts.length === 2) return { kind: 'plan', sessionId: first, callId: second };
  if (parts.length === 5 && first === 'subagent' && modeNames.has(fourth)) {
    return { kind: 'plan', parentSessionId: second, childSessionId: third, mode: fourth, callId: fifth };
  }
}

function documentValue(value) {
  if (typeof value?.markdown !== 'string' || !value.markdown.trim()) return;
  return { markdown: value.markdown, title: typeof value.title === 'string' ? value.title.trim() : '' };
}

export function selectPlan(target, resource, params) {
  if (!target) return { state: 'unavailable' };
  if (target.kind === 'review') {
    const document = documentValue(params?.planReview);
    return document ? { state: 'ready', document } : { state: 'expired' };
  }
  if (resource?.status === 'loading') return { state: 'loading' };
  if (resource?.status === 'failed') return { state: 'failed' };
  const document = resource?.status === 'live' ? documentValue(resource.value) : undefined;
  return document ? { state: 'ready', document } : { state: 'unavailable' };
}

export function fileSession(target, seatSessionId) {
  // A child/temporary preview can live in a parent's sidebar. Never guess its cwd.
  return target?.kind === 'plan' && typeof seatSessionId === 'string' && seatSessionId === target.sessionId
    ? seatSessionId : undefined;
}

// No URL scheme, encoded separator, Windows device/stream, or directory traversal.
const windowsDevices = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const forbiddenSegmentChars = /[\x00-\x1f\x7f\\:<>"|*?#%]/;
const rootExtensionlessFiles = new Set([
  'license', 'licence', 'copying', 'notice', 'authors', 'contributors', 'patents',
  'makefile', 'gnumakefile', 'bsdmakefile', 'dockerfile', 'containerfile',
  'justfile', 'rakefile', 'gemfile', 'procfile', 'brewfile', 'vagrantfile',
  'podfile', 'fastfile', 'appfile', 'berksfile', 'cheffile', 'guardfile',
  'thorfile', 'capfile', 'snakefile', 'earthfile', 'tiltfile', 'taskfile',
  'caddyfile', 'jenkinsfile', 'build', 'workspace', 'owners', 'codeowners',
  'readme', 'changelog', 'changes', 'history', 'news', 'todo', 'roadmap',
  'security', 'version',
]);

function parseLineHash(hash) {
  if (!hash) return { line: undefined, lineEnd: undefined };
  const match = /^#L([1-9][0-9]*)(?:-L([1-9][0-9]*))?$/.exec(hash);
  if (!match) return null;
  const line = Number(match[1]);
  const lineEnd = match[2] === undefined ? undefined : Number(match[2]);
  if (!Number.isSafeInteger(line)) return null;
  if (lineEnd !== undefined && (!Number.isSafeInteger(lineEnd) || lineEnd < line)) return null;
  return { line, lineEnd };
}

function isInvalidPathSegment(part) {
  return !part || part === '.' || part === '..' || /[ .]$/.test(part)
    || forbiddenSegmentChars.test(part) || windowsDevices.test(part);
}

function validSegments(parts) {
  return !parts.some(isInvalidPathSegment);
}

function stripExtendedPrefix(slashed) {
  const extDrive = /^\/\/\?\/([a-zA-Z]:(?:\/.*|$))/.exec(slashed);
  if (extDrive) return extDrive[1];
  const extUnc = /^\/\/\?\/UNC\/([^/?#]+)\/([^/?#]+)(\/.*|$)/i.exec(slashed);
  return extUnc ? `//${extUnc[1]}/${extUnc[2]}${extUnc[3]}` : slashed;
}

function isInvalidUncTarget(host, share) {
  return host === '.' || host === '?' || /[:@]/.test(host) || !share || share === '.' || share === '..';
}

function parseUncAuthority(slashed) {
  const unc = /^\/\/([^/?#]+)\/([^/?#]+)(\/.*|$)/.exec(slashed);
  if (!unc) return null;
  const host = unc[1].toLowerCase();
  const share = unc[2];
  if (isInvalidUncTarget(host, share)) return null;
  return {
    authority: `//${host}/${share.toLowerCase()}`,
    caseInsensitive: host !== 'wsl.localhost' && host !== 'wsl$',
    rest: unc[3] || '',
  };
}

function parsePathAuthority(slashed) {
  if (/^[a-zA-Z]:(?:\/|$)/.test(slashed)) {
    return { authority: slashed.slice(0, 2).toLowerCase(), caseInsensitive: true, rest: slashed.slice(2) };
  }
  const unc = parseUncAuthority(slashed);
  if (unc) return unc;
  if (/^\/(?!\/)/.test(slashed)) {
    return { authority: '/', caseInsensitive: false, rest: slashed };
  }
  return null;
}

function normalizeAbsSegments(rest) {
  const segments = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments;
}

function parseAbsPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) return null;
  const slashed = stripExtendedPrefix(rawPath.replaceAll('\\', '/'));
  const parsed = parsePathAuthority(slashed);
  if (!parsed) return null;
  const segments = normalizeAbsSegments(parsed.rest);
  return segments ? { authority: parsed.authority, caseInsensitive: parsed.caseInsensitive, segments } : null;
}

function segmentsMatchPrefix(cwdNorm, targetSegments) {
  for (let index = 0; index < cwdNorm.segments.length; index += 1) {
    const a = cwdNorm.segments[index];
    const b = targetSegments[index];
    const equal = cwdNorm.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!equal) return false;
  }
  return true;
}

function resolveInsideCwd(rawTarget, cwd) {
  const cwdNorm = parseAbsPath(cwd);
  const targetNorm = parseAbsPath(rawTarget);
  if (!cwdNorm || !targetNorm || cwdNorm.authority !== targetNorm.authority) return;
  if (targetNorm.segments.length <= cwdNorm.segments.length) return;
  if (!segmentsMatchPrefix(cwdNorm, targetNorm.segments)) return;
  const relSegments = targetNorm.segments.slice(cwdNorm.segments.length);
  return validSegments(relSegments) ? relSegments.join('/') : undefined;
}

function fileResult(path, lines) {
  return lines.lineEnd === undefined
    ? { kind: 'file', path, line: lines.line }
    : { kind: 'file', path, line: lines.line, lineEnd: lines.lineEnd };
}

function readTrimmedCwd(options) {
  const cwd = options?.cwd;
  return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
}

function parseExternalHttpLink(href) {
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return { kind: 'external', href: url.href };
  } catch { /* Not a web URL. */ }
}

function decodeFileUrlPath(url) {
  if (url.username || url.password || url.search || /%2f|%5c/i.test(url.pathname)) return;
  const decoded = decodeURIComponent(url.pathname);
  if (/[\x00-\x1f\x7f\\]/.test(decoded)) return;
  const host = url.hostname.toLowerCase();
  if (host && host !== 'localhost') return `//${url.hostname}${decoded}`;
  return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded;
}

function parseFileUrlLink(href, cwd) {
  if (!cwd) return;
  try {
    const url = new URL(href);
    const lines = parseLineHash(url.hash);
    const decoded = lines ? decodeFileUrlPath(url) : undefined;
    const rel = decoded ? resolveInsideCwd(decoded, cwd) : undefined;
    return rel ? fileResult(rel, lines) : undefined;
  } catch {
    return;
  }
}

function splitRawHrefAndLines(href) {
  const hashAt = href.indexOf('#');
  const raw = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : href.slice(hashAt);
  if (!raw || raw.includes('?') || /%2f|%5c|%25/i.test(raw)) return;
  const lines = parseLineHash(hash);
  return lines ? { raw, lines } : undefined;
}

function decodeUriPath(raw) {
  try { return decodeURIComponent(raw); }
  catch { return; }
}

function parseAbsoluteRawLink(raw, lines, cwd) {
  if (!cwd) return;
  const decoded = decodeUriPath(raw);
  if (!decoded || /[\x00-\x1f\x7f\\]/.test(decoded)) return;
  const rel = resolveInsideCwd(decoded, cwd);
  return rel ? fileResult(rel, lines) : undefined;
}

function isDisallowedBareToken(explicit, parts, normalized, lines) {
  return !explicit && parts.length === 1 && !normalized.includes('.')
    && lines.line === undefined && !rootExtensionlessFiles.has(normalized.toLowerCase());
}

function normalizeRelativeParts(path) {
  if (forbiddenSegmentChars.test(path)) return;
  const rawParts = path.split('/');
  if (rawParts.some(part => !part)) return;
  const parts = rawParts.filter(part => part !== '.');
  return parts.length > 0 && validSegments(parts) ? parts : undefined;
}

function parseRelativeFileLink(raw, lines) {
  if (/^\/\/|^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(raw)) return;
  const explicit = raw.startsWith('./');
  const path = decodeUriPath(explicit ? raw.slice(2) : raw);
  const parts = path !== undefined ? normalizeRelativeParts(path) : undefined;
  if (!parts) return;
  const normalized = parts.join('/');
  if (isDisallowedBareToken(explicit, parts, normalized, lines)) return;
  return fileResult(normalized, lines);
}

export function planLink(href, options) {
  if (typeof href !== 'string' || !href || /[\x00-\x20\x7f\\]/.test(href)) return;
  if (href.startsWith('#')) return { kind: 'fragment', href };
  if (/^https?:\/\//i.test(href)) return parseExternalHttpLink(href);

  const cwd = readTrimmedCwd(options);
  if (/^file:\/\//i.test(href)) return parseFileUrlLink(href, cwd);

  const split = splitRawHrefAndLines(href);
  if (!split) return;
  if (/^(?:\/(?!\/)|[a-zA-Z]:\/)/.test(split.raw)) {
    return parseAbsoluteRawLink(split.raw, split.lines, cwd);
  }
  return parseRelativeFileLink(split.raw, split.lines);
}
