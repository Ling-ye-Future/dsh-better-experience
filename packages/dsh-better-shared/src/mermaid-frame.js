const FRAME_WIDTH = 1200;
const FRAME_HEIGHT = 900;
const FRAME_READY_TIMEOUT_MS = 10_000;
const FRAME_RENDER_TIMEOUT_MS = 30_000;
const IDLE_DISPOSE_MS = 300_000;
const MAX_DIAGRAM_SOURCE_LENGTH = 500_000;
const SHARED_STATE_KEY = '__DSH_BETTER_SHARED_MERMAID_STATE__';
const EMBEDDED_FRAME_HTML = typeof __MERMAID_FRAME_HTML__ !== 'undefined' ? __MERMAID_FRAME_HTML__ : undefined;

function readAvailableFrameHtml() {
  const html = EMBEDDED_FRAME_HTML ?? globalThis?.__MERMAID_FRAME_HTML__;
  return typeof html === 'string' ? html : '';
}

export class MermaidDiagramError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MermaidDiagramError';
  }
}

export class MermaidFrameError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'MermaidFrameError';
  }
}

function resolveSharedState() {
  const host = typeof window !== 'undefined' ? window : globalThis;
  if (!host[SHARED_STATE_KEY]) {
    host[SHARED_STATE_KEY] = {
      pending: new Map(),
      requestSeq: 0,
      frameEpoch: 0,
      frame: null,
      frameReady: null,
      frameObjectUrl: null,
      frameHtmlProvider: null,
      messageListenerInstalled: false,
      idleTimer: null,
      testRenderer: null,
      hostRenderQueue: Promise.resolve(),
      onWindowMessage: null,
    };
  }
  const st = host[SHARED_STATE_KEY];
  if (!st.frameHtmlProvider && EMBEDDED_FRAME_HTML) {
    st.frameHtmlProvider = readAvailableFrameHtml;
  }
  return st;
}

function createAbortError() {
  return typeof DOMException === 'function'
    ? new DOMException('Mermaid render aborted', 'AbortError')
    : Object.assign(new Error('Mermaid render aborted'), { name: 'AbortError' });
}

function clearIdleTimer(st) {
  if (st.idleTimer !== null) {
    clearTimeout(st.idleTimer);
    st.idleTimer = null;
  }
}

function scheduleIdleDispose(st) {
  clearIdleTimer(st);
  if (st.pending.size > 0 || st.frame === null) return;
  const timer = setTimeout(() => {
    st.idleTimer = null;
    if (st.pending.size === 0) {
      disposeFrame(st);
    }
  }, IDLE_DISPOSE_MS);
  timer?.unref?.();
  st.idleTimer = timer;
}

export function setMermaidFrameRendererForTests(renderer) {
  resolveSharedState().testRenderer = renderer;
}

function isTrustedFrameEnvelope(event, expectedWindow) {
  if (expectedWindow === null || event?.source !== expectedWindow) return false;
  if (event.origin !== 'null' && event.origin !== '') return false;
  const data = event.data;
  if (!data || typeof data !== 'object') return false;
  return typeof data.id === 'number' && Number.isInteger(data.id) && data.id > 0;
}

function parseFramePayload(data) {
  if (data.type === 'mermaid-result') {
    return typeof data.svg === 'string' ? { kind: 'result', id: data.id, svg: data.svg } : null;
  }
  if (data.type === 'mermaid-error') {
    return typeof data.message === 'string' ? { kind: 'error', id: data.id, message: data.message } : null;
  }
  return null;
}

export function acceptFrameMessage(event, expectedWindow) {
  if (!isTrustedFrameEnvelope(event, expectedWindow)) return null;
  return parseFramePayload(event.data);
}

function installMessageListener(st) {
  if (st.messageListenerInstalled || typeof window === 'undefined') return;
  st.onWindowMessage = (event) => {
    const message = acceptFrameMessage(event, st.frame?.contentWindow ?? null);
    if (!message) return;
    const entry = st.pending.get(message.id);
    if (!entry) return;
    st.pending.delete(message.id);
    window.clearTimeout(entry.timer);
    scheduleIdleDispose(st);
    if (message.kind === 'result') entry.resolve(message.svg);
    else entry.reject(new MermaidDiagramError(message.message));
  };
  st.messageListenerInstalled = true;
  window.addEventListener('message', st.onWindowMessage);
}

function failPending(st, error) {
  for (const [id, entry] of st.pending) {
    st.pending.delete(id);
    if (typeof window !== 'undefined') window.clearTimeout(entry.timer);
    entry.reject(error);
  }
}

function disposeFrame(st, expectedEpoch) {
  if (expectedEpoch !== undefined && expectedEpoch !== st.frameEpoch) return;
  clearIdleTimer(st);
  if (st.frame === null && st.frameReady === null && st.frameObjectUrl === null && st.pending.size === 0) return;
  st.frameEpoch += 1;
  failPending(st, new MermaidFrameError('mermaid frame was reset'));
  st.frameReady = null;
  if (st.frame !== null) {
    st.frame.remove();
    st.frame = null;
  }
  if (st.frameObjectUrl !== null) {
    URL.revokeObjectURL(st.frameObjectUrl);
    st.frameObjectUrl = null;
  }
}

export function disposeMermaidFrame() {
  const st = resolveSharedState();
  disposeFrame(st);
  if (st.messageListenerInstalled && typeof window !== 'undefined' && st.onWindowMessage) {
    window.removeEventListener('message', st.onWindowMessage);
    st.messageListenerInstalled = false;
    st.onWindowMessage = null;
  }
}

export function resetMermaidFrameForTests() {
  const st = resolveSharedState();
  st.testRenderer = null;
  st.hostRenderQueue = Promise.resolve();
  disposeMermaidFrame();
}

function buildFrameHtml(st) {
  const direct = readAvailableFrameHtml();
  if (direct) {
    return direct;
  }
  if (typeof st.frameHtmlProvider === 'function') {
    const html = st.frameHtmlProvider();
    if (typeof html === 'string' && html) return html;
  }
  throw new MermaidFrameError('mermaid frame bundle is unavailable');
}

function canMountBrowserIframe() {
  return typeof document !== 'undefined'
    && Boolean(document.body)
    && typeof Blob !== 'undefined'
    && typeof URL?.createObjectURL === 'function';
}

function createHiddenSandboxIframe() {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = `position:fixed;left:-12000px;top:0;width:${FRAME_WIDTH}px;height:${FRAME_HEIGHT}px;border:0;visibility:hidden;pointer-events:none`;
  return iframe;
}

function mountFrameAndAwaitReady(st, html, epoch) {
  return new Promise((resolve, reject) => {
    const iframe = createHiddenSandboxIframe();
    let settled = false;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onReady);
      window.clearTimeout(timer);
      if (error !== undefined) {
        if (error instanceof MermaidFrameError && error.frameEpoch === undefined) error.frameEpoch = epoch;
        disposeFrame(st, epoch);
        reject(error);
        return;
      }
      if (st.frameObjectUrl !== null && epoch === st.frameEpoch) {
        URL.revokeObjectURL(st.frameObjectUrl);
        st.frameObjectUrl = null;
      }
      resolve();
    };
    const onReady = (event) => {
      if (event.source !== iframe.contentWindow) return;
      if (event.origin !== 'null' && event.origin !== '') return;
      if (event.data?.type === 'mermaid-frame-ready') settle();
    };
    const timer = window.setTimeout(() => {
      settle(new MermaidFrameError('mermaid frame did not become ready'));
    }, FRAME_READY_TIMEOUT_MS);
    window.addEventListener('message', onReady);
    st.frameObjectUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    iframe.src = st.frameObjectUrl;
    document.body.appendChild(iframe);
    st.frame = iframe;
  });
}

function ensureFrame(st) {
  clearIdleTimer(st);
  if (st.frameReady !== null) return st.frameReady;
  if (!canMountBrowserIframe()) {
    return Promise.reject(new MermaidFrameError('mermaid frame requires a browser DOM'));
  }
  installMessageListener(st);
  const epoch = st.frameEpoch;
  let html;
  try {
    html = buildFrameHtml(st);
  } catch (err) {
    if (err instanceof MermaidFrameError && err.frameEpoch === undefined) err.frameEpoch = epoch;
    return Promise.reject(err);
  }
  st.frameReady = mountFrameAndAwaitReady(st, html, epoch);
  return st.frameReady;
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function renderInFrame(st, code, theme, signal) {
  if (signal?.aborted) throw createAbortError();
  await awaitWithSignal(ensureFrame(st), signal);
  if (signal?.aborted) throw createAbortError();
  const epoch = st.frameEpoch;
  const target = st.frame?.contentWindow;
  if (!target) {
    const err = new MermaidFrameError('mermaid frame disappeared');
    err.frameEpoch = epoch;
    throw err;
  }
  const id = ++st.requestSeq;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      st.pending.delete(id);
      cleanup();
      scheduleIdleDispose(st);
      reject(createAbortError());
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      st.pending.delete(id);
      cleanup();
      const err = new MermaidFrameError('mermaid frame render timed out');
      err.frameEpoch = epoch;
      reject(err);
    }, FRAME_RENDER_TIMEOUT_MS);
    st.pending.set(id, {
      resolve: (svg) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(svg);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err instanceof MermaidFrameError && err.frameEpoch === undefined) err.frameEpoch = epoch;
        reject(err);
      },
      timer,
    });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    target.postMessage({ type: 'mermaid-render', id, code, theme }, '*');
  });
}

async function runMermaidWithRetry(st, code, theme, signal) {
  if (signal?.aborted) throw createAbortError();
  try {
    return await renderInFrame(st, code, theme, signal);
  } catch (firstError) {
    if (firstError?.name === 'AbortError' || signal?.aborted) throw createAbortError();
    if (firstError instanceof MermaidDiagramError) throw firstError;
    disposeFrame(st, firstError?.frameEpoch);
    if (signal?.aborted) throw createAbortError();
    try {
      return await renderInFrame(st, code, theme, signal);
    } catch (secondError) {
      if (secondError?.name === 'AbortError' || signal?.aborted) throw createAbortError();
      if (secondError instanceof MermaidDiagramError) throw secondError;
      disposeFrame(st, secondError?.frameEpoch);
      throw new MermaidFrameError(
        `mermaid frame unavailable: ${secondError instanceof Error ? secondError.message : String(secondError)}`,
        { cause: secondError },
      );
    }
  } finally {
    scheduleIdleDispose(st);
  }
}

export async function renderMermaidDiagram(code, theme, options) {
  const st = resolveSharedState();
  const signal = options?.signal;
  if (signal?.aborted) throw createAbortError();
  if (st.testRenderer !== null) return st.testRenderer(code, theme);
  if (typeof code !== 'string' || code.length > MAX_DIAGRAM_SOURCE_LENGTH) {
    throw new MermaidDiagramError(`diagram source is invalid or too large (${String(code?.length ?? 0)} chars)`);
  }
  const task = st.hostRenderQueue.then(
    () => runMermaidWithRetry(st, code, theme, signal),
    () => runMermaidWithRetry(st, code, theme, signal),
  );
  st.hostRenderQueue = task.then(() => undefined, () => undefined);
  return task;
}
