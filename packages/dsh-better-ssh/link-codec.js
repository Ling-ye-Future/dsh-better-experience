// This function is also embedded verbatim in the two browser artifacts.
export function createLinkCodec() {
  const port = 45877;
  const maxUrl = 12288;
  const control = /[\x00-\x1f\x7f]/u;

  function locator(alias, path) {
    if (typeof alias !== 'string' || !alias || alias !== alias.trim() || alias.length > 256 || control.test(alias)) return null;
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096 || control.test(path)) return null;
    if (path !== '/' && path.slice(1).split('/').some(part => part === '' || part === '.' || part === '..')) return null;
    return { alias, path };
  }

  function origin(linkPort = port) { return 'http://127.0.0.1:' + linkPort; }

  function format(target, linkPort = port) {
    const fields = locator(target?.alias, target?.path);
    if (!fields) return null;
    try {
      const url = origin(linkPort) + '/open#v=1&alias=' + encodeURIComponent(fields.alias) + '&path=' + encodeURIComponent(fields.path);
      return url.length <= maxUrl ? url : null;
    } catch { return null; }
  }

  function parse(href, linkPort = port) {
    if (typeof href !== 'string' || href.length > maxUrl) return null;
    let url;
    try { url = new URL(href); } catch { return null; }
    if (url.origin !== origin(linkPort) || url.pathname !== '/open' || url.search || url.username || url.password) return null;
    const values = new Map();
    for (const pair of url.hash.slice(1).split('&')) {
      const split = pair.indexOf('=');
      if (split < 1) return null;
      const key = pair.slice(0, split);
      if (!['v', 'alias', 'path'].includes(key) || values.has(key)) return null;
      try { values.set(key, decodeURIComponent(pair.slice(split + 1))); } catch { return null; }
    }
    return values.get('v') === '1' ? locator(values.get('alias'), values.get('path')) : null;
  }

  return { port, maxUrl, locator, origin, format, parse };
}
