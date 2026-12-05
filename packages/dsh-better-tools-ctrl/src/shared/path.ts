/**
 * Normalize a workspace filesystem path into a canonical cross-platform key.
 * - Converts backslashes to forward slashes.
 * - Collapses redundant slashes (preserving leading UNC double slashes).
 * - Lowercases Windows drive letters (e.g. uppercase drive prefix to lowercase).
 * - Strips trailing slashes except for filesystem roots.
 */
export function normalizeWorkspaceKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';

  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  let normalized = trimmed.replace(/\\/g, '/');

  if (isUnc) {
    normalized = '//' + normalized.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  } else {
    normalized = normalized.replace(/\/{2,}/g, '/');
  }

  // Lowercase Windows drive letter for consistent lookup on Windows.
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
    if (normalized.length === 2) {
      normalized += '/';
    }
  }

  // Strip trailing slashes except root `/` or `<drive>:/`.
  if (normalized.length > 1 && !/^[a-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }

  return normalized;
}

/**
 * Derive a short, readable workspace label from a normalized workspace key.
 */
export function workspaceDisplayName(normalizedKey: string): string {
  if (!normalizedKey) return '';
  if (normalizedKey === '/' || /^[a-z]:\/$/.test(normalizedKey)) {
    return normalizedKey;
  }
  const parts = normalizedKey.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? normalizedKey;
}
