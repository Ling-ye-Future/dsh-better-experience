const WINDOWS_DEVICES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const FORBIDDEN_SEGMENT_CHARS = /[\x00-\x1f\x7f\\:<>"|*?#%]/;
const ROOT_EXTENSIONLESS_FILES = new Set([
  'license', 'licence', 'copying', 'notice', 'authors', 'contributors', 'patents',
  'makefile', 'gnumakefile', 'bsdmakefile', 'dockerfile', 'containerfile',
  'justfile', 'rakefile', 'gemfile', 'procfile', 'brewfile', 'vagrantfile',
  'podfile', 'fastfile', 'appfile', 'berksfile', 'cheffile', 'guardfile',
  'thorfile', 'capfile', 'snakefile', 'earthfile', 'tiltfile', 'taskfile',
  'caddyfile', 'jenkinsfile', 'build', 'workspace', 'owners', 'codeowners',
  'readme', 'changelog', 'changes', 'history', 'news', 'todo', 'roadmap',
  'security', 'version',
]);

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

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
    || FORBIDDEN_SEGMENT_CHARS.test(part) || WINDOWS_DEVICES.test(part);
}

function validSegments(parts) {
  return parts.length > 0 && !parts.some(isInvalidPathSegment);
}

export function stripExtendedPrefix(slashed) {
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

export function parseAbsPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) return null;
  const slashed = stripExtendedPrefix(rawPath.replaceAll('\\', '/'));
  const parsed = parsePathAuthority(slashed);
  if (!parsed) return null;
  const segments = normalizeAbsSegments(parsed.rest);
  return segments ? { authority: parsed.authority, caseInsensitive: parsed.caseInsensitive, segments } : null;
}

function segmentsMatchPrefix(cwdNorm, targetSegments) {
  for (let i = 0; i < cwdNorm.segments.length; i += 1) {
    const a = cwdNorm.segments[i];
    const b = targetSegments[i];
    const equal = cwdNorm.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!equal) return false;
  }
  return true;
}

export function resolveInsideCwd(rawTarget, cwd) {
  const cwdNorm = parseAbsPath(cwd);
  const targetNorm = parseAbsPath(rawTarget);
  if (!cwdNorm || !targetNorm || cwdNorm.authority !== targetNorm.authority) return undefined;
  if (targetNorm.segments.length <= cwdNorm.segments.length) return undefined;
  if (!segmentsMatchPrefix(cwdNorm, targetNorm.segments)) return undefined;
  const relSegments = targetNorm.segments.slice(cwdNorm.segments.length);
  return validSegments(relSegments) ? relSegments.join('/') : undefined;
}

function formatFileResult(path, lines) {
  return lines.lineEnd === undefined
    ? { kind: 'file', path, line: lines.line }
    : { kind: 'file', path, line: lines.line, lineEnd: lines.lineEnd };
}

function decodeFileUrl(url) {
  if (url.username || url.password || url.search || /%2f|%5c/i.test(url.pathname)) return undefined;
  const decoded = decodeURIComponent(url.pathname);
  if (/[\x00-\x1f\x7f\\]/.test(decoded)) return undefined;
  const host = url.hostname.toLowerCase();
  if (host && host !== 'localhost') {
    if (/^[a-z]:$/i.test(host)) return `${host}${decoded}`;
    return `//${url.hostname}${decoded}`;
  }
  return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded;
}

function decodeUriPart(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function combineDocDirSegments(parentParts, decoded) {
  const combined = [...parentParts];
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (combined.length === 0) return undefined;
      combined.pop();
      continue;
    }
    combined.push(seg);
  }
  return validSegments(combined) ? combined.join('/') : undefined;
}

function resolveAgainstDocParent(decoded, filePath, cwd) {
  if (!cwd || !filePath) return undefined;
  const absCandidate = parseAbsPath(filePath)
    ? filePath
    : `${cwd.replace(/[\\/]+$/, '')}/${filePath.replace(/^[\\/]+/, '')}`;
  const docRel = resolveInsideCwd(absCandidate, cwd);
  if (docRel === undefined) return undefined;
  return combineDocDirSegments(docRel.split('/').slice(0, -1), decoded);
}

function resolveRootRelative(decoded) {
  const explicit = decoded.startsWith('./');
  const clean = explicit ? decoded.slice(2) : decoded;
  const rawParts = clean.split('/');
  if (rawParts.some(p => !p || p === '..')) return undefined;
  const parts = rawParts.filter(p => p !== '.');
  return validSegments(parts) ? parts.join('/') : undefined;
}

function isDisallowedBareToken(explicit, rel, lines) {
  return !explicit
    && !rel.includes('/')
    && !rel.includes('.')
    && lines.line === undefined
    && !ROOT_EXTENSIONLESS_FILES.has(rel.toLowerCase());
}

function parseExternalHttpUrl(href) {
  try {
    const url = new URL(href);
    return url.hostname && !url.username && !url.password ? { kind: 'external', href: url.href } : undefined;
  } catch {
    return undefined;
  }
}

function parseFileSchemeUrl(href, cwd) {
  if (!cwd) return undefined;
  try {
    const url = new URL(href);
    const lines = parseLineHash(url.hash);
    const decoded = lines ? decodeFileUrl(url) : undefined;
    const rel = decoded ? resolveInsideCwd(decoded, cwd) : undefined;
    return rel ? formatFileResult(rel, lines) : undefined;
  } catch {
    return undefined;
  }
}

function resolveRelativeLinkTarget(raw, lines, { cwd, filePath }) {
  if (/^\/\/|^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(raw)) return undefined;
  const decoded = decodeUriPart(raw);
  if (!decoded || FORBIDDEN_SEGMENT_CHARS.test(decoded)) return undefined;
  const explicit = raw.startsWith('./') || raw.startsWith('../');
  const rel = (filePath ? resolveAgainstDocParent(decoded, filePath, cwd) : undefined)
    ?? resolveRootRelative(decoded);
  if (!rel || isDisallowedBareToken(explicit, rel, lines)) return undefined;
  return formatFileResult(rel, lines);
}

export function resolveWorkspaceLink(href, options = {}) {
  if (typeof href !== 'string' || !href || /[\x00-\x20\x7f\\]/.test(href)) return undefined;
  if (href.startsWith('#')) return { kind: 'fragment', href };
  if (/^https?:\/\//i.test(href)) return parseExternalHttpUrl(href);

  const cwd = typeof options?.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : undefined;
  if (/^file:\/\//i.test(href)) return parseFileSchemeUrl(href, cwd);

  const hashAt = href.indexOf('#');
  const raw = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : href.slice(hashAt);
  if (!raw || raw.includes('?') || /%2f|%5c|%25/i.test(raw)) return undefined;
  const lines = parseLineHash(hash);
  if (!lines) return undefined;

  if (/^(?:\/(?!\/)|[a-zA-Z]:\/)/.test(raw)) {
    const decoded = cwd ? decodeUriPart(raw) : undefined;
    const rel = decoded && !/[\x00-\x1f\x7f\\]/.test(decoded) ? resolveInsideCwd(decoded, cwd) : undefined;
    return rel ? formatFileResult(rel, lines) : undefined;
  }
  return resolveRelativeLinkTarget(raw, lines, { cwd, filePath: options?.filePath });
}

/**
 * @param {unknown} src
 * @param {{ filePath?: string, scope?: { cwd?: string, sessionId?: string }, betterSidebar?: { hostRouteUrl?: (route: string) => string }, pageHref?: string }} [options]
 */
export function resolveWorkspaceImageSrc(src, { filePath, scope, betterSidebar, pageHref } = {}) {
  if (typeof src !== 'string' || !src.trim()) return undefined;
  const trimmed = src.trim();
  if (/^https?:\/\//i.test(trimmed) || SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;

  const cwd = scope?.cwd;
  const sessionId = scope?.sessionId;
  if (!cwd || !sessionId) return undefined;

  const resolved = resolveWorkspaceLink(trimmed.replace(/ /g, '%20'), { cwd, filePath });
  if (resolved?.kind !== 'file') return undefined;

  const isWinDrive = /^[a-zA-Z]:/.test(cwd);
  const absTarget = `${cwd.replace(/[\\/]+$/, '')}${isWinDrive ? '\\' : '/'}${
    isWinDrive ? resolved.path.replaceAll('/', '\\') : resolved.path
  }`;

  const currentHref = pageHref ?? (typeof window !== 'undefined' ? window.location?.href : '');
  if (typeof currentHref === 'string' && currentHref.startsWith('dsh-app:')) {
    const params = new URLSearchParams({ path: absTarget });
    return new URL(`api/file?${params.toString()}`, currentHref).href;
  }

  const params = new URLSearchParams({ sessionId, path: resolved.path, cwd });
  if (typeof betterSidebar?.hostRouteUrl === 'function') {
    return betterSidebar.hostRouteUrl(`sidebar/file?${params.toString()}`);
  }
  return `/sidebar/file?${params.toString()}`;
}
