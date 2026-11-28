import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createLinkCodec } from './link-codec.js';

const codec = createLinkCodec();
const ttl = 2 * 60_000;
const bodyLimit = 32 * 1024;
const json = (status, value) => new Response(value === undefined ? null : JSON.stringify(value), {
  status, headers: { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' },
});

export function createInbox({ clock = Date.now, waitMs = 20000 } = {}) {
  const items = new Map();
  const waiters = new Set();
  let closed = false;

  function purge() {
    for (const [id, item] of items) if (item.expires <= clock()) items.delete(id);
  }
  function peek() { purge(); return items.values().next().value; }
  function wake() { for (const fn of waiters) fn(); }

  return {
    enqueue(target) {
      purge();
      if (closed || items.size >= 16) return false;
      const id = randomUUID();
      items.set(id, { ...target, id, expires: clock() + ttl });
      wake();
      return true;
    },
    async next(signal) {
      if (closed || signal.aborted) return json(204);
      if (waiters.size >= 2) return json(429, { code: 'busy' });
      if (!peek()) await new Promise(resolve => {
        const timer = setTimeout(finish, waitMs);
        function finish() {
          clearTimeout(timer);
          waiters.delete(finish);
          signal.removeEventListener('abort', finish);
          resolve();
        }
        waiters.add(finish);
        signal.addEventListener('abort', finish, { once: true });
      });
      const item = signal.aborted ? undefined : peek();
      return item ? json(200, item) : json(204);
    },
    settle(id) { purge(); return items.delete(id); },
    close() { closed = true; items.clear(); wake(); },
  };
}

const page = nonce =>   '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>DSH 远程文件 · Remote files</title><h1>在 DSH 桌面端打开 / Open in DSH Desktop</h1>' +
  '<p id="target"></p><button id="send" disabled data-nonce="' + nonce + '">发送到桌面 / Send to Desktop</button>' +
  '<p id="status" role="status"></p><p><a id="desktop" href="dsh://open" hidden>回到 DSH / Switch to DSH</a></p>' +
  '<script src="/open.js" defer></script></html>';

function landing() {
  const codec = createLinkCodec();
  const target = codec.parse(location.href, Number(location.port));
  const status = document.getElementById('status');
  if (!target) {
    status.textContent = '链接格式无效 / Invalid link';
    return;
  }
  document.getElementById('target').textContent = target.alias + ': ' + target.path;
  const send = document.getElementById('send');
  send.disabled = false;
  send.addEventListener('click', async () => {
    send.disabled = true;
    try {
      const result = await fetch('/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nonce: send.dataset.nonce, href: location.href }),
        redirect: 'error', cache: 'no-store',
      });
      if (!result.ok) throw new Error('delivery failed');
      status.textContent = '请回到 DSH 桌面端确认 / Confirm the request in DSH Desktop';
      document.getElementById('desktop').hidden = false;
      history.replaceState(null, '', '/open');
    } catch {
      status.textContent = '发送失败；请重新点击文档里的链接 / Unable to send; reopen the original link';
    }
  }, { once: true });
}

export function startLinkBridge(inbox, { port = codec.port, onError = () => {} } = {}) {
  const nonces = new Map();
  const send = (res, code, text = '', type = 'text/plain; charset=utf-8') => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, {
      'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(text);
  };
  const script = createLinkCodec.toString() + '\n(' + landing.toString() + ')();';
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000 }, (req, res) => {
    void handle(req, res).catch(() => send(res, 400, 'Invalid request'));
  });
  let closed = false;
  let active = false;
  server.on('error', error => { active = false; if (!closed) onError(error); });
  server.on('listening', () => { if (closed) server.close(); else active = true; });
  server.listen(port, '127.0.0.1');

  async function handle(req, res) {
    const effectivePort = server.address()?.port;
    if (!effectivePort || req.headers.host !== '127.0.0.1:' + effectivePort) return send(res, 403);
    if (req.method === 'GET' && req.url === '/open.js') return send(res, 200, script, 'text/javascript; charset=utf-8');
    if (req.url !== '/open') return send(res, 404);
    for (const [key, expiry] of nonces) if (expiry <= Date.now()) nonces.delete(key);
    if (req.method === 'GET') {
      while (nonces.size >= 128) nonces.delete(nonces.keys().next().value);
      const nonce = randomUUID();
      nonces.set(nonce, Date.now() + ttl);
      return send(res, 200, page(nonce), 'text/html; charset=utf-8');
    }
    if (req.method !== 'POST') return send(res, 405);
    if (req.headers.origin !== codec.origin(effectivePort) || req.headers['sec-fetch-site'] === 'cross-site' ||
        req.headers['content-type'] !== 'application/json') return send(res, 403);
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > bodyLimit) { send(res, 413); return; }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const target = codec.parse(body?.href, effectivePort);
    if (!target || typeof body?.nonce !== 'string' || !nonces.delete(body.nonce)) return send(res, 400);
    return send(res, inbox.enqueue(target) ? 202 : 429);
  }
  return {
    server,
    get active() { return active; },
    close() {
      closed = true;
      active = false;
      nonces.clear();
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      return stopped;
    },
  };
}
