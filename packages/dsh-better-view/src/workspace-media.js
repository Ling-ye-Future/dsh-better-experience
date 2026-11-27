const WINDOWS_DEVICES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const FORBIDDEN_SEGMENT_CHARS = /[\x00-\x1f\x7f\\:<>"|*?#%]/;
const ROOT_EXTENSIONLESS_FILES = new Set([
  'license', 'licence', 'copying', 'notice', 'authors', 'contributors', 'patents',
  'makefile', 'gnumakefile', 'bsdmakefile', 'dockerfile', 'containerfile',
  'justfile', 'rakefile', 'gemfile', 'procfile', 'brewfile', 'vagrantfile',
  'readme', 'changelog', 'changes', 'history', 'todo', 'roadmap', 'security', 'version',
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

function isInvalidSegment(part) {
  return !part || part === '.' || part === '..' || /[ .]$/.test(part)
    || FORBIDDEN_SEGMENT_CHARS.test(part) || WINDOWS_DEVICES.test(part);
}

function validSegments(parts) {
  return parts.length > 0 && !parts.some(isInvalidSegment);
}

function parsePathAuthority(slashed) {
  if (/^[a-zA-Z]:(?:\/|$)/.test(slashed)) {
    return { authority: slashed.slice(0, 2).toLowerCase(), caseInsensitive: true, rest: slashed.slice(2) };
  }
  const unc = /^\/\/([^/?#]+)\/([^/?#]+)(\/.*|$)/.exec(slashed);
  if (unc) {
    const host = unc[1].toLowerCase();
    const share = unc[2];
    if (host === '.' || host === '?' || /[:@]/.test(host) || !share || share === '.' || share === '..') return null;
    return {
      authority: `//${host}/${share.toLowerCase()}`,
      caseInsensitive: host !== 'wsl.localhost' && host !== 'wsl$',
      rest: unc[3] || '',
    };
  }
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
  const slashed = rawPath.replaceAll('\\', '/');
  const parsed = parsePathAuthority(slashed);
  if (!parsed) return null;
  const segments = normalizeAbsSegments(parsed.rest);
  return segments ? { authority: parsed.authority, caseInsensitive: parsed.caseInsensitive, segments } : null;
}

function resolveInsideCwd(rawTarget, cwd) {
  const cwdNorm = parseAbsPath(cwd);
  const targetNorm = parseAbsPath(rawTarget);
  if (!cwdNorm || !targetNorm || cwdNorm.authority !== targetNorm.authority) return undefined;
  if (targetNorm.segments.length <= cwdNorm.segments.length) return undefined;
  for (let i = 0; i < cwdNorm.segments.length; i += 1) {
    const a = cwdNorm.segments[i];
    const b = targetNorm.segments[i];
    const equal = cwdNorm.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!equal) return undefined;
  }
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

function resolveDocDirRelative(rawRel, filePath, cwd) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawRel);
  } catch {
    return undefined;
  }
  if (/[\x00-\x1f\x7f\\:<>"|*?#%]/.test(decoded)) return undefined;

  if (cwd && filePath) {
    const absDocCandidate = parseAbsPath(filePath)
      ? filePath
      : `${cwd.replace(/[\\/]+$/, '')}/${filePath.replace(/^[\\/]+/, '')}`;
    const docRelToCwd = resolveInsideCwd(absDocCandidate, cwd);
    if (docRelToCwd !== undefined) {
      const parentParts = docRelToCwd.split('/').slice(0, -1);
      const combined = [...parentParts];
      for (const seg of decoded.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (combined.length === 0) return undefined; // Escapes workspace root!
          combined.pop();
          continue;
        }
        combined.push(seg);
      }
      if (validSegments(combined)) return combined.join('/');
    }
  }

  // Fallback: resolve directly against workspace root when no '..' traversal is present.
  const explicit = decoded.startsWith('./');
  const clean = explicit ? decoded.slice(2) : decoded;
  const parts = clean.split('/').filter(p => p !== '.');
  if (parts.some(p => !p || p === '..') || !validSegments(parts)) return undefined;
  const normalized = parts.join('/');
  if (
    !explicit
    && parts.length === 1
    && !normalized.includes('.')
    && !ROOT_EXTENSIONLESS_FILES.has(normalized.toLowerCase())
  ) {
    return undefined;
  }
  return normalized;
}

export function resolveDocLink(href, { cwd, filePath } = {}) {
  if (typeof href !== 'string' || !href || /[\x00-\x20\x7f\\]/.test(href)) return undefined;
  if (href.startsWith('#')) return { kind: 'fragment', href };
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (url.hostname && !url.username && !url.password) return { kind: 'external', href: url.href };
    } catch {
      return undefined;
    }
    return undefined;
  }

  const trimmedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;

  if (/^file:\/\//i.test(href)) {
    if (!trimmedCwd) return undefined;
    try {
      const url = new URL(href);
      const lines = parseLineHash(url.hash);
      const decoded = lines ? decodeFileUrl(url) : undefined;
      const rel = decoded ? resolveInsideCwd(decoded, trimmedCwd) : undefined;
      return rel ? formatFileResult(rel, lines) : undefined;
    } catch {
      return undefined;
    }
  }

  const hashAt = href.indexOf('#');
  const raw = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : href.slice(hashAt);
  if (!raw || raw.includes('?') || /%2f|%5c|%25/i.test(raw)) return undefined;
  const lines = parseLineHash(hash);
  if (!lines) return undefined;

  if (/^(?:\/(?!\/)|[a-zA-Z]:\/)/.test(raw)) {
    if (!trimmedCwd) return undefined;
    let decoded;
    try { decoded = decodeURIComponent(raw); } catch { return undefined; }
    const rel = resolveInsideCwd(decoded, trimmedCwd);
    return rel ? formatFileResult(rel, lines) : undefined;
  }

  if (/^\/\/|^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(raw)) return undefined;
  const explicit = raw.startsWith('./') || raw.startsWith('../');
  const rel = resolveDocDirRelative(raw, filePath, trimmedCwd);
  if (!rel) return undefined;
  if (
    !explicit
    && !rel.includes('/')
    && !rel.includes('.')
    && lines.line === undefined
    && !ROOT_EXTENSIONLESS_FILES.has(rel.toLowerCase())
  ) {
    return undefined;
  }
  return formatFileResult(rel, lines);
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

export function resolveDocImageSrc(src, { filePath, scope, betterSidebar, pageHref } = {}) {
  if (typeof src !== 'string' || !src.trim()) return undefined;
  const trimmed = src.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;

  const cwd = scope?.cwd;
  const sessionId = scope?.sessionId;
  if (!cwd || !sessionId) return undefined;

  const resolved = resolveDocLink(trimmed.replace(/ /g, '%20'), { cwd, filePath });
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
