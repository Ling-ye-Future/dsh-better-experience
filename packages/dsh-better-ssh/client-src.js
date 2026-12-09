window.__ModuleLoader__.load({
  id: '@local/dsh-better-ssh',
  factory(require) {
    const React = require('react');
    const { createElement: h, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React;
    const codec = (/* @link-codec */)();
    const dictionaries = /* @locales */ {};
    const ns = '@local/dsh-better-ssh';
    const kind = 'dsh-better-ssh:remote-files';
    const editorKind = 'dsh-better-ssh:remote-editor';
    const nativeRemoteKind = 'dsh-better-ssh:remote-file-address';
    const nativeFilePrefix = 'dsh-resource://file/';
    const route = '/api/dsh-better-ssh/v1/';
    const desktop = window.location.protocol === 'dsh-app:' && window.location.hostname === 'app';
    const defaultWindowsHost = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent || '');
    const editLimit = 1024 * 1024;
    const validPort = n => Number.isInteger(n) && n > 0 && n < 65536;
    const errorCodes = new Set(['invalid', 'denied', 'host_locked', 'not_found', 'conflict', 'too_large', 'binary', 'unavailable',
      'timeout', 'cancelled', 'unknown_outcome', 'busy', 'cross_device', 'unsupported', 'exists']);
    const errorKey = error => 'error_' + (errorCodes.has(error?.message) ? error.message : 'unavailable');
    const fail = code => { throw new Error(code); };
    const aborted = signal => signal?.throwIfAborted();
    const request = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
    const inRoot = (root, path) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
    const parent = path => path.slice(0, path.lastIndexOf('/')) || '/';
    const basename = path => path.slice(path.lastIndexOf('/') + 1) || '/';
    const validName = name => typeof name === 'string' && name !== '' && !name.includes('/') && name !== '.' && name !== '..';
    const validSessionId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]{0,199}$/i.test(id);
    const validWorkspaceKey = key => typeof key === 'string' && key.length > 0 && key.length <= 1024 && key === key.trim() && !/[\x00-\x1f\x7f]/u.test(key);
    const validAlias = alias => codec.locator(alias, '/') !== null;
    const childPath = (dir, name) => (dir === '/' ? '' : dir) + '/' + name;
    const scoped = ({ alias, root, path }) => ({ alias, root, path });
    const withSession = target => ({ ...(target?.sessionId ? { sessionId: target.sessionId } : {}), ...scoped(target) });
    const validTarget = target => target && codec.locator(target.alias, target.root) &&
      codec.locator(target.alias, target.path) && inRoot(target.root, target.path);
    async function copyTargetPath(target, relative) {
      if (!validTarget(target)) fail('invalid');
      const { root, path } = target;
      const text = relative ? (path === root ? '.' : path.slice(root === '/' ? 1 : root.length + 1)) : path;
      await navigator.clipboard.writeText(text);
    }

    function renameDestination(target, name) {
      if (!validTarget(target) || target.path === target.root || !validName(name) || name === '.dsh-better-ssh') fail('invalid');
      const path = childPath(parent(target.path), name);
      if (!path.isWellFormed() || !validTarget({ ...target, path })) fail('invalid');
      return path;
    }

    const editorPrefix = 'dsh-ssh-remote:';
    const editorPath = target => editorPrefix + encodeURIComponent(JSON.stringify([target.alias, target.root, target.path]));
    function parseEditorPath(path) {
      if (typeof path !== 'string' || !path.startsWith(editorPrefix)) return null;
      try {
        const [alias, root, remotePath] = JSON.parse(decodeURIComponent(path.slice(editorPrefix.length)));
        const target = { alias, root, path: remotePath };
        return validTarget(target) && editorPath(target) === path ? target : null;
      } catch { return null; }
    }
    const draftKey = (sessionId, target) => JSON.stringify([sessionId, editorPath(target)]);
    const allowed = (config, target) => config?.available === true &&
      config.hosts.some(host => host.alias === target.alias && host.roots.includes(target.root));

    function stripTrailingLine(path) {
      const match = /^(.*?):([1-9]\d*)(?:[:-].*)?$/.exec(path);
      if (!match || !match[1]) return { path, line: undefined };
      const line = Number.parseInt(match[2], 10);
      return { path: match[1], line: Number.isSafeInteger(line) && line > 0 ? line : undefined };
    }

    function parseSshLink(href) {
      if (typeof href !== 'string' || href.length > codec.maxUrl) return null;
      const match = /^ssh:\/\/([^/?#@:\s]+)(\/[^?#]*)(?:#(.*))?$/i.exec(href);
      if (!match) return null;
      try {
        const alias = decodeURIComponent(match[1]);
        let rawPath = decodeURIComponent(match[2]);
        if (rawPath.length > 1 && rawPath.endsWith('/')) rawPath = rawPath.slice(0, -1);
        const { path, line: colonLine } = stripTrailingLine(rawPath);
        const target = codec.locator(alias, path);
        if (!target || path.split('/').includes('.dsh-better-ssh')) return null;
        const lineMatch = /^L([1-9]\d*)/i.exec(match[3] ?? '');
        const line = colonLine ?? (lineMatch ? Number.parseInt(lineMatch[1], 10) : undefined);
        return { ...target, ...(line ? { line } : {}) };
      } catch { return null; }
    }

    function parseNativeFileAddress(address) {
      if (typeof address !== 'string' || !address.startsWith(nativeFilePrefix)) return null;
      const end = address.search(/[?#]/);
      const queryOrFrag = end === -1 ? '' : address.slice(end);
      const rawBody = address.slice(nativeFilePrefix.length, end === -1 ? undefined : end);
      const [scope, ...rest] = rawBody.split('/');
      try {
        let sessionId;
        let rawPath;
        if (scope === 'session') {
          const [id, ...segments] = rest;
          if (!id || !segments.length) return null;
          sessionId = decodeURIComponent(id);
          if (!validSessionId(sessionId)) return null;
          rawPath = segments.map(decodeURIComponent).join('/');
        } else if (scope === 'absolute') {
          if (!rest.length || rest[0] === '') return null;
          const segments = rest.map(decodeURIComponent);
          if (/^[a-z]:$/i.test(segments[0])) return null;
          rawPath = '/' + segments.join('/');
        } else {
          return null;
        }
        if (rawPath.length > 1 && rawPath.endsWith('/')) rawPath = rawPath.slice(0, -1);
        const { path, line: colonLine } = stripTrailingLine(rawPath);
        if (!/^\/[^/]/.test(path) || path.includes('dsh-better-ssh-preview-v1')) return null;
        if (!codec.locator('x', path) || path.split('/').includes('.dsh-better-ssh')) return null;
        const lineMatch = /#L([1-9]\d*)/i.exec(queryOrFrag);
        const line = colonLine ?? (lineMatch ? Number.parseInt(lineMatch[1], 10) : undefined);
        return { scope, sessionId, path, ...(line ? { line } : {}) };
      } catch { return null; }
    }

    function matchRemotePath(config, path) {
      const dir = parent(path);
      const defaultRoot = dir === '/' ? '' : dir;
      if (!config?.available || !Array.isArray(config.hosts)) {
        return { authorizedMatches: [], unlockedHosts: [], defaultRoot };
      }
      const unlockedHosts = config.hosts.map(host => host.alias);
      const authorizedMatches = [];
      for (const host of config.hosts) {
        const root = [...host.roots].sort((a, b) => b.length - a.length).find(candidate => inRoot(candidate, path));
        if (root) authorizedMatches.push({ alias: host.alias, root, path });
      }
      return { authorizedMatches, unlockedHosts, defaultRoot };
    }

    function canOpenRemoteAddress(address, runtime, service, isWindows = defaultWindowsHost, getSessionCwd) {
      const parsed = parseNativeFileAddress(address);
      if (!parsed) return false;
      const globalCfg = runtime.snapshot().config;
      if (globalCfg && globalCfg.available === false) return false;
      const sessionId = parsed.sessionId ?? service?.getSnapshot?.()?.sessionId;
      const sessionCfg = sessionId ? runtime.sessionSnapshot?.(sessionId)?.config : undefined;
      if (sessionCfg && sessionCfg.available === false) return false;
      const cwd = sessionId ? getSessionCwd?.(sessionId) : undefined;
      const windowsHost = typeof cwd === 'string' && /^[a-z]:[/\\]/i.test(cwd) ? true
        : typeof cwd === 'string' && cwd.startsWith('/') ? false : Boolean(isWindows);
      if (windowsHost) {
        if (sessionCfg?.access && sessionCfg.access.allHosts.length === 0) return false;
        return true;
      }
      if (typeof cwd === 'string' && cwd.startsWith('/')) {
        const normCwd = cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd;
        if (inRoot(normCwd, parsed.path)) return false;
      }
      if (!sessionCfg) return false;
      return matchRemotePath(sessionCfg, parsed.path).authorizedMatches.length > 0;
    }

    function sanitizeAccess(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const list = value => Array.isArray(value) ? [...new Set(value.filter(validAlias))].sort() : [];
      return {
        sessionId: validSessionId(raw.sessionId) ? raw.sessionId : null,
        valid: raw.valid === true,
        workspaceKey: validWorkspaceKey(raw.workspaceKey) ? raw.workspaceKey : null,
        workspaceLabel: typeof raw.workspaceLabel === 'string' && raw.workspaceLabel.trim() ? raw.workspaceLabel : null,
        policyValid: raw.policyValid !== false,
        allHosts: list(raw.allHosts),
        workspaceHosts: list(raw.workspaceHosts),
        sessionHosts: list(raw.sessionHosts),
        effectiveHosts: list(raw.effectiveHosts),
      };
    }

    function createApi(service) {
      const url = (resource, params) => service.hostRouteUrl(route + resource + (params ? '?' + new URLSearchParams(params) : ''));
      async function result(response) {
        const value = await response.json();
        if (value?.ok === false) fail(value.code);
        if (!response.ok || value?.ok !== true) fail('unavailable');
        return value.result;
      }
      function op(action, target, extra, signal) {
        return fetch(url('ops'), { ...request, method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, ...withSession(target), ...extra }) }).then(result);
      }
      function mutate(action, target, extra, signal) {
        return op(action, target, { ...extra, operationId: crypto.randomUUID() }, signal);
      }
      return {
        url, op, mutate,
        async config(sessionIdOrSignal, maybeSignal) {
          const hasSession = typeof sessionIdOrSignal === 'string';
          const sessionId = hasSession ? sessionIdOrSignal : undefined;
          const signal = hasSession ? maybeSignal : sessionIdOrSignal;
          const params = sessionId ? { sessionId } : undefined;
          const response = await fetch(url('config', params), { ...request, signal });
          if (!response.ok) fail('unavailable');
          const value = await response.json();
          if (typeof value?.available !== 'boolean' || !Array.isArray(value.hosts)) fail('unavailable');
          return {
            ...value,
            hosts: value.hosts.filter(host => codec.locator(host?.alias, '/') && Array.isArray(host.roots))
              .map(host => ({ alias: host.alias, roots: host.roots.filter(root => codec.locator(host.alias, root)) })),
            access: sanitizeAccess(value.access),
          };
        },
        async resolve(target, config, signal) {
          const result = await op('resolve', { ...(target?.sessionId ? { sessionId: target.sessionId } : {}), alias: target.alias, path: target.path }, null, signal);
          if (!validTarget(result) || result.alias !== target.alias || !allowed(config, result) ||
              (result.kind !== 'dir' && result.kind !== 'file')) fail('denied');
          return result;
        },
        upload(target, file, signal) {
          const params = { ...withSession(target), operationId: crypto.randomUUID(), size: String(file.size) };
          return fetch(url('upload', params), { ...request, method: 'POST', signal, body: file }).then(result);
        },
      };
    }

    // Shared per plugin context: per-session config views, exact port matching, and no draft persistence outside this page.
    function createRuntime(service) {
      const api = createApi(service);
      const listeners = new Set();
      const drafts = new Map();
      const trash = new Map();
      const receipts = new Map();
      const pendingLinks = new Map();
      const editors = new Map();
      const sessionStates = new Map();
      const sessionControllers = new Map();
      const empty = { tabs: [], path: null, landing: null };
      const emptySession = {};
      let controller;
      let linkSeq = 0;
      let state = {};
      function notify() { for (const listener of listeners) listener(); }
      function publish(next) { state = next; notify(); }
      function publishSession(id, next) { sessionStates.set(id, next); notify(); }
      const editorSnapshot = id => editors.get(id) ?? empty;
      const sessionSnapshot = id => (id ? sessionStates.get(id) : undefined) ?? emptySession;
      function selectEditor(id, path) {
        const view = editorSnapshot(id);
        if (view.path !== path && view.tabs.some(entry => editorPath(entry) === path)) {
          editors.set(id, { ...view, path, landing: null });
          notify();
        }
      }
      function addEditor(id, target, line) {
        const path = editorPath(target);
        const view = editorSnapshot(id);
        if (view.path === path && !line) return;
        const tabs = view.tabs.some(entry => editorPath(entry) === path) ? view.tabs : [...view.tabs, target];
        editors.set(id, { tabs, path, landing: Number.isSafeInteger(line) && line > 0 ? { line } : null });
        notify();
      }
      function closeEditor(id, path) {
        const view = editorSnapshot(id);
        const index = view.tabs.findIndex(entry => editorPath(entry) === path);
        if (index < 0) return;
        const tabs = view.tabs.filter((_, i) => i !== index);
        const next = tabs[Math.min(index, tabs.length - 1)];
        editors.set(id, { tabs, path: view.path === path ? (next ? editorPath(next) : null) : view.path,
          landing: view.path === path ? null : view.landing });
        notify();
      }
      function loadConfig(sessionId) {
        if (typeof sessionId === 'string' && sessionId) {
          sessionControllers.get(sessionId)?.abort();
          const current = new AbortController();
          sessionControllers.set(sessionId, current);
          const prev = sessionStates.get(sessionId);
          publishSession(sessionId, { config: prev?.config, loading: true });
          void api.config(sessionId, current.signal).then(config => {
            if (current.signal.aborted) return;
            sessionControllers.delete(sessionId);
            const prevCfg = state.config;
            if (
              !prevCfg
              || prevCfg.desktopLinkPort !== config.desktopLinkPort
              || prevCfg.bridgeAvailable !== config.bridgeAvailable
              || prevCfg.available !== config.available
            ) {
              state = { config: { ...(prevCfg ?? {}), desktopLinkPort: config.desktopLinkPort,
                bridgeAvailable: config.bridgeAvailable, available: config.available } };
            }
            publishSession(sessionId, { config, loading: false });
          }, error => {
            if (current.signal.aborted) return;
            sessionControllers.delete(sessionId);
            publishSession(sessionId, { config: sessionStates.get(sessionId)?.config, error: errorKey(error), loading: false });
          });
          return;
        }
        controller?.abort();
        const current = controller = new AbortController();
        publish({ config: state.config });
        void api.config(current.signal).then(config => {
          if (!current.signal.aborted) publish({ config });
        }, error => {
          if (!current.signal.aborted) publish({ config: state.config, error: errorKey(error) });
        });
      }
      function invalidateSessions(exceptSessionId) {
        for (const [id, pending] of sessionControllers) {
          if (id === exceptSessionId) continue;
          pending.abort();
          sessionControllers.delete(id);
        }
        for (const id of [...sessionStates.keys()]) {
          if (id === exceptSessionId) continue;
          sessionStates.delete(id);
        }
        notify();
      }
      function openEditor(scope, target, line) {
        const cfg = sessionSnapshot(scope?.sessionId).config ?? state.config;
        if (!scope?.sessionId || !validTarget(target) || !allowed(cfg, target) || !service.isTabEnabled(editorKind)) fail('denied');
        const existing = service.nativePathTabs?.().find(tab => tab.sessionId === scope.sessionId &&
          tab.scopeSessionId === scope.sessionId && parseEditorPath(tab.path));
        addEditor(scope.sessionId, target, line);
        // rc.5 dedupes a native PAGE by kind within its pane even with
        // revealIfOpened:false. A scoped strip in that page owns the distinct editors.
        if (existing) service.activateTab(existing.id, scope);
        else service.openTab({ type: editorKind, path: editorPath(target), target: 'right' }, scope);
      }
      function linkReceipt(sessionId, href, token) {
        const receipt = receipts.get(sessionId);
        return receipt?.href === href && receipt?.id === token ? receipt : undefined;
      }
      function claimReceipt(sessionId, receipt) {
        if (!receipt || receipts.get(sessionId) !== receipt) return false;
        receipts.delete(sessionId);
        return true;
      }
      function dispatchLink(sessionId, target, options = {}) {
        if (!sessionId || !codec.locator(target?.alias, target?.path)) return null;
        const entry = {
          seq: ++linkSeq,
          alias: target.alias,
          path: target.path,
          ...(target.line ? { line: target.line } : {}),
          autoOpen: options.autoOpen === true,
        };
        pendingLinks.set(sessionId, entry);
        notify();
        return entry;
      }
      function pendingLink(sessionId) {
        return sessionId ? pendingLinks.get(sessionId) ?? null : null;
      }
      function consumeLink(sessionId, seq) {
        const entry = pendingLinks.get(sessionId);
        if (!entry || (seq !== undefined && entry.seq !== seq)) return false;
        pendingLinks.delete(sessionId);
        notify();
        return true;
      }
      function dropSessions(live) {
        for (const map of [drafts, trash]) for (const key of map.keys()) {
          if (!live.has(JSON.parse(key)[0])) map.delete(key);
        }
        for (const map of [receipts, pendingLinks, editors, sessionStates]) for (const id of map.keys()) if (!live.has(id)) map.delete(id);
        for (const [id, pending] of sessionControllers) if (!live.has(id)) { pending.abort(); sessionControllers.delete(id); }
      }
      return {
        api, drafts, trash, receipts, linkReceipt, claimReceipt, dispatchLink, pendingLink, consumeLink,
        loadConfig, invalidateSessions, openEditor, dropSessions,
        editorSnapshot, addEditor, selectEditor, closeEditor, sessionSnapshot,
        touchDrafts() { notify(); },
        snapshot: () => state,
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        parseLink(href) { return validPort(state.config?.desktopLinkPort) ? codec.parse(href, state.config.desktopLinkPort) : null; },
        dispose() {
          controller?.abort();
          for (const pending of sessionControllers.values()) pending.abort();
          sessionControllers.clear();
          sessionStates.clear();
          listeners.clear(); drafts.clear(); trash.clear(); receipts.clear(); pendingLinks.clear(); editors.clear();
        },
      };
    }

    function icon(size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.5', 'aria-hidden': true },
        h('path', { d: 'M3 8V6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z' }),
        h('path', { d: 'm7 11 3 2.5L7 16m6 0h4', strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    function lockIcon(open, size = 14) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.7', 'aria-hidden': true },
        h('rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' }),
        h('path', { d: open ? 'M8 11V7a4 4 0 0 1 7.6-1.7' : 'M8 11V7a4 4 0 0 1 8 0v4', strokeLinecap: 'round' }));
    }

    function chevronIcon(size = 12) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.6', 'aria-hidden': true },
        h('path', { d: 'M6 3.5 10.5 8 6 12.5', strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    const svgIcon = (paths, size = 14) => h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.4', 'aria-hidden': true },
      ...paths.map((d, index) => h('path', { key: index, d, strokeLinecap: 'round', strokeLinejoin: 'round' })));
    const terminalIcon = (size = 13) => svgIcon(['M2.5 3.5h11v9h-11z', 'M5 6.5 7 8 5 9.5', 'M8.5 9.5H11'], size);
    const refreshIcon = (size = 14) => svgIcon(['M13 8a5 5 0 1 1-.6-2.4', 'M12.4 2.8v2.8H9.6'], size);
    const newFileIcon = (size = 14) => svgIcon(['M4 2.5h5l3 3v8H4z', 'M9 2.5v3h3', 'M8 7.5v3.5', 'M6.25 9.25h3.5'], size);
    const newFolderIcon = (size = 14) => svgIcon(['M2.5 4.5h3.5l1.3 1.5h6.2v6.5h-11z', 'M8 7.8v3.2', 'M6.4 9.4h3.2'], size);
    const uploadIcon = (size = 14) => svgIcon(['M8 10.5V3.5', 'M5.2 6.2 8 3.5l2.8 2.7', 'M3 11.5v1.5h10v-1.5'], size);
    const undoIcon = (size = 14) => svgIcon(['M4 6.5H10a3 3 0 1 1 0 6H7', 'M6.2 4.2 3.8 6.5l2.4 2.3'], size);
    const locateIcon = (size = 14) => svgIcon(['M8 2.5v2', 'M8 11.5v2', 'M2.5 8h2', 'M11.5 8h2', 'M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6'], size);
    const searchIcon = (size = 14) => svgIcon(['M7.2 3a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4', 'M10.4 10.4 13.3 13.3'], size);

    const css = `
      .brssh{box-sizing:border-box;display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:auto;padding:10px 12px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.5}
      .brssh > :not(.brssh-child):not(.brssh-editor){flex-shrink:0}
      .brssh > button{align-self:flex-start}
      .brssh-status-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}
      .brssh-status-row p{margin:0}
      .brssh :where(.brssh-box dd,.brssh-error,.brssh-muted){overflow-wrap:break-word}
      .brssh-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px;margin-bottom:8px;padding:0 2px}
      .brssh-top-title{display:inline-flex;align-items:center;gap:7px;min-width:0;font:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-primary);white-space:nowrap}
      .brssh-top-title svg{flex:none;color:var(--dsw-alias-label-secondary)}
      .brssh-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:8px}
      .brssh-bar:last-child{margin-bottom:0}
      .brssh-bar label{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 140px}
      .brssh :where(button,input:not([type=file]):not([type=checkbox]),select),.brssh-action{box-sizing:border-box;min-height:28px;min-width:0;max-width:100%;font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:6px;background:var(--dsw-alias-bg-layer-1);padding:3px 10px;transition:background .12s ease,border-color .12s ease,color .12s ease}
      .brssh :where(select){padding:2px 8px;text-overflow:ellipsis}
      .brssh :where(input:not([type=file]):not([type=checkbox])){flex:1 1 100px;padding:3px 8px;appearance:none}
      .brssh :where(input:not([type=file]):not([type=checkbox]):focus,select:focus){border-color:var(--dsw-alias-state-business-primary);outline:none}
      .brssh :where(button:not(:disabled),.brssh-action){cursor:pointer}
      .brssh-action{display:inline-flex;align-items:center;text-decoration:none;white-space:nowrap}
      .brssh :where(button:not(:disabled):hover,.brssh-action:hover){background:var(--dsw-alias-interactive-bg-hover)}
      .brssh :where(button:disabled,select:disabled){opacity:.48;cursor:not-allowed}
      .brssh :focus-visible{outline:1.5px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
      .brssh .brssh-primary{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-state-business-primary);font-weight:500}
      .brssh .brssh-primary:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-accent,var(--dsw-alias-interactive-bg-active))}
      .brssh .brssh-ghost-btn{display:inline-flex;align-items:center;gap:5px;min-height:24px;padding:2px 8px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap}
      .brssh .brssh-ghost-btn:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
      .brssh .brssh-icon-btn{display:inline-flex;align-items:center;justify-content:center;flex:none;width:26px;height:26px;min-height:26px;padding:0;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary)}
      .brssh .brssh-icon-btn svg{flex:none;display:block}
      .brssh .brssh-icon-btn:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
      .brssh .brssh-icon-btn[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-active);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
      .brssh .brssh-btn-sm{min-height:24px;padding:2px 9px;font-size:11.5px;border-radius:5px;white-space:nowrap}
      .brssh code{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11.5px;padding:1px 6px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover)}
      .brssh-card{flex-shrink:0;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;padding:10px 12px;margin-bottom:8px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-field{display:grid;grid-template-columns:68px minmax(0,1fr);align-items:center;gap:8px 10px;min-width:0;margin-bottom:8px}
      .brssh-field:last-child{margin-bottom:0}
      .brssh-field-label{font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary);white-space:nowrap}
      .brssh-field select{width:100%;min-width:0}
      .brssh-card-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l3))}
      .brssh-card-actions p{margin:0}
      .brssh-box{flex-shrink:0;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;padding:10px 12px;margin-bottom:8px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-card .brssh-box{margin:8px 0 0;padding:9px 10px;border-radius:6px}
      .brssh-box > strong{display:block;margin-bottom:6px;font:var(--dsw-font-xxs-strong-12)}
      .brssh-box p{margin:0 0 8px;line-height:1.58}
      .brssh-box p:last-child{margin-bottom:0}
      .brssh-box label{display:flex;flex-direction:column;gap:5px;margin-bottom:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
      .brssh-box label input{flex:none;width:100%;color:var(--dsw-alias-label-primary)}
      .brssh-dl{display:grid;grid-template-columns:auto 1fr;gap:5px 12px;margin:0 0 10px;align-items:baseline}
      .brssh-dl dt{color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap}
      .brssh-dl dd{margin:0;min-width:0}
      .brssh p{margin:0 0 8px;line-height:1.58}
      .brssh-error{color:var(--dsw-alias-state-error-primary)}
      .brssh-muted{color:var(--dsw-alias-label-secondary)}
      .brssh-tree-panel{display:flex;flex-direction:column;flex:1 0 auto;min-width:0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l3));padding-top:6px}
      .brssh-toolbar{display:flex;align-items:center;justify-content:space-between;gap:4px;min-height:28px;margin-bottom:6px}
      .brssh-toolbar-group{display:inline-flex;align-items:center;gap:2px}
      .brssh-toolbar-sep{width:1px;height:14px;background:var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));margin:0 3px}
      .brssh-subbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:6px 8px;margin-bottom:6px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:7px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-subbar input:not([type=file]):not([type=checkbox]){min-height:26px;flex:1 1 110px}
      .brssh-subbar select{min-height:26px}
      .brssh-subbar button{min-height:26px;padding:2px 9px}
      .brssh-results-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px}
      .brssh-results-head p{margin:0}
      .brssh-results-list{display:flex;flex-direction:column;gap:4px;max-height:220px;overflow:auto}
      .brssh-result-item{display:flex;flex-direction:column;gap:2px}
      .brssh-result-item button{justify-content:flex-start;text-align:left;min-height:24px;padding:3px 8px;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .brssh-result-excerpt{display:block;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-left:2px}
      .brssh-tree-list{display:flex;flex-direction:column;gap:1px}
      .brssh .brssh-row{position:relative;display:flex;align-items:center;gap:6px;width:100%;height:28px;padding-block:0;padding-inline-end:8px;border:0;border-radius:5px;background:transparent;text-align:left;white-space:nowrap;user-select:none}
      .brssh .brssh-row[aria-selected=true]{background:var(--dsw-alias-interactive-bg-active)}
      .brssh-row[aria-selected=true]::before{content:'';position:absolute;inset:4px auto 4px 0;width:2px;border-radius:1px;background:var(--dsw-alias-state-business-primary)}
      .brssh-row[aria-expanded]{font:var(--dsw-font-xxs-strong-12)}
      .brssh-label{overflow:hidden;text-overflow:ellipsis;min-width:0}
      .brssh-arrow{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-secondary);flex:none}
      .brssh-arrow svg{display:block;transition:transform 140ms ease}
      .brssh-arrow[data-open=true] svg{transform:rotate(90deg)}
      @media (prefers-reduced-motion:reduce){.brssh-arrow svg{transition:none}}
      .brssh-tree-note p{margin:2px 0 4px;font-size:11px}
      .brssh-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;min-width:0}
      .brssh-editor-id{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;overflow:hidden}
      .brssh-editor-head code{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
      .brssh-editor-meta{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
      .brssh-dirty-pill{display:inline-flex;align-items:center;gap:4px;flex:none;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.4;border:1px solid var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-state-business-primary);white-space:nowrap}
      .brssh-editor{display:flex;flex:1 1 0;min-height:140px;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;font:12px/20px var(--ds-font-family-code,ui-monospace,monospace);background:var(--dsw-alias-bg-layer-1)}
      .brssh-editor pre{box-sizing:border-box;flex:none;align-self:stretch;min-height:0;margin:0;padding:6px 8px 24px;border-right:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l3));color:var(--dsw-alias-label-secondary);user-select:none;text-align:right;white-space:pre;font:inherit;overflow:hidden}
      .brssh-editor textarea{box-sizing:border-box;flex:1;min-width:0;min-height:0;height:auto;align-self:stretch;padding:6px 8px 24px;margin:0;border:0;resize:none;color:inherit;background:transparent;font:inherit;white-space:pre;overflow:auto;scrollbar-width:thin}
      .brssh-editor textarea:focus{outline:none}
      .brssh-stack{overflow:hidden}
      .brssh-child{display:flex;flex:1;min-height:0;min-width:0}
      .brssh-child[hidden]{display:none}
      .brssh-chip{display:inline-flex;align-items:center;max-width:100%;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:6px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
      .brssh-chip[data-active=true]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active)}
      .brssh-chip button{border:0;border-radius:0;background:transparent;min-height:24px;padding:2px 8px}
      .brssh-chip button:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .brssh-chip button:last-child{padding:2px 6px;color:var(--dsw-alias-label-secondary)}
      .brssh .brssh-context{position:fixed;inset:auto;z-index:90;margin:0;min-width:min(176px,calc(100vw - 12px));max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);overflow:auto;overscroll-behavior:contain;padding:4px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;box-shadow:var(--dsw-alias-shadow-layer-2,0 6px 20px rgba(0,0,0,.16))}
      .brssh .brssh-context [role=menuitem]{display:flex;align-items:center;width:100%;min-height:26px;padding:4px 10px;text-align:left;white-space:nowrap;border:0;border-radius:5px;background:transparent}
      .brssh .brssh-context [role=menuitem]:is(:hover,:focus-visible):not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
      .brssh-menu-sep{height:1px;margin:4px 4px;background:var(--dsw-alias-border-l1,var(--dsw-alias-border-l3))}
      .brssh .brssh-danger{color:var(--dsw-alias-state-error-primary)}
      .brssh .brssh-danger-btn{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);font-weight:500}
      .brssh-access{border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;padding:10px 12px;margin-bottom:8px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-access-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
      .brssh .brssh-access-toggle{width:100%;min-height:28px;padding:2px 0;margin:0;border:0;border-radius:6px;background:transparent;text-align:left}
      .brssh .brssh-access-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .brssh-access-title{display:inline-flex;align-items:center;gap:8px;min-width:0}
      .brssh-access-title svg{flex:none;color:var(--dsw-alias-label-secondary)}
      .brssh-access-title[data-open=true] svg{color:var(--dsw-alias-state-business-primary)}
      .brssh-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;line-height:1.45;font-variant-numeric:tabular-nums;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));color:var(--dsw-alias-label-secondary);background:transparent;white-space:nowrap}
      .brssh-badge[data-open=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active)}
      .brssh-access .brssh-btn-sm{min-height:24px;padding:2px 9px;font-size:11px;border-radius:5px;white-space:nowrap}
      .brssh-access-summary{margin:6px 0 0;font-size:11.5px;line-height:1.58}
      .brssh-pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
      .brssh-pill{display:inline-flex;align-items:center;max-width:100%;padding:2px 8px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));background:var(--dsw-alias-interactive-bg-active);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .brssh-access-sec{border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l3));margin-top:10px;padding-top:10px}
      .brssh-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}
      .brssh-sec-title{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
      .brssh-ws-tag{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));background:transparent;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;color:var(--dsw-alias-label-secondary)}
      .brssh-sec-hint{margin:0 0 8px;font-size:11.5px;line-height:1.58;color:var(--dsw-alias-label-secondary)}
      .brssh-checks{display:flex;flex-wrap:wrap;gap:8px;margin:0}
      .brssh-check{box-sizing:border-box;display:inline-flex;align-items:center;gap:7px;max-width:100%;min-height:28px;padding:4px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:6px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;user-select:none;transition:background .12s ease,border-color .12s ease,opacity .12s ease}
      .brssh-check:not([data-disabled=true]):hover{background:var(--dsw-alias-interactive-bg-hover)}
      .brssh-check[data-active=true]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active)}
      .brssh-check[data-disabled=true]{opacity:.55;cursor:not-allowed}
      .brssh-check input[type=checkbox]{flex:none;width:14px;height:14px;min-height:0;margin:0;padding:0;border:0;background:transparent;accent-color:var(--dsw-alias-state-business-primary);cursor:inherit}
      .brssh-host-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11.5px;line-height:1.35}
      .brssh-empty{margin:0;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:6px;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.58}
      .brssh-access-foot{margin-top:8px}
      .brssh-access-foot p{margin:0}
      .brssh-popup{position:fixed;right:20px;bottom:20px;z-index:80;width:min(360px,calc(100vw - 40px));pointer-events:auto;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:12px;padding:14px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-alias-shadow-layer-2,0 8px 24px rgba(0,0,0,.18))}
      .brssh-popup > strong{display:block;margin-bottom:8px;font:var(--dsw-font-xxs-strong-12)}
      .brssh-dot{flex:none;display:inline-block;width:6.5px;height:6.5px;border-radius:999px;background:var(--dsw-alias-label-tertiary,#8b949e)}
      .brssh-dot[data-open=true]{background:#22c55e;box-shadow:0 0 0 2px rgba(34,197,94,.20)}
      .brssh-dot[data-warn=true]{background:#fbbf24;box-shadow:0 0 0 2px rgba(251,191,36,.22)}
      .brssh-dot[data-error=true]{background:#f43f5e;box-shadow:0 0 0 2px rgba(244,63,94,.20)}
      .brssh-compact-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px;padding:3px 8px;margin-bottom:8px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-compact-target{display:inline-flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto;overflow:hidden}
      .brssh-compact-host{flex:none;font:var(--dsw-font-xxs-strong-12);white-space:nowrap}
      .brssh-compact-sep{flex:none;color:var(--dsw-alias-label-secondary)}
      .brssh-compact-root{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;font-size:11px;color:var(--dsw-alias-label-secondary)}
      .brssh-compact-actions{display:inline-flex;align-items:center;gap:4px;flex:none}
      .brssh .brssh-access-pill{min-height:24px;padding:2px 8px;font-size:11.5px;gap:4px}
      .brssh-dirty-dot{display:inline-block;margin-right:4px;color:var(--dsw-alias-state-business-primary,#22c55e);font-weight:700;line-height:1}
      .brssh-steps{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:7px 10px;margin-bottom:8px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .brssh-step{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;line-height:1.45;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3));color:var(--dsw-alias-label-secondary);white-space:nowrap}
      .brssh-step[data-state=active]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-state-business-primary);font-weight:600}
      .brssh-step[data-state=done]{border-color:rgba(34,197,94,.45);background:rgba(34,197,94,.12);color:#22c55e;font-weight:500}
      .brssh-step-sep{color:var(--dsw-alias-label-tertiary,#8b949e);font-size:11px;user-select:none}
    `;
    const pluginCssId = 'dsh-better-ssh';
    const styledDocs = typeof WeakMap === 'function' ? new WeakMap() : null;
    function ensurePluginStyles() {
      if (typeof document === 'undefined' || !document?.head || typeof document.createElement !== 'function' || typeof document.head.appendChild !== 'function') {
        return false;
      }
      const cached = styledDocs?.get(document);
      if (cached && cached.isConnected !== false) {
        return true;
      }
      try {
        const existing = document.head.querySelector?.(`style[data-plugin-css="${pluginCssId}"]`);
        if (existing) {
          if (existing.textContent !== css) existing.textContent = css;
          styledDocs?.set(document, existing);
          return true;
        }
        const el = document.createElement('style');
        el.setAttribute?.('data-plugin-css', pluginCssId);
        el.dataset && (el.dataset.pluginCss = pluginCssId);
        el.textContent = css;
        document.head.appendChild(el);
        styledDocs?.set(document, el);
        return true;
      } catch {
        return false;
      }
    }
    const previewableExt = new Set([
      '.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.html', '.htm', '.pdf',
      '.png', '.jpg', '.jpeg', '.gif', '.webp', '.docx', '.pptx', '.xlsx',
      '.txt', '.text', '.log', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml',
      '.ini', '.cfg', '.conf', '.properties', '.xml', '.ics', '.vcf',
      '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte',
      '.css', '.scss', '.sass', '.less', '.styl',
      '.py', '.pyi', '.rb', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.m', '.mm',
      '.java', '.kt', '.kts', '.scala', '.groovy', '.gradle', '.swift', '.cs', '.fs', '.fsx', '.vb',
      '.php', '.pl', '.pm', '.lua', '.r', '.jl', '.ex', '.exs', '.erl', '.hrl', '.hs', '.lhs',
      '.clj', '.cljs', '.edn', '.dart', '.nim', '.zig', '.v', '.sv', '.vhd', '.vhdl', '.asm', '.s',
      '.sql', '.proto', '.graphql', '.gql', '.tf', '.hcl', '.mk', '.make', '.cmake',
      '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
      '.tex', '.sty', '.cls', '.bib', '.diff', '.patch', '.rst', '.adoc', '.org',
    ]);
    function isPreviewablePath(path) {
      if (typeof path !== 'string') return false;
      const base = basename(path);
      const dot = base.lastIndexOf('.');
      return dot > 0 && previewableExt.has(base.slice(dot).toLowerCase());
    }
    const sessionChoicePrefix = 'dsh-better-ssh:choice:s:';
    const workspaceChoicePrefix = 'dsh-better-ssh:choice:w:';
    function parseStoredChoice(raw) {
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        const candidatePath = parsed?.path ?? parsed?.root;
        if (parsed && validTarget({ alias: parsed.alias, root: parsed.root, path: candidatePath })) {
          return { alias: parsed.alias, root: parsed.root, path: candidatePath };
        }
      } catch { /* ignore invalid persisted choice */ }
      return null;
    }
    function readStoredChoice(sessionId, workspaceKey) {
      if (sessionId && typeof sessionStorage !== 'undefined') {
        try {
          const hit = parseStoredChoice(sessionStorage?.getItem?.(sessionChoicePrefix + sessionId));
          if (hit) return hit;
        } catch { /* ignore restricted storage */ }
      }
      if (workspaceKey && typeof localStorage !== 'undefined') {
        try {
          const hit = parseStoredChoice(localStorage?.getItem?.(workspaceChoicePrefix + workspaceKey));
          if (hit) return { alias: hit.alias, root: hit.root, path: hit.root };
        } catch { /* ignore restricted storage */ }
      }
      return null;
    }
    function writeStoredChoice(sessionId, workspaceKey, target) {
      if (!target || !validTarget({ alias: target.alias, root: target.root, path: target.root })) return;
      const sessionData = JSON.stringify({ alias: target.alias, root: target.root, path: target.path ?? target.root });
      const workspaceData = JSON.stringify({ alias: target.alias, root: target.root });
      if (sessionId && typeof sessionStorage !== 'undefined') {
        try { sessionStorage?.setItem?.(sessionChoicePrefix + sessionId, sessionData); } catch { /* ignore */ }
      }
      if (workspaceKey && typeof localStorage !== 'undefined') {
        try { localStorage?.setItem?.(workspaceChoicePrefix + workspaceKey, workspaceData); } catch { /* ignore */ }
      }
    }
    function isDirectConfigForm(candidate) {
      return Boolean(candidate) && typeof candidate === 'object' && typeof candidate.getSnapshot === 'function' && typeof candidate.get !== 'function';
    }
    function resolveConfigForm(configForms, preferredEntryId) {
      if (isDirectConfigForm(configForms)) return configForms;
      if (!configForms) return undefined;
      const ordered = [];
      const push = candidate => {
        if (candidate && !ordered.includes(candidate)) ordered.push(candidate);
      };
      if (typeof preferredEntryId === 'string' && preferredEntryId) push(configForms.get?.(preferredEntryId));
      push(configForms.get?.('local-dsh-better-ssh'));
      push(configForms.get?.('exp-better-ssh'));
      for (const candidate of configForms.values?.() ?? []) {
        if (candidate?.name === '@local/dsh-better-ssh') push(candidate);
      }
      const writableHit = ordered.find(candidate => {
        if (typeof candidate?.getSnapshot !== 'function') return false;
        try {
          const snap = candidate.getSnapshot();
          return snap?.status === 'ready' && snap?.writable === true;
        } catch { return false; }
      });
      return writableHit ?? ordered[0];
    }
    const btn = (label, click, disabled = false, extra) => h('button', { type: 'button', onClick: click, disabled, ...extra }, label);
    const status = (t, key, alert = false) => key ? h('p', { role: alert ? 'alert' : 'status', className: alert ? 'brssh-error' : 'brssh-muted' }, t(key)) : null;
    const style = () => ensurePluginStyles() ? null : h('style', { 'data-plugin-css': pluginCssId }, css);
    const rowIcon = (service, node, expanded = false) => (node.kind === 'dir'
      ? service.folderIcon?.(node.path, expanded, 14) : service.fileIcon?.(node.path, 14)) ?? icon(14);
    const download = (api, t, target, extra) => h('a', { href: api.url('download', withSession(target)), download: '', className: 'brssh-action', ...extra }, t('download'));

    function placeContextMenu(x, y, width, height, viewportWidth, viewportHeight) {
      const edge = 6;
      return { left: Math.max(edge, Math.min(x, viewportWidth - width - edge)),
        top: Math.max(edge, Math.min(y, viewportHeight - height - edge)) };
    }

    function ContextMenu({ anchor, label, onDismiss, children }) {
      const ref = useRef();
      const items = element => [...element.querySelectorAll('[role="menuitem"]:not(:disabled)')];
      useLayoutEffect(() => {
        const element = ref.current;
        element.style.visibility = 'hidden';
        if (typeof element.showPopover === 'function' && !element.matches(':popover-open')) element.showPopover();
        const { width, height } = element.getBoundingClientRect();
        const { left, top } = placeContextMenu(anchor.x, anchor.y, width, height, document.documentElement.clientWidth, window.innerHeight);
        Object.assign(element.style, { left: left + 'px', top: top + 'px', visibility: 'visible' });
        (items(element)[0] ?? element).focus({ preventScroll: true });
        const outside = event => { if (!element.contains(event.target)) onDismiss(false); };
        const resize = () => onDismiss(false);
        document.addEventListener('pointerdown', outside, true);
        document.addEventListener('scroll', outside, true);
        window.addEventListener('resize', resize);
        return () => {
          document.removeEventListener('pointerdown', outside, true);
          document.removeEventListener('scroll', outside, true);
          window.removeEventListener('resize', resize);
          if (typeof element.hidePopover === 'function' && element.matches(':popover-open')) element.hidePopover();
        };
      }, [anchor]);
      function keyDown(event) {
        const key = event.key;
        if (key === 'Tab' || key === 'Escape') {
          if (key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
          onDismiss(true);
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
          event.preventDefault();
          const options = items(ref.current);
          if (!options.length) return;
          const at = options.indexOf(document.activeElement);
          const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1
            : at < 0 ? (key === 'ArrowDown' ? 0 : options.length - 1)
            : (at + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          options[next].focus();
        }
      }
      return h('div', { className: 'brssh-context', ref, popover: 'manual', role: 'menu', 'aria-label': label,
        tabIndex: -1, onKeyDown: keyDown, onContextMenu: event => event.preventDefault() }, children);
    }

    function targetDetails(t, target) {
      return h('dl', { className: 'brssh-dl' }, h('dt', null, t('linkHost')), h('dd', null, h('strong', null, target.alias)),
        h('dt', null, t('linkPath')), h('dd', null, h('code', null, target.path)));
    }

    function directoryTrail(root, path) {
      if (!inRoot(root, path)) fail('invalid');
      const trail = [path];
      while (trail[0] !== root) trail.unshift(parent(trail[0]));
      return trail;
    }

    function listedEntries(alias, dir, entries) {
      return entries.filter(entry => validName(entry?.name) && codec.locator(alias, childPath(dir, entry.name)))
        .map(entry => ({ ...entry, path: childPath(dir, entry.name) }))
        .sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
    }

    function visibleTree(root, lists, expanded, trail) {
      const rows = [];
      function visit(node, depth) {
        rows.push({ ...node, depth });
        if (node.kind !== 'dir' || !expanded.has(node.path)) return;
        const { entries = [] } = lists[node.path] ?? {};
        for (const child of entries) visit(child, depth + 1);
        // A confirmed directory can be out of the server's truncated listing.
        const known = trail[trail.indexOf(node.path) + 1];
        if (trail.includes(node.path) && known && !entries.some(child => child.path === known)) {
          visit({ path: known, name: basename(known), kind: 'dir' }, depth + 1);
        }
      }
      visit({ path: root, name: basename(root), kind: 'dir' }, 0);
      return rows;
    }

    function VirtualTreeList({ tree, t, renderNode }) {
      const scrollRaf = useRef(0);
      const [view, setView] = useState({ scrollTop: 0, height: 480 });
      useEffect(() => () => {
        if (scrollRaf.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(scrollRaf.current);
        }
      }, []);
      const onScroll = event => {
        const el = event.currentTarget;
        if (scrollRaf.current) return;
        const flush = () => {
          scrollRaf.current = 0;
          const top = el.scrollTop;
          const height = el.clientHeight || 480;
          setView(prev => (Math.abs(prev.scrollTop - top) < 20 && prev.height === height ? prev : { scrollTop: top, height }));
        };
        scrollRaf.current = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : (flush(), 0);
      };
      const rowPx = 26;
      const overscan = 16;
      const start = Math.max(0, Math.floor(view.scrollTop / rowPx) - overscan);
      const end = Math.min(tree.length, start + Math.ceil(view.height / rowPx) + overscan * 2);
      const nodes = [];
      if (start > 0) nodes.push(h('div', { key: '__vtop__', 'aria-hidden': true, style: { height: `${start * rowPx}px` } }));
      for (let index = start; index < end; index++) nodes.push(renderNode(tree[index], index));
      if (end < tree.length) nodes.push(h('div', { key: '__vbot__', 'aria-hidden': true, style: { height: `${(tree.length - end) * rowPx}px` } }));
      return h('div', { className: 'brssh-tree-list', role: 'tree', 'aria-label': t('title'), onScroll }, nodes);
    }

    function RemoteTree({ runtime, service, t, config, scope, visible, location, onLocation, onClearTrail, onPreview }) {
      const { api, trash } = runtime;
      const { alias, root } = location;
      const trail = useMemo(() => directoryTrail(root, location.path), [root, location.path]);
      const target = path => ({ sessionId: scope.sessionId, alias, root, path });
      const undoKey = draftKey(scope.sessionId, target(root));
      const [expanded, setExpanded] = useState(() => new Set(trail));
      const expandedRef = useRef(expanded);
      expandedRef.current = expanded;
      function setExpandedSync(updater) {
        const next = updater(expandedRef.current);
        expandedRef.current = next;
        setExpanded(next);
      }
      const [lists, setLists] = useState({});
      const [selected, setSelected] = useState(location.path);
      const [menu, setMenu] = useState(null);
      const [action, setAction] = useState(null);
      const [name, setName] = useState('');
      const [known, setKnown] = useState('');
      const [query, setQuery] = useState('');
      const [mode, setMode] = useState('name');
      const [search, setSearch] = useState(null);
      const [feedback, setFeedback] = useState(null);
      const [busy, setBusy] = useState(false);
      const [locateOpen, setLocateOpen] = useState(false);
      const [searchOpen, setSearchOpen] = useState(false);
      const life = useRef();
      const listing = useRef(new Map());
      const searching = useRef();
      const actionLock = useRef(false);
      const rows = useRef(new Map());
      const rowRefs = useRef(new Map());
      const fileInput = useRef();
      const actionFocus = useRef();
      const focusRequest = useRef(null);
      const tree = useMemo(() => visibleTree(root, lists, expanded, trail), [root, lists, expanded, trail]);
      const entry = tree.find(row => row.path === selected) ?? tree[0];
      const currentDir = entry.kind === 'dir' ? entry.path : parent(entry.path);
      const undo = trash.get(undoKey)?.at(-1);

      function refForRow(path) {
        let cb = rowRefs.current.get(path);
        if (!cb) {
          cb = el => {
            if (el) {
              rows.current.set(path, el);
            } else {
              rows.current.delete(path);
              rowRefs.current.delete(path);
            }
          };
          rowRefs.current.set(path, cb);
        }
        return cb;
      }

      useEffect(() => {
        const controller = life.current = new AbortController();
        return () => {
          controller.abort();
          for (const request of listing.current.values()) request.abort();
          listing.current.clear();
          searching.current?.abort();
          rows.current.clear();
          rowRefs.current.clear();
        };
      }, []);

      function load(dir, refresh = false) {
        if (listing.current.has(dir) && !refresh) return;
        listing.current.get(dir)?.abort();
        const current = new AbortController();
        listing.current.set(dir, current);
        setLists(prev => ({ ...prev, [dir]: { ...prev[dir], loading: true, error: null } }));
        const complete = (result, error) => {
          if (current.signal.aborted) return;
          listing.current.delete(dir);
          setLists(prev => ({ ...prev, [dir]: error ? { ...prev[dir], loading: false, error } : { ...result, loading: false } }));
        };
        void api.op('list', target(dir), null, current.signal).then(result => {
          complete({ entries: listedEntries(alias, dir, result.entries), truncated: result.truncated });
        }).catch(error => complete(null, errorKey(error)));
      }

      useEffect(() => {
        if (location.located) focusRequest.current = location.path;
        setSelected(location.path);
        setExpandedSync(prev => new Set([...prev, ...trail]));
        for (const dir of trail) if (!lists[dir]) load(dir);
      }, [location, trail]);
      useEffect(() => {
        const row = rows.current.get(focusRequest.current);
        if (row && focusRequest.current === entry.path) { row.focus(); focusRequest.current = null; }
      }, [entry.path, tree]);
      useEffect(() => { if (action) actionFocus.current?.focus(); }, [action]);
      useEffect(() => { if (visible === false) setMenu(null); }, [visible]);

      function focus(path) {
        setSelected(path);
        const row = rows.current.get(path);
        if (row) row.focus();
        else focusRequest.current = path;
      }
      function toggle(node, explicitOpen) {
        const open = explicitOpen ?? !expandedRef.current.has(node.path);
        setExpandedSync(prev => {
          const next = new Set(prev);
          if (open) next.add(node.path);
          else next.delete(node.path);
          return next;
        });
        if (open && (!lists[node.path] || lists[node.path].error)) load(node.path);
      }
      function open(node) {
        if (node.kind === 'dir') toggle(node);
        if (node.kind === 'file') return run(signal => onPreview(scoped(target(node.path)), signal));
      }
      function editRemote(node) {
        dismissMenu();
        try { runtime.openEditor(scope, scoped(target(node.path))); }
        catch (error) { setFeedback(errorKey(error)); }
      }
      function cancelSearch(clear = false) {
        searching.current?.abort();
        searching.current = undefined;
        setSearch(clear ? null : { cancelled: true });
      }
      async function find(event) {
        event.preventDefault();
        if (!query.trim()) return;
        searching.current?.abort();
        const current = searching.current = new AbortController();
        setSearch({ busy: true });
        try {
          const result = await api.op('search', target(root), { query, searchMode: mode }, current.signal);
          if (!current.signal.aborted) setSearch(result);
        } catch (error) {
          if (!current.signal.aborted) setSearch({ error: errorKey(error) });
        } finally { if (searching.current === current) searching.current = undefined; }
      }
      function begin(type, node = entry) {
        if (actionLock.current) return;
        setMenu(null);
        setFeedback(null);
        setAction({ type, node });
        setName(type === 'move' ? node.path : type === 'rename' ? basename(node.path) : '');
      }
      function closeAction() { setAction(null); focus(entry.path); }
      function confirmPath(path, mutation = false) {
        if (!validTarget(target(path)) || (mutation && path === root)) fail('invalid');
        return path;
      }
      async function run(work, success) {
        if (actionLock.current || !life.current || life.current.signal.aborted) return;
        const signal = life.current.signal;
        actionLock.current = true;
        setBusy(true);
        setFeedback(null);
        try {
          await work(signal);
          if (!signal.aborted && success) setFeedback(success);
        } catch (error) { if (!signal.aborted) setFeedback(errorKey(error)); }
        finally {
          actionLock.current = false;
          if (!signal.aborted) setBusy(false);
        }
      }
      async function locate(path, line) {
        await run(async signal => {
          confirmPath(path);
          const result = await api.resolve({ sessionId: scope.sessionId, alias, path }, config, signal);
          if (signal.aborted) return;
          if (result.kind === 'dir') {
            cancelSearch(true);
            onLocation(result);
          } else runtime.openEditor(scope, scoped(result), line);
        });
      }
      async function mutate(event) {
        event.preventDefault();
        if (!action) return;
        const { type, node } = action;
        await run(async signal => {
          if (type === 'file' || type === 'dir') {
            if (!validName(name)) fail('invalid');
            const path = confirmPath(childPath(node.path, name), true);
            await api.mutate('create', target(path), { kind: type }, signal);
            if (signal.aborted) return;
            toggle(node, true);
            load(node.path, true);
            focus(path);
          } else {
            const path = confirmPath(node.path, true);
            const destination = type === 'rename' ? renameDestination(target(path), name)
              : type === 'move' ? confirmPath(name, true) : undefined;
            if (type === 'rename' && destination === path) { closeAction(); return; }
            if (destination === path || (destination && node.kind === 'dir' && inRoot(path, destination))) fail('invalid');
            if (type === 'deletePermanent' && (node.kind !== 'file' || !node.version)) fail('conflict');
            const expectedVersion = node.version ?? (await api.op('stat', target(path), null, signal)).version;
            if (expectedVersion === undefined || expectedVersion === null) fail('conflict');
            aborted(signal);
            const result = await api.mutate(type === 'rename' ? 'move' : type, target(path), { ...(destination ? { destination } : {}), expectedVersion }, signal);
            if (signal.aborted) return;
            if (type === 'trash') trash.set(undoKey, [...(trash.get(undoKey) ?? []), { path, trashId: result.trashId }]);
            onClearTrail(path);
            // Stale descendants must not reappear if the same name is created or restored.
            for (const [dir, pending] of listing.current) if (inRoot(path, dir)) { pending.abort(); listing.current.delete(dir); }
            setLists(prev => Object.fromEntries(Object.entries(prev).filter(([dir]) => !inRoot(path, dir))));
            setExpandedSync(prev => new Set([...prev].filter(dir => !inRoot(path, dir))));
            load(parent(path), true);
            if (destination && parent(destination) !== parent(path)) load(parent(destination), true);
            focus(destination && parent(destination) === parent(path) ? destination : parent(path));
          }
          setAction(null);
          cancelSearch(true);
        }, type === 'trash' ? 'trashed' : type === 'deletePermanent' ? 'permanentlyDeleted' : 'changed');
      }
      function restore() {
        if (!undo) return;
        void run(async signal => {
          await api.mutate('restore', target(undo.path), { trashId: undo.trashId }, signal);
          if (signal.aborted) return;
          const remaining = trash.get(undoKey).slice(0, -1);
          if (remaining.length) trash.set(undoKey, remaining);
          else trash.delete(undoKey);
          load(parent(undo.path), true);
          if (expanded.has(parent(undo.path))) focus(undo.path);
        }, 'restored');
      }
      function upload(event) {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        void run(async signal => {
          if (!validName(file.name)) fail('invalid');
          const path = confirmPath(childPath(currentDir, file.name), true);
          await api.upload(target(path), file, signal);
          if (signal.aborted) return;
          toggle({ path: currentDir, kind: 'dir' }, true);
          load(currentDir, true);
          focus(path);
        }, 'uploaded');
      }

      function context(node, point) {
        const row = rows.current.get(node.path);
        const bounds = row?.getBoundingClientRect();
        setSelected(node.path);
        setMenu({ node, x: point?.clientX ?? bounds?.left ?? 0, y: point?.clientY ?? bounds?.bottom ?? 0 });
      }
      function dismissMenu(restoreFocus = true) {
        setMenu(null);
        if (restoreFocus && menu) focus(menu.node.path);
      }
      function copyPath(node, relative) {
        const writing = copyTargetPath(target(node.path), relative);
        dismissMenu();
        void writing.then(() => setFeedback('pathCopied'), () => setFeedback('error_clipboard'));
      }
      function keyDown(event, node, index) {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const key = event.key;
        if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
          focus(tree[key === 'Home' ? 0 : key === 'End' ? tree.length - 1 : index + (key === 'ArrowDown' ? 1 : -1)]?.path ?? node.path);
        } else if (key === 'ArrowRight' && node.kind === 'dir') {
          if (!expanded.has(node.path)) toggle(node, true);
          else if (tree[index + 1]?.depth === node.depth + 1) focus(tree[index + 1].path);
        } else if (key === 'ArrowLeft') {
          if (node.kind === 'dir' && expanded.has(node.path)) toggle(node, false);
          else if (node.path !== root) focus(parent(node.path));
        } else if (key === 'Enter') open(node);
        else if (key === 'F2' && node.path !== root && node.kind !== 'other') begin('rename', node);
        else if (key === 'Delete' && node.path !== root && node.kind !== 'other') begin('trash', node);
        else if (key === 'ContextMenu' || (key === 'F10' && event.shiftKey)) context(node);
        else return;
        event.preventDefault();
      }

      const permanent = action?.type === 'deletePermanent';
      const removing = permanent || action?.type === 'trash';
      const menuNode = menu?.node;
      const menuItem = { role: 'menuitem', tabIndex: -1 };
      const menuAction = (key, invoke, disabled, extra) => btn(t(key), invoke, disabled, { ...menuItem, ...extra });
      const iconBtn = (labelKey, svg, click, disabled = false, extra) => h('button', {
        type: 'button', className: 'brssh-icon-btn', title: t(labelKey), 'aria-label': t(labelKey),
        onClick: click, disabled, ...extra,
      }, svg);
      const showSearch = searchOpen || Boolean(search);
      return h('section', { className: 'brssh-tree-panel', 'aria-label': t('title') },
        h('div', { className: 'brssh-toolbar', role: 'toolbar', 'aria-label': t('title') },
          h('div', { className: 'brssh-toolbar-group' },
            iconBtn('refresh', refreshIcon(), () => load(currentDir, true)),
            iconBtn('newFile', newFileIcon(), () => begin('file', { path: currentDir, kind: 'dir' }), busy),
            iconBtn('newFolder', newFolderIcon(), () => begin('dir', { path: currentDir, kind: 'dir' }), busy),
            iconBtn('upload', uploadIcon(), () => fileInput.current?.click(), busy),
            h('input', { type: 'file', hidden: true, ref: fileInput, onChange: upload }),
            undo ? iconBtn('undo', undoIcon(), restore, busy, { title: t('undo') + ': ' + undo.path }) : null),
          h('div', { className: 'brssh-toolbar-group' },
            h('span', { className: 'brssh-toolbar-sep', 'aria-hidden': true }),
            iconBtn('locate', locateIcon(), () => setLocateOpen(prev => !prev), false, { 'aria-pressed': locateOpen }),
            iconBtn('searchRoot', searchIcon(), () => {
              if (showSearch && !search?.busy) { setSearchOpen(false); cancelSearch(true); }
              else setSearchOpen(prev => !prev);
            }, false, { 'aria-pressed': showSearch }))),
        locateOpen ? h('form', {
          className: 'brssh-subbar',
          onSubmit: event => { event.preventDefault(); void locate(known); },
          onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); setLocateOpen(false); } },
        },
        h('input', { autoFocus: true, value: known, onChange: event => setKnown(event.target.value), placeholder: t('absolutePath'), 'aria-label': t('absolutePath') }),
        h('button', { className: 'brssh-primary', disabled: !known || busy }, t('locate'))) : null,
        showSearch ? h('form', {
          className: 'brssh-subbar',
          onSubmit: find,
          onKeyDown: event => { if (event.key === 'Escape' && !search?.busy) { event.preventDefault(); setSearchOpen(false); cancelSearch(true); } },
        },
        h('input', { autoFocus: !search, type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: t('searchRoot'), 'aria-label': t('searchRoot') }),
        h('select', { value: mode, 'aria-label': t('searchMode'), onChange: event => setMode(event.target.value) },
          h('option', { value: 'name' }, t('byName')), h('option', { value: 'content' }, t('byContent'))),
        h('button', { className: 'brssh-primary', disabled: !query.trim() || search?.busy }, t('search')),
        search ? btn(t(search.busy ? 'cancel' : 'closeResults'), () => { if (!search.busy) setSearchOpen(false); cancelSearch(!search.busy); }) : null) : null,
        search ? h('section', { className: 'brssh-box', 'aria-label': t('results') },
          h('div', { className: 'brssh-results-head' },
            status(t, search.error ?? (search.busy ? 'searching' : search.cancelled ? 'error_cancelled' : !search.results?.length ? 'noResults' : 'results'), Boolean(search.error)),
            btn(t(search.busy ? 'cancel' : 'closeResults'), () => { if (!search.busy) setSearchOpen(false); cancelSearch(!search.busy); }, false, { className: 'brssh-btn-sm' })),
          status(t, search.truncated ? 'truncated' : null),
          search.results?.length ? h('div', { className: 'brssh-results-list' },
            search.results.filter(hit => validTarget(target(hit.path))).map((hit, index) => h('div', { key: index, className: 'brssh-result-item' },
              btn(hit.path + (hit.line ? ':' + hit.line : ''), () => void locate(hit.path, hit.line), busy, { title: hit.path }),
              hit.excerpt ? h('span', { className: 'brssh-muted brssh-result-excerpt' }, hit.excerpt) : null))) : null) : null,
        action ? h('form', { className: 'brssh-box', onSubmit: mutate, onKeyDown: event => {
          if (event.key === 'Escape' && !busy) { event.preventDefault(); closeAction(); }
        } },
        h('p', null, t(permanent ? 'permanentConfirm' : removing ? 'trashConfirm' : action.type === 'rename' ? 'renameInfo' : action.type === 'move' ? 'moveInfo' : action.type === 'dir' ? 'newFolder' : 'newFile')),
        h('p', null, h('code', null, action.node.path)),
        removing ? null : h('input', { ref: actionFocus, value: name, disabled: busy, required: true,
          'aria-label': t(action.type === 'move' ? 'absolutePath' : 'name'),
          onFocus: action.type === 'rename' ? event => event.currentTarget.select() : undefined,
          onChange: event => setName(event.target.value) }),
        h('div', { className: 'brssh-bar' }, btn(t('cancel'), closeAction, busy, removing ? { ref: actionFocus } : undefined),
          h('button', { disabled: busy, className: permanent ? 'brssh-danger brssh-danger-btn' : removing ? 'brssh-danger-btn' : 'brssh-primary' }, t(permanent ? 'deletePermanent' : 'confirm')))) : null,
        status(t, busy ? 'working' : feedback, !busy && Boolean(feedback?.startsWith('error_'))),
        menu && visible !== false ? h(ContextMenu, { anchor: menu, label: t('actions') + ': ' + menuNode.path, onDismiss: dismissMenu },
          menuNode.kind !== 'other' ? menuAction(menuNode.kind === 'dir' ? (expanded.has(menuNode.path) ? 'collapse' : 'expand') : 'previewFile',
            () => { dismissMenu(); void open(menuNode); }, menuNode.kind === 'file' && busy) : null,
          menuNode.kind === 'file' ? menuAction('editRemoteFile', () => editRemote(menuNode), busy) : null,
          menuNode.kind === 'dir' ? menuAction('refresh', () => { dismissMenu(); load(menuNode.path, true); }) : null,
          menuNode.kind === 'file' ? download(api, t, target(menuNode.path), { ...menuItem, onClick: () => dismissMenu() }) : null,
          menuNode.kind !== 'other' ? h(React.Fragment, null,
            h('div', { className: 'brssh-menu-sep', role: 'separator' }),
            menuAction('copyRelative', () => copyPath(menuNode, true), false, { title: t('copyRelativeHint') }),
            menuAction('copyAbsolute', () => copyPath(menuNode, false))) : null,
          menuNode.path !== root && menuNode.kind !== 'other' ? h(React.Fragment, null,
            h('div', { className: 'brssh-menu-sep', role: 'separator' }),
            menuAction('rename', () => begin('rename', menuNode), busy, { title: t('rename') + ' (F2)' }),
            menuAction('move', () => begin('move', menuNode), busy), menuAction('trash', () => begin('trash', menuNode), busy),
            menuNode.kind === 'file' ? menuAction('deletePermanent', () => begin('deletePermanent', menuNode), busy || !menuNode.version, { className: 'brssh-danger' }) : null) : null,
          menuNode.kind === 'other' ? menuAction('closeActions', () => dismissMenu()) : null) : null,
        (() => {
          const renderNode = (node, index) => {
            const dir = node.kind === 'dir';
            const opened = dir && expanded.has(node.path);
            const branch = opened ? lists[node.path] : undefined;
            return h(React.Fragment, { key: node.path },
              h('button', { type: 'button', role: 'treeitem', className: 'brssh-row', title: node.path,
                style: { paddingInlineStart: `min(${8 + node.depth * 14}px, 55%)` },
                'aria-level': node.depth + 1, 'aria-selected': entry.path === node.path,
                'aria-expanded': dir ? opened : undefined, tabIndex: entry.path === node.path ? 0 : -1,
                ref: refForRow(node.path),
                onClick: event => {
                  setMenu(null);
                  focus(node.path);
                  if (dir) toggle(node);
                  else if ((event?.detail ?? 1) <= 1 && isPreviewablePath(node.path)) void open(node);
                },
                onDoubleClick: () => { if (!dir) void open(node); },
                onFocus: () => setSelected(node.path),
                'aria-haspopup': 'menu',
                onContextMenu: event => { event.preventDefault(); context(node, event); }, onKeyDown: event => keyDown(event, node, index) },
              h('span', { className: 'brssh-arrow', 'aria-hidden': true, 'data-open': opened || undefined }, dir ? chevronIcon(12) : null),
              rowIcon(service, node, opened), h('span', { className: 'brssh-label' }, node.name)),
              branch ? h('div', { className: 'brssh-tree-note', role: 'none', style: { paddingInlineStart: `min(${8 + (node.depth + 1) * 14}px, 55%)` } },
                status(t, branch.loading ? 'loading' : branch.error ?? (branch.truncated ? 'truncated' : !branch.entries?.length ? 'emptyDir' : null), Boolean(branch.error))) : null);
          };
          if (tree.length > 150) return h(VirtualTreeList, { tree, t, renderNode });
          return h('div', { className: 'brssh-tree-list', role: 'tree', 'aria-label': t('title') }, tree.map(renderNode));
        })());
    }

    const normalized = text => text.replace(/\r\n?/g, '\n');
    const detectEol = raw => (typeof raw === 'string' && raw.includes('\r\n') ? '\r\n' : '\n');
    const restoreEol = (text, eol) => (eol === '\r\n' && !text.includes('\r') ? text.replaceAll('\n', '\r\n') : text);

    // Zero-allocation O(N) UTF-8 byte counter matching TextEncoder().encode(str).length.
    // When `eol === '\r\n'` and `str` is LF-normalized, each `\n` accounts for 2 bytes (`\r\n`).
    function utf8ByteLength(str, eol) {
      const crlf = eol === '\r\n';
      let bytes = 0;
      const len = str.length;
      for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code < 0x80) {
          bytes += crlf && code === 0x0a ? 2 : 1;
        } else if (code < 0x800) {
          bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
          if (i + 1 < len) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
              bytes += 4;
              i++;
              continue;
            }
          }
          bytes += 3;
        } else {
          bytes += 3;
        }
      }
      return bytes;
    }
    const byteLength = utf8ByteLength;

    const MAX_DRAFT_ENTRIES = 16;
    const MAX_DRAFT_BYTES = 8 * 1024 * 1024;
    function draftEntryBytes(item) {
      if (!item || typeof item !== 'object') return 0;
      const text = item.doc?.text ?? '';
      const eol = item.doc?.eol;
      if (item._cachedText === text && item._cachedEol === eol && typeof item._cachedBytes === 'number') {
        return item._cachedBytes;
      }
      const bytes = utf8ByteLength(text, eol);
      item._cachedText = text;
      item._cachedEol = eol;
      item._cachedBytes = bytes;
      return bytes;
    }
    function putDraft(drafts, key, entry) {
      draftEntryBytes(entry);
      drafts.delete(key);
      drafts.set(key, entry);
      if (drafts.size <= 1) return;
      let totalBytes = 0;
      for (const item of drafts.values()) {
        totalBytes += draftEntryBytes(item);
      }
      if (drafts.size <= MAX_DRAFT_ENTRIES && totalBytes <= MAX_DRAFT_BYTES) return;
      for (const candidate of drafts.keys()) {
        if (drafts.size <= MAX_DRAFT_ENTRIES && totalBytes <= MAX_DRAFT_BYTES) break;
        if (candidate === key) continue;
        const removed = drafts.get(candidate);
        totalBytes -= draftEntryBytes(removed);
        drafts.delete(candidate);
      }
    }

    // A textarea exposes LF only. Preserve the original endings outside the edited range.
    function keepEndings(raw, next) {
      if (!raw.includes('\r')) return next;
      const old = normalized(raw);
      if (old === next) return raw;
      let left = 0, right = 0;
      while (left < old.length && left < next.length && old[left] === next[left]) left++;
      while (right < old.length - left && right < next.length - left && old.at(-1 - right) === next.at(-1 - right)) right++;
      let rawLeft = left, rawRight = old.length - right;
      let skipped = 0;
      for (const match of raw.matchAll(/\r\n/g)) {
        const here = match.index - skipped++;
        if (here < left) rawLeft++;
        if (here < old.length - right) rawRight++;
      }
      const newline = raw.match(/\r\n?|\n/)?.[0] ?? '\n';
      return raw.slice(0, rawLeft) + next.slice(left, next.length - right).replaceAll('\n', newline) + raw.slice(rawRight);
    }

    async function readPage(api, target, offset, expectedVersion, signal) {
      const page = await api.op('read', target, { offset, expectedVersion }, signal);
      if (page.version !== expectedVersion) fail('conflict');
      if (typeof page.text !== 'string' || page.offset !== offset || !Number.isSafeInteger(page.size) ||
          !Number.isSafeInteger(page.nextOffset) || typeof page.eof !== 'boolean' || page.size < 0 ||
          page.nextOffset < offset || page.nextOffset > page.size || (!page.eof && page.nextOffset === offset) ||
          (page.eof && page.nextOffset !== page.size)) fail('unavailable');
      return page;
    }

    async function saveDraft(api, drafts, key, target, doc, signal) {
      const payload = restoreEol(doc.text, doc.eol);
      const size = utf8ByteLength(payload);
      if (size > editLimit) fail('too_large');
      const result = await api.mutate('save', target, { text: payload, expectedVersion: doc.version }, signal);
      aborted(signal);
      // Only an atomic save result can supply the next safe compare-and-swap version.
      if (result.version == null) fail('unknown_outcome');
      drafts.delete(key);
      return { ...doc, version: result.version, size };
    }

    function lineAtOffset(text, offset) {
      let line = 0;
      const end = Math.min(text.length, Math.max(0, offset));
      for (let p = text.indexOf('\n'); p >= 0 && p < end; p = text.indexOf('\n', p + 1)) line++;
      return line;
    }

    function measureEditorMetrics(areaEl, gutterEl, lineCount) {
      let lineHeight = 20;
      let paddingTop = 6;
      let paddingBottom = 24;
      let charWidth = 7.2;
      if (areaEl && typeof getComputedStyle === 'function') {
        try {
          const style = getComputedStyle(areaEl);
          const parsedLh = Number.parseFloat(style?.lineHeight);
          if (Number.isFinite(parsedLh) && parsedLh > 0) lineHeight = parsedLh;
          const parsedPt = Number.parseFloat(style?.paddingTop);
          if (Number.isFinite(parsedPt) && parsedPt >= 0) paddingTop = parsedPt;
          const parsedPb = Number.parseFloat(style?.paddingBottom);
          if (Number.isFinite(parsedPb) && parsedPb >= 0) paddingBottom = parsedPb;
          const parsedFs = Number.parseFloat(style?.fontSize);
          if (Number.isFinite(parsedFs) && parsedFs > 0) charWidth = parsedFs * 0.6;
        } catch { /* fallback in non-DOM test environments */ }
      }
      if (gutterEl && Number.isSafeInteger(lineCount) && lineCount > 0) {
        const contentHeight = (gutterEl.scrollHeight || 0) - paddingTop - paddingBottom;
        if (contentHeight > 0) {
          const measured = contentHeight / lineCount;
          if (Number.isFinite(measured) && measured >= 8 && measured <= 80) lineHeight = measured;
        }
      }
      return { lineHeight, paddingTop, paddingBottom, charWidth };
    }

    function scrollEditorTo(areaEl, gutterEl, viewportEl, row, col = 0, lineCount = 1) {
      const scroller = areaEl ?? viewportEl;
      if (!scroller) return null;
      const { lineHeight, paddingTop, charWidth } = measureEditorMetrics(areaEl, gutterEl, lineCount);
      const clientHeight = scroller.clientHeight || 0;
      const clientWidth = scroller.clientWidth || 0;
      const contextOffset = clientHeight > lineHeight * 2 ? (clientHeight - lineHeight) * 0.25 : 0;
      const top = Math.max(0, Math.round(paddingTop + Math.max(0, row) * lineHeight - contextOffset));
      let left = 0;
      if (col > 0 && clientWidth > 0) {
        const colPx = col * charWidth;
        if (colPx > clientWidth - 64) left = Math.max(0, Math.round(colPx - clientWidth * 0.4));
      } else if (col > 80 && clientWidth === 0) {
        left = Math.max(0, Math.round((col - 40) * charWidth));
      }
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo(left, top);
      else { scroller.scrollTop = top; scroller.scrollLeft = left; }
      if (gutterEl) gutterEl.scrollTop = scroller.scrollTop ?? top;
      return { top, left, lineHeight };
    }

    function TextEditor({ runtime, t, scope, target, landing }) {
      const { api, drafts } = runtime;
      const scopedTarget = useMemo(() => ({ ...target, sessionId: scope.sessionId }), [scope.sessionId, target]);
      const key = draftKey(scope.sessionId, target);
      const [doc, setDoc] = useState(() => drafts.get(key)?.doc ?? null);
      const [dirty, setDirty] = useState(() => drafts.has(key));
      const [failure, setFailure] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(true);
      const [reload, setReload] = useState(false);
      const [query, setQuery] = useState('');
      const [match, setMatch] = useState(null);
      const [activeLine, setActiveLine] = useState(1);
      const life = useRef();
      const lock = useRef(false);
      const area = useRef();
      const gutterRef = useRef();
      const viewport = useRef();
      const findInput = useRef();
      const nextFrom = useRef(0);
      const usedLanding = useRef(null);
      const selectRaf = useRef(null);
      const pendingCaretEl = useRef(null);
      const activeLineRef = useRef(activeLine);
      activeLineRef.current = activeLine;
      const baseLine = doc?.line ?? 1;
      const text = useMemo(() => {
        const raw = doc?.text ?? '';
        return raw.includes('\r') ? normalized(raw) : raw;
      }, [doc?.text]);
      const latestTextRef = useRef(text);
      latestTextRef.current = text;
      const latestBaseLineRef = useRef(baseLine);
      latestBaseLineRef.current = baseLine;
      const lines = useMemo(() => {
        let count = 1;
        for (let p = text.indexOf('\n'); p >= 0; p = text.indexOf('\n', p + 1)) count++;
        return count;
      }, [text]);
      const gutter = useMemo(() => {
        const nums = new Array(lines);
        for (let i = 0; i < lines; i++) nums[i] = baseLine + i;
        return nums.join('\n');
      }, [lines, baseLine]);
      const editable = Boolean(doc?.eof && !doc.large);
      const conflict = failure === 'error_conflict';

      async function work(fn) {
        if (lock.current || !life.current || life.current.signal.aborted) return;
        const signal = life.current.signal;
        lock.current = true;
        setBusy(true);
        setNotice(null);
        try { await fn(signal); }
        catch (error) { if (!signal.aborted) setFailure(errorKey(error)); }
        finally { if (life.current.signal === signal) lock.current = false; if (!signal.aborted) setBusy(false); }
      }
      function load(discard = false) {
        return work(async signal => {
          const stat = await api.op('stat', scopedTarget, null, signal);
          if (signal.aborted) return;
          if (stat.kind !== 'file') fail('unsupported');
          if (stat.version == null) fail('unavailable');
          const draft = discard ? null : drafts.get(key);
          if (draft) {
            if (stat.version !== draft.doc.version) fail('conflict');
            setFailure(null);
            return;
          }
          const page = await readPage(api, scopedTarget, 0, stat.version, signal);
          if (signal.aborted) return;
          const hadDraft = drafts.delete(key);
          setDirty(false);
          if (hadDraft) runtime.touchDrafts?.();
          setFailure(null);
          const eol = detectEol(page.text);
          const lfText = page.text.includes('\r') ? normalized(page.text) : page.text;
          setDoc({ ...page, text: lfText, eol, large: page.size > editLimit, line: 1 });
          setReload(false);
          setMatch(null);
          activeLineRef.current = 1;
          setActiveLine(1);
          nextFrom.current = 0;
          if (area.current) area.current.scrollTo?.(0, 0);
          else viewport.current?.scrollTo?.(0, 0);
          if (gutterRef.current) gutterRef.current.scrollTop = 0;
        });
      }
      useEffect(() => {
        const controller = life.current = new AbortController();
        void load();
        return () => {
          controller.abort();
          lock.current = false;
          if (selectRaf.current !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(selectRaf.current);
            selectRaf.current = null;
          }
          pendingCaretEl.current = null;
        };
      }, []);

      function nextPage() {
        void work(async signal => {
          const page = await readPage(api, scopedTarget, doc.nextOffset, doc.version, signal);
          if (signal.aborted) return;
          if (page.size !== doc.size) fail('conflict');
          const nextBaseLine = doc.large ? doc.line + lines - 1 : 1;
          const eol = doc.eol ?? detectEol(page.text);
          const pageText = page.text.includes('\r') ? normalized(page.text) : page.text;
          setDoc({ ...page, eol, large: doc.large, line: nextBaseLine,
            text: doc.large ? pageText : text + pageText });
          setFailure(null);
          setMatch(null);
          nextFrom.current = 0;
          if (doc.large) {
            activeLineRef.current = nextBaseLine;
            setActiveLine(nextBaseLine);
            if (area.current) area.current.scrollTo?.(0, 0);
            else viewport.current?.scrollTo?.(0, 0);
            if (gutterRef.current) gutterRef.current.scrollTop = 0;
          }
        });
      }
      function edit(next) {
        if (!editable || lock.current) return;
        const lfNext = next.includes('\r') ? normalized(next) : next;
        const eol = doc.eol ?? detectEol(doc.text);
        if (utf8ByteLength(lfNext, eol) > editLimit) { setNotice('error_too_large'); return; }
        const updated = { ...doc, text: lfNext, eol };
        const wasDirty = drafts.has(key);
        putDraft(drafts, key, { doc: updated });
        setDoc(updated);
        setDirty(true);
        if (!wasDirty) runtime.touchDrafts?.();
        setNotice(null);
        setMatch(null);
        nextFrom.current = 0;
      }
      function save() {
        if (!dirty || !editable || conflict) return;
        void work(async signal => {
          const updated = await saveDraft(api, drafts, key, scopedTarget, doc, signal);
          if (signal.aborted) return;
          setDoc(updated);
          setDirty(false);
          runtime.touchDrafts?.();
          setFailure(null);
          setNotice('saved');
        });
      }
      useEffect(() => {
        if (!doc || !landing || usedLanding.current === landing) return;
        const row = landing.line - doc.line;
        if (row < 0 || row >= lines) return;
        let start = 0;
        for (let i = 0; i < row; i++) start = text.indexOf('\n', start) + 1;
        const end = text.indexOf('\n', start);
        area.current?.focus({ preventScroll: true });
        area.current?.setSelectionRange(start, end < 0 ? text.length : end);
        scrollEditorTo(area.current, gutterRef.current, viewport.current, row, 0, lines);
        activeLineRef.current = landing.line;
        setActiveLine(landing.line);
        usedLanding.current = landing;
      }, [doc, landing, lines, text]);

      function commitCaretLine(el) {
        const pos = el?.selectionStart;
        if (typeof pos !== 'number' || pos < 0) return;
        const nextLine = latestBaseLineRef.current + lineAtOffset(latestTextRef.current, pos);
        if (nextLine !== activeLineRef.current) {
          activeLineRef.current = nextLine;
          setActiveLine(nextLine);
        }
      }

      function syncCaretLine(el) {
        if (typeof requestAnimationFrame !== 'function') {
          commitCaretLine(el);
          return;
        }
        pendingCaretEl.current = el;
        if (selectRaf.current !== null) return;
        selectRaf.current = requestAnimationFrame(() => {
          selectRaf.current = null;
          const targetEl = pendingCaretEl.current;
          pendingCaretEl.current = null;
          commitCaretLine(targetEl);
        });
      }

      function find(event) {
        event.preventDefault();
        if (!query) return;
        let at = text.indexOf(query, nextFrom.current);
        if (at < 0 && nextFrom.current) at = text.indexOf(query);
        setMatch(at >= 0 ? 'found' : 'notFoundText');
        if (at < 0) return;
        nextFrom.current = at + query.length;
        let line = 0, lastBreak = -1;
        for (let p = text.indexOf('\n'); p >= 0 && p < at; p = text.indexOf('\n', p + 1)) {
          line++;
          lastBreak = p;
        }
        const col = at - (lastBreak + 1);
        area.current?.focus({ preventScroll: true });
        area.current?.setSelectionRange(at, at + query.length);
        scrollEditorTo(area.current, gutterRef.current, viewport.current, line, col, lines);
        setActiveLine((doc?.line ?? 1) + line);
      }
      return h('section', { className: 'brssh', 'aria-label': t('editorTitle'), onKeyDown: event => {
        if (event.nativeEvent?.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey) return;
        if (event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); save(); }
        if (event.key.toLowerCase() === 'f') { event.preventDefault(); event.stopPropagation(); findInput.current?.focus(); }
      } },
      h('div', { className: 'brssh-editor-head' },
        h('span', { className: 'brssh-editor-id' },
          h('strong', null, target.alias),
          h('code', { title: target.path }, target.path),
          dirty ? h('span', { className: 'brssh-dirty-pill' },
            h('span', { className: 'brssh-dirty-dot', 'aria-hidden': true }, '•'),
            t('unsavedBadge')) : null),
        doc ? h('span', { className: 'brssh-editor-meta' },
          `${t('editorLineStatus')} ${activeLine} / ${(doc.line ?? 1) + lines - 1}`) : null),
      h('div', { className: 'brssh-bar' },
        btn(t('save'), save, !dirty || !editable || busy || conflict, { className: 'brssh-primary' }),
        btn(t('reload'), () => dirty ? setReload(true) : void load(), busy),
        doc && !doc.eof ? btn(t('nextPage'), nextPage, busy || conflict) : null,
        download(api, t, scopedTarget)),
      reload ? h('div', { className: 'brssh-box' }, h('p', null, t('discardDraft')),
        h('div', { className: 'brssh-bar' }, btn(t('cancel'), () => setReload(false), busy),
          btn(t('confirm'), () => void load(true), busy, { className: 'brssh-danger-btn' }))) : null,
      status(t, failure, true), status(t, conflict && dirty ? 'keptDraft' : null),
      status(t, busy ? 'working' : notice, notice === 'error_too_large'),
      status(t, dirty ? 'unsaved' : doc?.large ? 'largeReadonly' : doc && !doc.eof ? 'partialReadonly' : null),
      doc ? h(React.Fragment, null,
        h('form', { className: 'brssh-bar', onSubmit: find },
          h('input', { ref: findInput, value: query, placeholder: t('findText'), 'aria-label': t('findText'),
            onChange: event => { setQuery(event.target.value); nextFrom.current = 0; setMatch(null); } }),
          h('button', { disabled: !query }, t('findNext'))), status(t, match),
        h('div', { className: 'brssh-editor', ref: viewport },
          h('pre', { ref: gutterRef, 'aria-hidden': true }, gutter),
          h('textarea', {
            ref: area, wrap: 'off', spellCheck: false, value: text, rows: lines, readOnly: !editable || busy,
            'aria-label': t(editable ? 'editorTitle' : 'readOnlyText'),
            onScroll: event => {
              if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            },
            onSelect: event => syncCaretLine(event.currentTarget),
            onChange: event => {
              edit(event.target.value);
              if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            },
          }))) : null);
    }

    function createEditor(runtime, t) {
      return function Editor({ scope, tab }) {
        const id = scope?.sessionId;
        const { config, error } = useSyncExternalStore(runtime.subscribe, () => runtime.sessionSnapshot ? runtime.sessionSnapshot(id) : runtime.snapshot());
        const view = useSyncExternalStore(runtime.subscribe, () => runtime.editorSnapshot(id));
        useEffect(() => { if (id) runtime.loadConfig?.(id); }, [id]);
        useEffect(() => {
          const target = parseEditorPath(tab.path);
          if (id && target && allowed(config, target) && !view.tabs.length) runtime.addEditor(id, target);
          // Restore a supplied address only on mount/config changes; closing its
          // tab in our strip must not immediately reopen it from the native seed.
        }, [id, config, tab.path]);
        const tabs = view.tabs.filter(target => allowed(config, target));
        const current = tabs.find(target => editorPath(target) === view.path) ?? tabs[0];
        return h('section', { className: 'brssh brssh-stack', 'aria-label': t('editorTitle') }, style(),
          config ? null : status(t, error ?? 'loading', Boolean(error)),
          error ? btn(t('retry'), () => runtime.loadConfig?.(id)) : null,
          config && !current ? status(t, config.available ? 'openFromTree' : 'error_unavailable') : null,
          current ? h('div', { className: 'brssh-bar', role: 'group', 'aria-label': t('openEditors') }, tabs.map(target => {
            const path = editorPath(target);
            const label = basename(target.path);
            const title = target.alias + ' · ' + target.path;
            const isDirty = Boolean(runtime.drafts?.has?.(draftKey(id, target)));
            return h('span', { key: path, className: 'brssh-chip', 'data-active': target === current || undefined, 'data-dirty': isDirty || undefined },
              btn(isDirty ? h(React.Fragment, null, h('span', { className: 'brssh-dirty-dot', 'aria-hidden': true }, '•'), label) : label,
                () => runtime.selectEditor(id, path), false, { title, 'aria-pressed': target === current }),
              btn('×', () => runtime.closeEditor(id, path), false, { title: t('closeEditor'), 'aria-label': t('closeEditor') + ': ' + title }));
          })) : null,
          current ? h('div', { className: 'brssh-child', key: draftKey(id, current) },
            h(TextEditor, { runtime, t, scope, target: current, landing: view.landing })) : null);
      };
    }

    async function grantRoot(form, alias, path) {
      if (path === '/' || !codec.locator(alias, path) || !path.isWellFormed() || path.split('/').includes('.dsh-better-ssh')) fail('invalid');
      const { value, revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const roots = value?.roots;
      const previous = roots && Object.hasOwn(roots, alias) ? roots[alias] : [];
      if (!Array.isArray(previous)) fail('unavailable');
      if (previous.includes(path)) return;
      if (!await form.mutate([{ op: 'set', path: ['roots', alias], value: [...previous, path] }], revision)) fail('conflict');
    }

    async function revokeRoot(form, alias, path) {
      if (!validAlias(alias) || typeof path !== 'string' || !path) fail('invalid');
      const { value, revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const roots = value?.roots;
      const previous = roots && Object.hasOwn(roots, alias) ? roots[alias] : [];
      if (!Array.isArray(previous)) fail('unavailable');
      if (!previous.includes(path)) return;
      const next = previous.filter(item => item !== path);
      if (!await form.mutate([{ op: 'set', path: ['roots', alias], value: next }], revision)) fail('conflict');
    }

    async function updateWorkspaceHosts(form, workspaceKey, hosts) {
      if (!validWorkspaceKey(workspaceKey) || !Array.isArray(hosts) || hosts.length > 128 || hosts.some(alias => !validAlias(alias))) fail('invalid');
      const { revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const next = [...new Set(hosts)].sort();
      if (!await form.mutate([{ op: 'set', path: ['workspaceHosts', workspaceKey], value: next }], revision)) fail('conflict');
    }

    async function updateSessionHosts(form, sessionId, hosts) {
      if (!validSessionId(sessionId) || !Array.isArray(hosts) || hosts.length > 128 || hosts.some(alias => !validAlias(alias))) fail('invalid');
      const { value, revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const next = [...new Set(hosts)].sort();
      const ops = [{ op: 'set', path: ['sessionHosts', sessionId], value: next }];
      const legacy = value?.sessionExcludedHosts;
      if (legacy && Object.hasOwn(legacy, sessionId) && Array.isArray(legacy[sessionId]) && legacy[sessionId].length > 0) {
        ops.push({ op: 'set', path: ['sessionExcludedHosts', sessionId], value: [] });
      }
      if (!await form.mutate(ops, revision)) fail('conflict');
    }

    async function toggleSessionHost(form, access, alias) {
      if (!access?.valid || !validWorkspaceKey(access.workspaceKey) || !validSessionId(access.sessionId) || !validAlias(alias)) fail('invalid');
      const { value, revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const effectiveSet = new Set(access.effectiveHosts);
      const enabling = !effectiveSet.has(alias);
      const ops = [];
      let nextWorkspace = [...new Set(access.workspaceHosts)];
      if (enabling && !nextWorkspace.includes(alias)) {
        nextWorkspace = [...nextWorkspace, alias].sort();
        ops.push({ op: 'set', path: ['workspaceHosts', access.workspaceKey], value: nextWorkspace });
      }
      const currentActive = nextWorkspace.filter(item => effectiveSet.has(item));
      const nextSession = enabling ? [...currentActive, alias] : currentActive.filter(item => item !== alias);
      ops.push({ op: 'set', path: ['sessionHosts', access.sessionId], value: [...new Set(nextSession)].sort() });
      const legacy = value?.sessionExcludedHosts;
      if (legacy && Object.hasOwn(legacy, access.sessionId) && Array.isArray(legacy[access.sessionId]) && legacy[access.sessionId].length > 0) {
        ops.push({ op: 'set', path: ['sessionExcludedHosts', access.sessionId], value: [] });
      }
      if (!await form.mutate(ops, revision)) fail('conflict');
    }

    async function unlockAndGrantRoot(form, access, alias, rootDir) {
      if (!access?.valid || !access.policyValid || !validWorkspaceKey(access.workspaceKey) ||
          !validSessionId(access.sessionId) || !validAlias(alias) || !access.allHosts.includes(alias)) fail('invalid');
      if (rootDir !== null && (rootDir === '/' || !codec.locator(alias, rootDir) || !rootDir.isWellFormed() || rootDir.split('/').includes('.dsh-better-ssh'))) {
        fail('invalid');
      }
      const { value, revision, status, writable } = form.getSnapshot();
      if (status !== 'ready' || !writable || !Number.isSafeInteger(revision)) fail('unavailable');
      const ops = [];
      const effectiveSet = new Set(access.effectiveHosts);
      if (!effectiveSet.has(alias)) {
        let nextWorkspace = [...new Set(access.workspaceHosts)];
        if (!nextWorkspace.includes(alias)) {
          nextWorkspace = [...nextWorkspace, alias].sort();
          ops.push({ op: 'set', path: ['workspaceHosts', access.workspaceKey], value: nextWorkspace });
        }
        const currentActive = nextWorkspace.filter(item => effectiveSet.has(item));
        const nextSession = [...new Set([...currentActive, alias])].sort();
        ops.push({ op: 'set', path: ['sessionHosts', access.sessionId], value: nextSession });
        const legacy = value?.sessionExcludedHosts;
        if (legacy && Object.hasOwn(legacy, access.sessionId) && Array.isArray(legacy[access.sessionId]) && legacy[access.sessionId].length > 0) {
          ops.push({ op: 'set', path: ['sessionExcludedHosts', access.sessionId], value: [] });
        }
      }
      if (rootDir !== null) {
        const roots = value?.roots;
        const previous = roots && Object.hasOwn(roots, alias) ? roots[alias] : [];
        if (!Array.isArray(previous)) fail('unavailable');
        if (!previous.includes(rootDir)) {
          ops.push({ op: 'set', path: ['roots', alias], value: [...previous, rootDir] });
        }
      }
      if (!ops.length) return;
      if (!await form.mutate(ops, revision)) fail('conflict');
    }

    function HostAccessPanel({ form, access, t, onUpdated }) {
      const subscription = useMemo(() => ({
        subscribe: listener => form ? form.subscribe(listener) : () => {},
        read: () => form ? form.getSnapshot() : { status: 'unavailable', writable: false },
      }), [form]);
      const formState = useSyncExternalStore(subscription.subscribe, subscription.read);
      const [opened, setOpened] = useState(() => Boolean(access?.valid && access.allHosts.length > 0 && access.effectiveHosts.length === 0));
      const [feedback, setFeedback] = useState(null);
      const [saving, setSaving] = useState(false);
      const busy = useRef(false);
      if (!access) return null;
      const writable = Boolean(form) && formState.status === 'ready' && formState.writable;
      const workspaceSet = new Set(access.workspaceHosts);
      const effectiveSet = new Set(access.effectiveHosts);

      async function applyChange(work) {
        if (busy.current || !writable || !access.valid) return;
        busy.current = true;
        setSaving(true);
        setFeedback(null);
        try {
          await work();
          setFeedback('accessSaved');
          onUpdated();
        } catch {
          setFeedback('saveAccessFailed');
        } finally {
          busy.current = false;
          setSaving(false);
        }
      }

      function toggleWorkspace(alias) {
        const next = workspaceSet.has(alias) ? access.workspaceHosts.filter(item => item !== alias) : [...access.workspaceHosts, alias];
        void applyChange(() => updateWorkspaceHosts(form, access.workspaceKey, next));
      }

      function toggleSession(alias) {
        void applyChange(() => toggleSessionHost(form, access, alias));
      }

      const hasOpen = access.valid && access.policyValid && access.effectiveHosts.length > 0;
      const disabled = saving || !writable;
      const wsLabel = access.workspaceLabel ?? access.workspaceKey;

      return h('section', { className: 'brssh-access', 'aria-label': t('hostAccessTitle') },
        h('button', {
          type: 'button',
          className: 'brssh-access-head brssh-access-toggle',
          'aria-expanded': opened,
          onClick: () => setOpened(prev => !prev),
        },
        h('span', { className: 'brssh-access-title', 'data-open': hasOpen },
          hasOpen
            ? h('span', { className: 'brssh-dot', 'data-open': true, 'aria-hidden': true })
            : h('span', { className: 'brssh-dot', 'data-warn': true, 'aria-hidden': true }),
          h('strong', null, t('hostAccessTitle')),
          access.valid && access.policyValid && access.allHosts.length > 0
            ? h('span', { className: 'brssh-badge', 'data-open': hasOpen }, `${access.effectiveHosts.length} / ${access.allHosts.length}`)
            : null),
        h('span', { className: 'brssh-arrow', 'aria-hidden': true, 'data-open': opened || undefined }, chevronIcon(12))),
        !access.policyValid ? status(t, 'policyInvalid', true) : null,
        !access.valid ? status(t, 'workspaceUnresolved', true) : null,
        access.valid && access.policyValid ? (
          access.allHosts.length === 0 ? h('p', { className: 'brssh-muted brssh-access-summary' }, t('noConfiguredHosts'))
            : access.effectiveHosts.length === 0 ? h('p', { className: 'brssh-muted brssh-access-summary' }, t('hostsLockedSummary'))
            : !opened ? h('div', { className: 'brssh-pills', 'aria-label': t('hostsOpenPrefix') },
                access.effectiveHosts.map(alias => h('span', { key: alias, className: 'brssh-pill', title: alias }, alias))) : null
        ) : null,
        opened && access.valid ? h(React.Fragment, null,
          h('div', { className: 'brssh-access-sec' },
            h('div', { className: 'brssh-sec-head' },
              h('span', { className: 'brssh-sec-title' }, h('strong', null, t('sessionAccessTitle'))),
              access.effectiveHosts.length ? btn(t('lockAllSession'),
                () => void applyChange(() => updateSessionHosts(form, access.sessionId, [])), disabled, { className: 'brssh-btn-sm' }) : null),
            h('p', { className: 'brssh-sec-hint' }, t('sessionAccessHint')),
            access.allHosts.length ? h('div', { className: 'brssh-checks', role: 'group', 'aria-label': t('sessionAccessTitle') },
              access.allHosts.map(alias => {
                const enabled = effectiveSet.has(alias);
                return h('label', { key: alias, className: 'brssh-check', title: alias,
                  'data-active': enabled, 'data-disabled': disabled },
                  h('input', { type: 'checkbox', checked: enabled, disabled, onChange: () => toggleSession(alias) }),
                  h('span', { className: 'brssh-host-name' }, alias));
              })) : null),
          h('div', { className: 'brssh-access-sec' },
            h('div', { className: 'brssh-sec-head' },
              h('span', { className: 'brssh-sec-title' },
                h('strong', null, t('workspaceAccessTitle')),
                wsLabel ? h('code', { className: 'brssh-ws-tag', title: wsLabel }, wsLabel) : null),
              access.workspaceHosts.length ? btn(t('lockAllWorkspace'),
                () => void applyChange(() => updateWorkspaceHosts(form, access.workspaceKey, [])), disabled, { className: 'brssh-btn-sm' }) : null),
            h('p', { className: 'brssh-sec-hint' }, t('workspaceAccessHint')),
            access.allHosts.length ? h('div', { className: 'brssh-checks', role: 'group', 'aria-label': t('workspaceAccessTitle') },
              access.allHosts.map(alias => {
                const checked = workspaceSet.has(alias);
                return h('label', { key: alias, className: 'brssh-check', title: alias, 'data-active': checked, 'data-disabled': disabled },
                  h('input', { type: 'checkbox', checked, disabled, onChange: () => toggleWorkspace(alias) }),
                  h('span', { className: 'brssh-host-name' }, alias));
              })) : null),
          !writable || feedback ? h('div', { className: 'brssh-access-foot' },
            !writable ? status(t, formState.status === 'loading' ? 'loading' : 'rootSettingsUnavailable', formState.status !== 'loading') : null,
            status(t, feedback, feedback === 'saveAccessFailed')) : null) : null);
    }

    function RootGrant({ form, alias, currentRoot, defaultOpen = false, t, onGranted, onRevoked }) {
      const subscription = useMemo(() => ({ subscribe: listener => form.subscribe(listener), read: () => form.getSnapshot() }), [form]);
      const config = useSyncExternalStore(subscription.subscribe, subscription.read);
      const [mode, setMode] = useState(() => defaultOpen ? 'add' : null);
      const [path, setPath] = useState('');
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState(null);
      const busy = useRef(false);
      const prevRoot = useRef(currentRoot);
      const [saving, setSaving] = useState(false);
      useEffect(() => {
        if (prevRoot.current !== currentRoot) {
          prevRoot.current = currentRoot;
          if (mode === 'remove') { setMode(null); setError(null); }
        } else if (mode === 'remove' && !currentRoot) {
          setMode(null);
        }
      }, [mode, currentRoot]);
      const writable = config.status === 'ready' && config.writable;

      if (!mode) {
        return h('div', { className: 'brssh-card-actions' },
          btn(t('addRoot'), () => { setNotice(null); setError(null); setMode('add'); }, false, { className: 'brssh-btn-sm' }),
          currentRoot ? btn(t('removeRoot'), () => { setNotice(null); setError(null); setMode('remove'); }, false, { className: 'brssh-btn-sm brssh-danger' }) : null,
          notice ? status(t, notice) : null);
      }

      if (mode === 'remove') {
        async function confirmRemove(event) {
          event.preventDefault();
          if (busy.current || !writable || !currentRoot) return;
          busy.current = true;
          setSaving(true);
          setError(null);
          try {
            const removed = currentRoot;
            await revokeRoot(form, alias, removed);
            setMode(null);
            setNotice('rootRemoved');
            onRevoked?.(removed);
          } catch {
            setError('saveRootFailed');
          } finally { busy.current = false; setSaving(false); }
        }
        return h('form', {
          className: 'brssh-box',
          onSubmit: confirmRemove,
          onKeyDown: event => { if (event.key === 'Escape' && !saving) { event.preventDefault(); setMode(null); setError(null); } },
        },
        h('p', null, t('removeRootConfirm')),
        h('p', null, h('strong', null, alias), ' · ', h('code', null, currentRoot)),
        status(t, error ?? (!writable ? (config.status === 'loading' ? 'loading' : 'rootSettingsUnavailable') : null), Boolean(error || !writable && config.status !== 'loading')),
        h('div', { className: 'brssh-bar' }, btn(t('cancel'), () => { setMode(null); setError(null); }, saving, { autoFocus: true }),
          h('button', { type: 'submit', disabled: saving || !writable || !currentRoot, className: 'brssh-danger brssh-danger-btn' }, t(saving ? 'loading' : 'confirm'))));
      }

      async function submit(event) {
        event.preventDefault();
        if (busy.current || !writable) return;
        busy.current = true;
        setSaving(true);
        setError(null);
        try {
          await grantRoot(form, alias, path);
          setMode(null);
          setPath('');
          onGranted(path);
        } catch (cause) {
          setError(cause?.message === 'invalid' ? 'invalidRoot' : 'saveRootFailed');
        } finally { busy.current = false; setSaving(false); }
      }
      return h('form', {
        className: 'brssh-box',
        onSubmit: submit,
        onKeyDown: event => { if (event.key === 'Escape' && !saving) { event.preventDefault(); setMode(null); setError(null); } },
      },
      defaultOpen ? h('strong', null, t('firstRootTitle')) : null,
      h('p', null, t('grantRootHint'), ' ', h('strong', null, alias)),
      h('label', null, t('absolutePath'), h('input', { autoFocus: !defaultOpen, required: true, value: path, disabled: saving,
        placeholder: '/home/user/project', onChange: event => setPath(event.target.value) })),
      status(t, error ?? (!writable ? (config.status === 'loading' ? 'loading' : 'rootSettingsUnavailable') : null), Boolean(error || !writable && config.status !== 'loading')),
      h('div', { className: 'brssh-bar' }, btn(t('cancel'), () => { setMode(null); setError(null); }, saving),
        h('button', { type: 'submit', className: 'brssh-primary', disabled: saving || !writable || !path }, t(saving ? 'loading' : 'grantRoot'))));
    }

    function QuickRootGrant({ form, hosts, initialAlias, path, line, access, t, onGranted, onCancel }) {
      const subscription = useMemo(() => ({
        subscribe: listener => form ? form.subscribe(listener) : () => {},
        read: () => form ? form.getSnapshot() : { status: 'unavailable', writable: false },
      }), [form]);
      const formState = useSyncExternalStore(subscription.subscribe, subscription.read);
      const validHosts = useMemo(() => Array.isArray(hosts) ? hosts.filter(validAlias) : [], [hosts]);
      const [alias, setAlias] = useState(() => (initialAlias && validHosts.includes(initialAlias)) ? initialAlias : (validHosts[0] ?? ''));
      const [rootDir, setRootDir] = useState(() => {
        const dir = parent(path);
        return dir === '/' ? '' : dir;
      });
      const [error, setError] = useState(null);
      const [saving, setSaving] = useState(false);
      const busy = useRef(false);
      useEffect(() => {
        if (!validHosts.includes(alias)) setAlias((initialAlias && validHosts.includes(initialAlias)) ? initialAlias : (validHosts[0] ?? ''));
      }, [validHosts, alias, initialAlias]);
      const writable = Boolean(form) && formState.status === 'ready' && formState.writable;
      const hostLocked = Boolean(access?.valid && access.policyValid && alias && !access.effectiveHosts.includes(alias));
      const configuredRoots = Array.isArray(formState.value?.roots?.[alias]) ? formState.value.roots[alias] : [];
      const coveredRoot = hostLocked
        ? ([...configuredRoots].sort((a, b) => b.length - a.length).find(r => codec.locator(alias, r) && inRoot(r, path)) ?? null)
        : null;
      const needsRoot = !hostLocked || !coveredRoot;
      const lineExtra = Number.isSafeInteger(line) && line > 0 ? { line } : {};

      async function submit(event) {
        event.preventDefault();
        if (busy.current || !writable || !alias) return;
        const candidate = needsRoot ? rootDir.trim() : coveredRoot;
        if (needsRoot && (!candidate || candidate === '/' || !codec.locator(alias, candidate) || !inRoot(candidate, path))) {
          setError('invalidRoot');
          return;
        }
        busy.current = true;
        setSaving(true);
        setError(null);
        try {
          if (hostLocked) await unlockAndGrantRoot(form, access, alias, needsRoot ? candidate : null);
          else await grantRoot(form, alias, candidate);
          onGranted({ alias, root: candidate, path, ...lineExtra });
        } catch (cause) {
          setError(cause?.message === 'invalid' ? 'invalidRoot' : hostLocked ? 'saveAccessFailed' : 'saveRootFailed');
        } finally {
          busy.current = false;
          setSaving(false);
        }
      }

      const submitKey = saving ? 'loading' : hostLocked ? (needsRoot ? 'unlockAndGrantPreview' : 'unlockHostAndOpen') : 'grantAndPreview';
      const hintKey = hostLocked ? (needsRoot ? 'unlockAndGrantHint' : 'unlockHostAndOpenHint') : 'grantAndPreviewHint';

      return h('form', { className: 'brssh-box', onSubmit: submit, 'aria-label': t(hostLocked ? (needsRoot ? 'unlockAndGrantPreview' : 'unlockHostAndOpen') : 'grantAndPreview') },
        h('strong', null, t('remoteLinkTitle')),
        h('p', { className: 'brssh-muted' }, t(hintKey)),
        h('p', null, h('code', null, path + (lineExtra.line ? ':' + lineExtra.line : ''))),
        validHosts.length > 1
          ? h('div', { className: 'brssh-bar' },
              h('label', null, t('linkHost'), ' ', h('select', { value: alias, disabled: saving, onChange: event => setAlias(event.target.value) },
                validHosts.map(item => h('option', { key: item, value: item }, item)))))
          : h('p', null, t('linkHost'), ' ', h('strong', null, alias)),
        needsRoot ? h('div', { className: 'brssh-bar' },
          h('label', null, t('root'), ' ', h('input', { value: rootDir, disabled: saving, required: true,
            placeholder: '/home/user/project', onChange: event => setRootDir(event.target.value) }))) : null,
        status(t, error ?? (!writable ? (formState.status === 'loading' ? 'loading' : 'rootSettingsUnavailable') : null),
          Boolean(error || (!writable && formState.status !== 'loading'))),
        h('div', { className: 'brssh-bar' },
          onCancel ? btn(t('dismiss'), onCancel, saving) : null,
          h('button', { type: 'submit', className: 'brssh-primary', disabled: saving || !writable || !alias || (needsRoot && !rootDir.trim()) }, t(submitKey))));
    }

    // The one rule for "is this native tab my file": the address names the session that
    // opened it and the exact local path, absolute or relative to that session's cwd.
    function matchingResourceTabs(snapshot, claim) {
      const prefix = 'dsh-resource://file/session/';
      const asPath = path => path.replace(/\\/g, '/').replace(/\/$/, '');
      const cwd = claim.cwd ? asPath(claim.cwd) : '';
      const files = claim.files.map(asPath);
      const matched = new Map();
      for (const tab of snapshot ?? []) {
        if (tab.sessionId !== claim.sessionId || !tab.contentId?.startsWith(prefix)) continue;
        try {
          const [id, ...segments] = tab.contentId.slice(prefix.length).split('/');
          if (decodeURIComponent(id) !== claim.sessionId) continue;
          const path = asPath(segments.map(decodeURIComponent).join('/'));
          const normal = path.startsWith('/') || /^[a-z]:\//i.test(path) ? path : cwd + '/' + path;
          if (files.includes(normal)) matched.set(normal, tab.kind);
        } catch { /* an unrelated tab can have an invalid address */ }
      }
      return matched;
    }

    // The window's own preview identity, and the claims this window already opened.
    // Only ids and local paths are stored — never remote content, never a file body —
    // so a refresh can resume the leases without persisting anything the Host owns.
    const viewKey = 'dsh-better-ssh:preview-view-v1';
    const claimKey = 'dsh-better-ssh:preview-claims-v1';
    // The Host answers a preview it cannot present with a code; the reader then gets a
    // download link instead of a text editor that would silently rewrite the remote file.
    const previewIssues = new Set(['unsupported', 'too_large', 'unavailable', 'binary']);
    // A resolved link previews a file's authorized copy or locates its folder. A file
    // never degrades into the remote editor: that editor writes to the host directly,
    // which a temporary preview copy must not do.
    const linkAction = result => result?.kind === 'file' ? 'preview' : 'locate';
    // 'download' offers the authorized copy, 'editorDisabled' explains the closed tab
    // type, and anything else is an ordinary error message.
    const previewFailure = error => previewIssues.has(error?.message) ? 'download'
      : error?.message === 'editor_disabled' ? 'editorDisabled' : errorKey(error);
    const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const validClaim = claim => Boolean(claim) && isUuid(claim.previewId) && typeof claim.sessionId === 'string' &&
      claim.sessionId !== '' && typeof claim.localPath === 'string' && claim.localPath !== '' &&
      (claim.state === 'pending' || claim.state === 'open') && (claim.cwd === undefined || typeof claim.cwd === 'string');
    // The persisted shape is a projection, not the live record: a claim also carries a
    // timer handle and a version, and neither belongs in web storage (the timer is not
    // even serializable, and the version is the Host's to state again after a refresh).
    const storedClaim = claim => ({ sessionId: claim.sessionId, previewId: claim.previewId,
      localPath: claim.localPath, state: claim.state, ...(claim.cwd === undefined ? {} : { cwd: claim.cwd }) });

    function createPreviewStore(storage) {
      let memoryView;
      let memoryClaims = [];
      const read = key => { try { return storage?.getItem(key) ?? null; } catch { return null; } };
      return {
        // One id per window: separate from the plugin's other keys, so clearing either
        // one is independent. A restricted storage degrades to this page only.
        viewId() {
          const saved = read(viewKey);
          if (isUuid(saved)) return saved;
          const id = memoryView ?? crypto.randomUUID();
          memoryView = id;
          try { storage?.setItem(viewKey, id); } catch { /* this page only */ }
          return id;
        },
        claims() {
          const saved = read(claimKey);
          if (saved === null) return memoryClaims.filter(validClaim).map(claim => ({ ...claim }));
          try {
            const parsed = JSON.parse(saved);
            return Array.isArray(parsed) ? parsed.filter(validClaim).map(claim => ({ ...claim })) : [];
          } catch { return []; }
        },
        save(claims) {
          memoryClaims = claims.filter(validClaim).map(storedClaim);
          try {
            if (memoryClaims.length) storage?.setItem(claimKey, JSON.stringify(memoryClaims));
            else storage?.removeItem(claimKey);
          } catch { /* the map still lives in memory for this page */ }
        },
      };
    }

    // One preview lease per opened local copy, owned by this window. A claim lives as long
    // as the resource tab does: the right sidebar's public tab list is the only signal, so
    // an exact (session, path) match keeps the copy and its absence releases it.
    function createPreviewClient(service, sidebarRight, options = {}) {
      const store = options.store ?? createPreviewStore(typeof sessionStorage === 'undefined' ? undefined : sessionStorage);
      const claimTimeout = options.claimTimeout ?? 10_000;
      // A refresh restores tabs asynchronously; a restored claim gets a longer grace so a
      // still-open tab is never released just because the surface has not mounted yet.
      const restoreTimeout = options.restoreTimeout ?? 30_000;
      const keepInterval = options.keepInterval ?? 5 * 60_000;
      const inventory = sidebarRight?.openTabs;
      const watched = typeof inventory?.getSnapshot === 'function' && typeof inventory?.subscribe === 'function';
      // Capability, not the desktop protocol: the sidebar's own file open and tab list
      // are what a preview needs, so a web GUI that has both is not refused.
      const enabled = typeof service.openFile === 'function' && watched;
      // A type the user disabled never opens; say so instead of calling a silent no-op.
      const listeners = new Set();
      const claims = new Map();
      let state = { busy: 0, error: null };
      let keeping;
      let queue = Promise.resolve();
      let disposed = false;
      let stop;
      const publish = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
      const persist = () => store.save([...claims.values()]);
      const detail = claim => ({ sessionId: claim.sessionId, cwd: claim.cwd, files: [claim.localPath] });
      const present = claim => matchingResourceTabs(inventory.getSnapshot(), detail(claim)).size > 0;

      async function post(resource, body) {
        const response = await fetch(service.hostRouteUrl(route + resource), {
          ...request, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => null);
        if (data?.ok !== true || !response.ok) fail(errorCodes.has(data?.code) ? data.code : 'unavailable');
        return data.result;
      }
      // One queue per window: a release must never overtake the claim that created it.
      function lease(entries) {
        const next = queue.then(() => post('preview/leases', { viewId: store.viewId(), leases: entries }));
        queue = next.catch(() => {});
        return next;
      }
      function release(claim) {
        return lease([{ sessionId: claim.sessionId, previewId: claim.previewId, action: 'release' }]).catch(() => {});
      }
      function forget(claim) {
        clearTimeout(claim.timer);
        if (claims.get(claim.previewId) === claim) claims.delete(claim.previewId);
        persist();
      }
      function scheduleKeep() {
        if (disposed || keeping || !claims.size) return;
        keeping = setTimeout(() => { keeping = undefined; void keepNow(); }, keepInterval);
        keeping.unref?.();
      }
      async function keepNow() {
        const open = [...claims.values()].filter(claim => claim.state === 'open');
        if (!open.length) { scheduleKeep(); return; }
        try {
          const result = await lease(open.map(claim => ({ sessionId: claim.sessionId, previewId: claim.previewId, action: 'keep' })));
          // The Host is authoritative: a preview it no longer holds is dropped quietly.
          if (Array.isArray(result?.active)) {
            const active = new Set(result.active);
            for (const claim of open) if (!active.has(claim.previewId)) forget(claim);
          }
        } catch { /* a failed keep is retried on the next tick */ }
        scheduleKeep();
      }
      function expire(claim) {
        claim.timer = undefined;
        if (disposed || claims.get(claim.previewId) !== claim || claim.state !== 'pending') return;
        // Nothing claimed the address in time: the copy is released rather than leaked,
        // and the reader sees why instead of an empty sidebar.
        forget(claim);
        void release(claim);
        publish({ error: { sessionId: claim.sessionId, code: 'previewTimeout' } });
      }
      // The tab list is the lease's clock: the first sighting claims, the last closing
      // releases. A hidden, floating, or other-session tab is not an absence.
      function sync() {
        if (disposed) return;
        for (const claim of [...claims.values()]) {
          const open = present(claim);
          if (claim.state === 'pending') {
            if (!open) continue;
            claim.state = 'open';
            clearTimeout(claim.timer);
            claim.timer = undefined;
            persist();
            continue;
          }
          if (open) continue;
          forget(claim);
          void release(claim);
        }
        scheduleKeep();
      }
      async function open(scope, target, signal) {
        if (!enabled) fail('unavailable');
        // Better Sidebar owns Markdown/HTML; DSH's other document viewers may still claim their files.
        if (/\.(?:md|markdown|mdown|mkd|html?|jsonl)$/i.test(target?.path ?? '') && service.isTabEnabled?.('editor') === false) fail('editor_disabled');
        if (disposed) fail('cancelled');
        const sessionId = scope?.sessionId;
        if (!sessionId || !validTarget(target)) fail('invalid');
        aborted(signal);
        publish({ busy: state.busy + 1, error: null });
        let result;
        try {
          result = await post('preview/open', { sessionId, viewId: store.viewId(), alias: target.alias, path: target.path });
        } catch (error) {
          publish({ busy: Math.max(0, state.busy - 1) });
          throw error;
        }
        publish({ busy: Math.max(0, state.busy - 1) });
        if (!result || !isUuid(result.previewId) || typeof result.localPath !== 'string' || result.localPath === '') fail('unavailable');
        // The same file at the same version comes back with the same id and path, so a
        // second open focuses the tab it already has instead of minting another copy.
        const known = [...claims.values()].find(claim => claim.previewId === result.previewId || claim.localPath === result.localPath);
        if (signal?.aborted || disposed) {
          if (!known && !disposed) await release({ sessionId, previewId: result.previewId });
          aborted(signal);
          return;
        }
        if (known) {
          service.openFile(scope, known.localPath);
          sync();
          return known;
        }
        const claim = { sessionId, previewId: result.previewId, localPath: result.localPath, cwd: scope.cwd,
          version: result.version, state: 'pending' };
        claim.timer = setTimeout(() => expire(claim), claimTimeout);
        claim.timer.unref?.();
        claims.set(claim.previewId, claim);
        persist();
        try {
          service.openFile(scope, claim.localPath);
        } catch (error) {
          forget(claim);
          void release(claim);
          throw error;
        }
        sync();
        return claim;
      }
      function restore() {
        const saved = store.claims();
        if (!saved.length) return;
        for (const entry of saved) {
          if (claims.has(entry.previewId)) continue;
          // A refreshed window re-attaches to what it already opened: the Host is asked to
          // bind these ids to this view again, and each stays pending until its tab is
          // actually redrawn (the surface restores tabs asynchronously).
          const claim = { ...entry, state: 'pending', restored: true };
          claim.timer = setTimeout(() => expire(claim), restoreTimeout);
          claim.timer.unref?.();
          claims.set(claim.previewId, claim);
        }
        persist();
        void lease(saved.map(entry => ({ sessionId: entry.sessionId, previewId: entry.previewId, action: 'claim' }))).catch(() => {});
        sync();
      }
      if (watched) {
        stop = inventory.subscribe(sync);
        restore();
      }
      return {
        enabled,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        snapshot: () => state,
        claims: () => [...claims.values()],
        open,
        sync,
        dispose() {
          disposed = true;
          stop?.();
          clearTimeout(keeping);
          keeping = undefined;
          // Timers stop but nothing is released: a reload must not orphan the tab it keeps.
          for (const claim of claims.values()) clearTimeout(claim.timer);
          listeners.clear();
        },
      };
    }

    function createRemoteCard(runtime, service, t, selectSsh, configFormsOrForm, preview) {
      function Card({ tab, scope, visible }) {
        const { config, error, loading } = useSyncExternalStore(runtime.subscribe, () => runtime.sessionSnapshot ? runtime.sessionSnapshot(scope.sessionId) : runtime.snapshot());
        const rootsForm = resolveConfigForm(configFormsOrForm, config?.entryId);
        const pending = useSyncExternalStore(runtime.subscribe, () => runtime.pendingLink ? runtime.pendingLink(scope.sessionId) : null);
        const previewState = useSyncExternalStore(preview.subscribe, preview.snapshot);
        const [choice, setChoice] = useState(() => readStoredChoice(scope.sessionId));
        const [linkError, setLinkError] = useState(null);
        const [fallback, setFallback] = useState(null);
        const [ungranted, setUngranted] = useState(null);
        const [resolving, setResolving] = useState(false);
        const [handledHref, setHandledHref] = useState(null);
        const [accessOpen, setAccessOpen] = useState(false);
        const resolution = useRef();
        const tabLink = runtime.parseLink(tab.path);
        const link = pending ?? tabLink;
        const receipt = !pending && tabLink ? runtime.linkReceipt(scope.sessionId, tab.path, tab.meta?.inboxReceipt) : undefined;
        const approved = Boolean(receipt);
        const linkVisible = Boolean(link && !pending?.autoOpen && !approved && (pending || tab.path !== handledHref));
        const host = config?.hosts.find(entry => entry.alias === choice?.alias);
        const root = host?.roots.includes(choice?.root) ? choice.root : undefined;
        const location = host && root ? { alias: host.alias, root, path: choice?.alias === host.alias && choice?.root === root ? choice.path : root,
          located: choice?.located === true && choice?.root === root && choice?.alias === host.alias } : null;
        // Keep the location prop stable across unrelated config/feed renders.
        const locationKey = location ? JSON.stringify(location) : '';
        const stableLocation = useMemo(() => location, [locationKey]);

        useEffect(() => {
          if (visible !== false) runtime.loadConfig?.(scope.sessionId);
        }, [scope.sessionId, visible]);
        useEffect(() => {
          if (visible !== false && !config && !error && !loading) runtime.loadConfig?.(scope.sessionId);
        }, [scope.sessionId, visible, config, error, loading]);
        useEffect(() => {
          if (stableLocation || !config?.available || !config.hosts.length) return;
          const saved = readStoredChoice(scope.sessionId, config.access?.workspaceKey);
          if (saved) {
            const matched = config.hosts.find(entry => entry.alias === saved.alias && entry.roots.includes(saved.root));
            if (matched) {
              setChoice(prev => prev?.alias === saved.alias && prev?.root === saved.root ? prev : saved);
              return;
            }
          }
          if (!choice || !config.hosts.some(entry => entry.alias === choice.alias)) {
            const first = config.hosts[0];
            const autoRoot = first.roots.length === 1 ? first.roots[0] : undefined;
            setChoice({ alias: first.alias, root: autoRoot, path: autoRoot });
          } else if (host && !root && host.roots.length === 1) {
            setChoice({ alias: host.alias, root: host.roots[0], path: host.roots[0] });
          }
        }, [scope.sessionId, config, stableLocation]);
        useEffect(() => {
          if (stableLocation) writeStoredChoice(scope.sessionId, config?.access?.workspaceKey, stableLocation);
        }, [scope.sessionId, config?.access?.workspaceKey, stableLocation]);

        function clearLink() {
          if (pending) runtime.consumeLink?.(scope.sessionId, pending.seq);
          if (tab.path) {
            setHandledHref(tab.path);
            service.updateTab?.(tab.id, { path: '' }, scope.sessionId);
          }
        }
        // Document links and tree rows both hand an authorized local copy to the native preview.
        async function previewFile(target, signal, revealFolder = false) {
          setFallback(null);
          setLinkError(null);
          try { await preview.open(scope, target, signal); }
          catch (error) {
            if (signal.aborted) return;
            const outcome = previewFailure(error);
            if (outcome === 'download') setFallback(target);
            else setLinkError(outcome);
          }
          if (!signal.aborted && revealFolder) setChoice({ ...target, path: parent(target.path) });
        }
        function accept(explicitTarget) {
          const target = explicitTarget ?? link;
          if (!target || resolving || visible === false || !config) return;
          clearLink();
          setLinkError(null);
          setFallback(null);
          setUngranted(null);
          if (!config.available) {
            setLinkError('error_denied');
            return;
          }
          const lineInfo = Number.isSafeInteger(target.line) && target.line > 0 ? { line: target.line } : {};
          if (config.access && !config.access.effectiveHosts.includes(target.alias)) {
            if (rootsForm && config.access.valid && config.access.policyValid && config.access.allHosts.includes(target.alias)) {
              setUngranted({ alias: target.alias, path: target.path, ...lineInfo });
            } else {
              setLinkError('error_host_locked');
            }
            return;
          }
          const matchedHost = config.hosts.find(entry => entry.alias === target.alias);
          if (!matchedHost) {
            setLinkError(config.access ? 'error_host_locked' : 'error_denied');
            return;
          }
          if (!matchedHost.roots.some(candidate => inRoot(candidate, target.path))) {
            if (rootsForm) setUngranted({ alias: target.alias, path: target.path, ...lineInfo });
            else setLinkError('error_denied');
            return;
          }
          resolution.current?.abort();
          const current = resolution.current = new AbortController();
          setResolving(true);
          void runtime.api.resolve({ alias: target.alias, path: target.path, sessionId: scope.sessionId }, config, current.signal).then(result => {
            if (current.signal.aborted) return;
            if (result.kind === 'file' && lineInfo.line && typeof runtime.openEditor === 'function' && service.isTabEnabled?.(editorKind) !== false) {
              try {
                runtime.openEditor(scope, scoped(result), lineInfo.line);
                setChoice({ ...result, path: parent(result.path) });
                return;
              } catch { /* fallback to preview if editor cannot open */ }
            }
            if (linkAction(result) === 'preview') return previewFile(result, current.signal, true);
            setChoice({ ...result, located: true });
          }).catch(error => {
            if (!current.signal.aborted) setLinkError(errorKey(error));
          }).finally(() => { if (!current.signal.aborted) setResolving(false); });
        }
        useEffect(() => () => { resolution.current?.abort(); }, []);
        useEffect(() => { if (tab.path === '' || !tab.path) setHandledHref(null); }, [tab.path]);
        useEffect(() => {
          if (!config || loading || visible === false || resolving) return;
          if (pending?.autoOpen) {
            let live = true;
            queueMicrotask(() => {
              if (!live || !runtime.consumeLink?.(scope.sessionId, pending.seq)) return;
              accept(pending);
            });
            return () => { live = false; };
          }
          if (!approved) return;
          let live = true;
          queueMicrotask(() => {
            if (!live || !runtime.claimReceipt(scope.sessionId, receipt)) return;
            accept(tabLink);
          });
          return () => { live = false; };
        }, [pending, approved, config, visible, receipt, resolving]);

        const showManagement = !stableLocation || accessOpen;
        const hasAnyConfiguredHosts = Boolean(config && (config.hosts.length > 0 || (config.access?.allHosts?.length ?? 0) > 0));
        const step1Done = Boolean(config && config.hosts.length > 0);
        const step2Done = Boolean(host && host.roots.length > 0);
        return h('section', { className: 'brssh', 'aria-label': t('title') }, style(),
          stableLocation ? h('div', { className: 'brssh-compact-head' },
            h('span', { className: 'brssh-compact-target', title: `${host.alias}:${root}` },
              h('span', { className: 'brssh-dot', 'data-open': true, 'aria-hidden': true }),
              h('strong', { className: 'brssh-compact-host' }, host.alias),
              h('code', { className: 'brssh-compact-root' }, root)),
            h('span', { className: 'brssh-compact-actions' },
              h('button', {
                type: 'button',
                className: 'brssh-ghost-btn brssh-access-pill',
                'aria-expanded': accessOpen,
                onClick: () => setAccessOpen(prev => !prev),
              }, h('span', null, `${t('accessManage')} ${accessOpen ? '▴' : '▾'}`)),
              h('button', {
                type: 'button',
                className: 'brssh-icon-btn',
                title: t('sshTools'),
                'aria-label': t('sshTools'),
                onClick: selectSsh,
              }, terminalIcon(13))))
          : h('div', { className: 'brssh-top' },
              h('span', { className: 'brssh-top-title' }, icon(14), h('span', null, t('title'))),
              h('button', { type: 'button', className: 'brssh-ghost-btn', onClick: selectSsh }, terminalIcon(13), h('span', null, t('sshTools')))),
          !stableLocation && config?.available && hasAnyConfiguredHosts ? h('div', { className: 'brssh-steps', role: 'group', 'aria-label': t('onboardingLabel') },
            h('span', { className: 'brssh-step', 'data-state': step1Done ? 'done' : 'active' }, `${step1Done ? '✓' : '1'} ${t('stepUnlockHost')}`),
            h('span', { className: 'brssh-step-sep', 'aria-hidden': true }, '→'),
            h('span', { className: 'brssh-step', 'data-state': step2Done ? 'done' : step1Done ? 'active' : 'idle' }, `${step2Done ? '✓' : '2'} ${t('stepGrantRoot')}`),
            h('span', { className: 'brssh-step-sep', 'aria-hidden': true }, '→'),
            h('span', { className: 'brssh-step', 'data-state': 'idle' }, `3 ${t('stepBrowseFiles')}`)) : null,
          linkVisible ? h('section', { className: 'brssh-box', 'aria-label': t('review') },
            h('strong', null, t('review')), targetDetails(t, link),
            h('div', { className: 'brssh-bar' }, btn(t('dismiss'), clearLink), btn(t('open'), () => accept(), resolving || !config, { className: 'brssh-primary' }))) : null,
          ungranted && rootsForm ? h(QuickRootGrant, {
            key: ungranted.alias + ':' + ungranted.path + ':' + (ungranted.line ?? 0),
            form: rootsForm,
            hosts: [ungranted.alias],
            initialAlias: ungranted.alias,
            path: ungranted.path,
            line: ungranted.line,
            access: config?.access,
            t,
            onCancel: () => setUngranted(null),
            onGranted: granted => {
              setUngranted(null);
              runtime.invalidateSessions?.(scope.sessionId);
              runtime.loadConfig?.(scope.sessionId);
              runtime.dispatchLink?.(scope.sessionId, {
                alias: granted.alias,
                path: granted.path,
                ...(granted.line ? { line: granted.line } : {}),
              }, { autoOpen: true });
            },
          }) : null,
          status(t, resolving ? 'resolving' : linkError, Boolean(linkError && !resolving)),
          status(t, previewState.error?.sessionId === scope.sessionId ? previewState.error.code : null, true),
          fallback ? h('section', { className: 'brssh-box', 'aria-label': t('download') },
            h('p', null, t('previewFallback')),
            h('div', { className: 'brssh-bar' }, download(runtime.api, t, { ...scoped(fallback), sessionId: scope.sessionId }))) : null,
          error || (config && !config.available)
            ? h('section', { className: 'brssh-box' },
                h('div', { className: 'brssh-status-row' },
                  h('span', { className: 'brssh-dot', 'data-error': true, 'aria-hidden': true }),
                  status(t, error ?? 'error_unavailable', true)),
                config && !config.available && !config.hosts.some(host => host.roots.length) ? status(t, 'noRoots') : null,
                h('div', { className: 'brssh-bar' }, btn(t('retry'), () => runtime.loadConfig?.(scope.sessionId))))
            : status(t, !config ? 'loading' : null),
          config?.available ? h(React.Fragment, null,
            showManagement && config.access ? h(HostAccessPanel, {
              key: (config.access.workspaceKey ?? 'none') + ':' + scope.sessionId,
              form: rootsForm,
              access: config.access,
              t,
              onUpdated: () => {
                runtime.invalidateSessions?.(scope.sessionId);
                runtime.loadConfig?.(scope.sessionId);
              },
            }) : null,
            hasAnyConfiguredHosts ? h('div', { className: 'brssh-card' },
              h('label', { className: 'brssh-field' },
                h('span', { className: 'brssh-field-label' }, t('linkHost')),
                h('select', {
                  value: config.hosts.length ? (host?.alias ?? '') : '',
                  disabled: !config.hosts.length,
                  onChange: event => {
                    const alias = event.target.value;
                    const roots = config.hosts.find(entry => entry.alias === alias)?.roots ?? [];
                    const next = roots[0];
                    setChoice({ alias, root: next, path: next });
                  },
                }, h('option', { value: '', disabled: true }, config.hosts.length ? t('chooseHost') : t('hostsLockedOption')),
                  config.hosts.map(entry => h('option', { key: entry.alias, value: entry.alias }, entry.alias)))),
              h('label', { className: 'brssh-field' },
                h('span', { className: 'brssh-field-label' }, t('root')),
                h('select', { value: root ?? '', disabled: !host?.roots.length, onChange: event => {
                  const next = event.target.value;
                  setChoice({ alias: host.alias, root: next, path: next });
                } }, h('option', { value: '', disabled: true }, t('chooseRoot')),
                  (host?.roots ?? []).map(path => h('option', { key: path, value: path }, path)))),
              host && rootsForm ? h(RootGrant, {
                key: host.alias + ':' + (host.roots.length === 0 ? 'empty' : 'has'),
                form: rootsForm, alias: host.alias, currentRoot: root, defaultOpen: host.roots.length === 0, t,
                onGranted: next => {
                  setChoice({ alias: host.alias, root: next, path: next });
                  runtime.invalidateSessions?.(scope.sessionId);
                  runtime.loadConfig?.(scope.sessionId);
                },
                onRevoked: removed => {
                  setChoice(current => {
                    if (current?.alias !== host.alias || current?.root !== removed) return current;
                    const remaining = host.roots.filter(item => item !== removed);
                    const next = remaining[0];
                    return { alias: host.alias, root: next, path: next };
                  });
                  runtime.invalidateSessions?.(scope.sessionId);
                  runtime.loadConfig?.(scope.sessionId);
                },
              }) : null) : null,
            stableLocation ? h(RemoteTree, { key: draftKey(scope.sessionId, { ...stableLocation, path: root }), runtime, service, t, config, scope, visible,
              location: stableLocation, onLocation: next => setChoice({ ...next, located: true }), onPreview: previewFile,
              onClearTrail: path => { if (inRoot(path, stableLocation.path)) setChoice({ ...stableLocation, path: parent(path) }); },
            }) : config.hosts.length ? status(t, !config.hosts.some(entry => entry.roots.length) || (host && !host.roots.length) ? 'noRoots' : null) : null) : null);
      }
      return function RemoteCard(props) {
        return props.scope?.sessionId ? h(Card, { ...props, key: props.scope.sessionId }) : status(t, 'chooseSession');
      };
    }

    function createRemoteNativeLauncher(runtime, service, t, configFormsOrForm, preview, sidebarRight) {
      return function RemoteNativeLauncher({ sessionId, useTabInfo }) {
        const info = typeof useTabInfo === 'function' ? useTabInfo() : null;
        const tabId = info?.tab?.id;
        const address = info?.tab?.contentId ?? '';
        const visible = info?.tab?.visible !== false;
        const parsed = useMemo(() => parseNativeFileAddress(address), [address]);
        const effectiveSessionId = parsed?.sessionId ?? sessionId ?? service.getSnapshot?.()?.sessionId;
        const remotePath = parsed?.path ?? '';
        const { config, error, loading } = useSyncExternalStore(runtime.subscribe, () => runtime.sessionSnapshot ? runtime.sessionSnapshot(effectiveSessionId) : runtime.snapshot());
        const rootsForm = resolveConfigForm(configFormsOrForm, config?.entryId);
        const [pickedAlias, setPickedAlias] = useState(null);
        const [resolving, setResolving] = useState(false);
        const [linkError, setLinkError] = useState(null);
        const [fallback, setFallback] = useState(null);
        const [done, setDone] = useState(false);
        const resolution = useRef();
        const attempted = useRef(null);

        useEffect(() => { if (effectiveSessionId && visible !== false) runtime.loadConfig?.(effectiveSessionId); }, [effectiveSessionId, visible]);
        useEffect(() => () => { resolution.current?.abort(); }, []);
        useEffect(() => {
          attempted.current = null;
          setPickedAlias(null);
          setLinkError(null);
          setFallback(null);
          setDone(false);
        }, [address]);

        const match = useMemo(() => remotePath ? matchRemotePath(config, remotePath) : { authorizedMatches: [], unlockedHosts: [], defaultRoot: '' }, [config, remotePath]);

        function openForHost(alias) {
          if (!effectiveSessionId || !remotePath || !config || resolving) return;
          resolution.current?.abort();
          const current = resolution.current = new AbortController();
          setResolving(true);
          setLinkError(null);
          setFallback(null);
          void runtime.api.resolve({ alias, path: remotePath, sessionId: effectiveSessionId }, config, current.signal).then(async result => {
            if (current.signal.aborted) return;
            if (result.kind === 'file' && Number.isSafeInteger(parsed?.line) && parsed.line > 0 &&
                typeof runtime.openEditor === 'function' && service.isTabEnabled?.(editorKind) !== false) {
              try {
                runtime.openEditor({ sessionId: effectiveSessionId }, scoped(result), parsed.line);
                setDone(true);
                if (tabId) queueMicrotask(() => { try { sidebarRight?.close?.(tabId); } catch { /* best-effort close */ } });
                return;
              } catch { /* fallback to preview if editor cannot open */ }
            }
            if (linkAction(result) === 'preview') {
              try {
                await preview.open({ sessionId: effectiveSessionId }, result, current.signal);
                if (current.signal.aborted) return;
                setDone(true);
                if (tabId) queueMicrotask(() => { try { sidebarRight?.close?.(tabId); } catch { /* best-effort close */ } });
              } catch (cause) {
                if (current.signal.aborted) return;
                const outcome = previewFailure(cause);
                if (outcome === 'download') setFallback(result);
                else setLinkError(outcome);
              }
              return;
            }
            runtime.dispatchLink?.(effectiveSessionId, { alias, path: remotePath, ...(parsed?.line ? { line: parsed.line } : {}) }, { autoOpen: true });
            service.openTab({ type: kind }, { sessionId: effectiveSessionId });
            setDone(true);
            if (tabId) queueMicrotask(() => { try { sidebarRight?.close?.(tabId); } catch { /* best-effort close */ } });
          }).catch(cause => {
            if (!current.signal.aborted) setLinkError(errorKey(cause));
          }).finally(() => {
            if (!current.signal.aborted) setResolving(false);
          });
        }

        useEffect(() => {
          if (!visible || !config?.available || loading || !remotePath || resolving || done || linkError || fallback) return;
          const direct = pickedAlias
            ? match.authorizedMatches.find(entry => entry.alias === pickedAlias)
            : (match.authorizedMatches.length === 1 ? match.authorizedMatches[0] : null);
          if (!direct) return;
          const key = `${effectiveSessionId}|${direct.alias}|${direct.root}|${remotePath}`;
          if (attempted.current === key) return;
          attempted.current = key;
          openForHost(direct.alias);
        }, [visible, config, remotePath, resolving, done, linkError, fallback, pickedAlias, match, effectiveSessionId]);

        if (!parsed || !effectiveSessionId) {
          return h('section', { className: 'brssh', 'aria-label': t('remoteLinkTitle') }, style(), status(t, 'error_invalid', true));
        }

        return h('section', { className: 'brssh', 'aria-label': t('remoteLinkTitle') }, style(),
          h('div', { className: 'brssh-bar' }, h('strong', null, t('remoteLinkTitle'))),
          h('p', null, h('code', null, remotePath)),
          status(t, resolving ? 'openingPreview' : linkError, Boolean(linkError && !resolving)),
          status(t, error ?? (!config ? 'loading' : !config.available ? 'error_unavailable' : null), Boolean(error || (config && !config.available))),
          error || (config && !config.available) ? btn(t('retry'), () => runtime.loadConfig?.(effectiveSessionId)) : null,
          fallback ? h('section', { className: 'brssh-box', 'aria-label': t('download') },
            h('p', null, t('previewFallback')),
            h('div', { className: 'brssh-bar' },
              download(runtime.api, t, { ...scoped(fallback), sessionId: effectiveSessionId }),
              btn(t('openInRemoteTree'), () => {
                runtime.dispatchLink?.(effectiveSessionId, { alias: fallback.alias, path: parent(fallback.path) }, { autoOpen: true });
                service.openTab({ type: kind }, { sessionId: effectiveSessionId });
              }))) : null,
          config?.available && !resolving && !fallback ? h(React.Fragment, null,
            match.unlockedHosts.length === 0 ? (
              rootsForm && config.access?.valid && config.access.policyValid && config.access.allHosts.length > 0
                ? h(QuickRootGrant, {
                    key: 'locked:' + config.access.allHosts.join(',') + ':' + remotePath + ':' + (parsed?.line ?? 0),
                    form: rootsForm,
                    hosts: config.access.allHosts,
                    initialAlias: pickedAlias ?? config.access.allHosts[0],
                    path: remotePath,
                    line: parsed?.line,
                    access: config.access,
                    t,
                    onGranted: granted => {
                      attempted.current = null;
                      setLinkError(null);
                      setPickedAlias(granted.alias);
                      runtime.invalidateSessions?.(effectiveSessionId);
                      runtime.loadConfig?.(effectiveSessionId);
                    },
                  })
                : h(React.Fragment, null,
                    status(t, 'noHostsForLink'),
                    config.access ? h(HostAccessPanel, {
                      key: (config.access.workspaceKey ?? 'none') + ':' + effectiveSessionId,
                      form: rootsForm,
                      access: config.access,
                      t,
                      onUpdated: () => {
                        attempted.current = null;
                        setLinkError(null);
                        runtime.invalidateSessions?.(effectiveSessionId);
                        runtime.loadConfig?.(effectiveSessionId);
                      },
                    }) : null)
            ) : null,
            match.authorizedMatches.length > 1 && !pickedAlias ? h('section', { className: 'brssh-box' },
              h('p', null, t('chooseMatchedHost')),
              h('div', { className: 'brssh-bar' }, match.authorizedMatches.map(entry =>
                btn(entry.alias, () => { setPickedAlias(entry.alias); openForHost(entry.alias); })))) : null,
            match.authorizedMatches.length === 0 && match.unlockedHosts.length > 0 ? h(QuickRootGrant, {
              key: match.unlockedHosts.join(',') + ':' + remotePath + ':' + (parsed?.line ?? 0),
              form: rootsForm,
              hosts: match.unlockedHosts,
              initialAlias: pickedAlias ?? match.unlockedHosts[0],
              path: remotePath,
              line: parsed?.line,
              access: config.access,
              t,
              onGranted: granted => {
                attempted.current = null;
                setLinkError(null);
                setPickedAlias(granted.alias);
                runtime.invalidateSessions?.(effectiveSessionId);
                runtime.loadConfig?.(effectiveSessionId);
              },
            }) : null) : null);
      };
    }

    function createInbox(runtime, service, t) {
      const isDocHidden = () => typeof document !== 'undefined' && document?.hidden === true;
      return function LinkInbox() {
        const config = useSyncExternalStore(runtime.subscribe, () => runtime.snapshot().config);
        const sessionId = useSyncExternalStore(service.subscribeState, () => service.getSnapshot().sessionId);
        const [item, setItem] = useState(null);
        const [message, setMessage] = useState(null);
        const [busy, setBusy] = useState(false);
        const [pageHidden, setPageHidden] = useState(isDocHidden);
        const settling = useRef();
        const port = config?.desktopLinkPort;
        const enabled = config?.bridgeAvailable === true && validPort(port);
        useEffect(() => () => { settling.current?.abort(); }, []);
        useEffect(() => {
          if (typeof document === 'undefined' || typeof document?.addEventListener !== 'function') return;
          const onVisibility = () => setPageHidden(document.hidden === true);
          document.addEventListener('visibilitychange', onVisibility);
          return () => document.removeEventListener('visibilitychange', onVisibility);
        }, []);
        useEffect(() => {
          if (item || !enabled || pageHidden) return;
          const controller = new AbortController();
          let retry;
          async function next() {
            if (isDocHidden()) return;
            try {
              const response = await fetch(runtime.api.url('inbox'), { ...request, signal: controller.signal });
              if (controller.signal.aborted) return;
              if (response.status === 200) {
                const value = await response.json();
                if (!codec.locator(value?.alias, value?.path) || typeof value.id !== 'string') fail('invalid');
                if (!controller.signal.aborted) { setMessage(null); setItem(value); }
                return;
              }
              if (response.status !== 204) fail('unavailable');
              retry = setTimeout(next, 350);
            } catch {
              if (!controller.signal.aborted && !isDocHidden()) retry = setTimeout(next, 5000);
            }
          }
          void next();
          return () => { controller.abort(); clearTimeout(retry); };
        }, [item, enabled, pageHidden]);

        async function settle(accept) {
          if (!item || settling.current || (accept && (!sessionId || !service.isTabEnabled(kind)))) return;
          const href = accept ? codec.format(item, port) : null;
          if (accept && !href) { setMessage('error_invalid'); return; }
          const current = settling.current = new AbortController();
          setBusy(true);
          try {
            const response = await fetch(runtime.api.url('inbox', { id: item.id }), { ...request, method: 'POST', signal: current.signal });
            if (current.signal.aborted) return;
            if (response.status === 409) { setMessage('stale'); setItem(null); return; }
            if (response.status !== 204) fail('unavailable');
            if (accept) {
              runtime.receipts.set(sessionId, { id: item.id, href });
              runtime.dispatchLink?.(sessionId, item, { autoOpen: true });
              service.openTab({ type: kind, url: href, meta: { inboxReceipt: item.id } }, { sessionId });
            }
            setMessage(null);
            setItem(null);
          } catch { if (!current.signal.aborted) setMessage('unavailable'); }
          finally { settling.current = undefined; if (!current.signal.aborted) setBusy(false); }
        }

        if (!item || !enabled) return null;
        return h('section', { role: 'region', 'aria-label': t('review'), className: 'brssh brssh-popup' }, style(),
          h('strong', null, t('review')), targetDetails(t, item),
          status(t, message ?? (!sessionId ? 'chooseSession' : !config.available ? 'noRoots' : null)),
          h('div', { className: 'brssh-bar' },
            btn(t('dismiss'), () => void settle(false), busy),
            btn(t('open'), () => void settle(true), busy || !sessionId, { className: 'brssh-primary' })));
      };
    }

    function stopTakenOverLinkClick(event, runtime, service) {
      if (!desktop || !event?.defaultPrevented) return false;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
      if (service?.isTabEnabled?.(kind) === false) return false;
      const target = event.target;
      const anchor = typeof target?.closest === 'function' ? target.closest('a[href]')
        : target?.parentElement?.closest?.('a[href]');
      if (!anchor) return false;
      const parsed = runtime.parseLink(anchor.href);
      if (parsed === null) return false;
      event.stopPropagation();
      const activeSessionId = service?.getSnapshot?.()?.sessionId;
      if (activeSessionId) runtime.dispatchLink?.(activeSessionId, parsed, { autoOpen: true });
      return true;
    }

    function handleInAppLinkClick(event, runtime, service) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
      if (service?.isTabEnabled?.(kind) === false) return false;
      const target = event.target;
      const anchor = typeof target?.closest === 'function' ? target.closest('a[href]')
        : target?.parentElement?.closest?.('a[href]');
      if (!anchor) return false;
      const activeSessionId = service?.getSnapshot?.()?.sessionId;
      if (event.defaultPrevented) {
        const parsed = runtime.parseLink(anchor.href);
        if (parsed !== null) {
          if (activeSessionId) runtime.dispatchLink?.(activeSessionId, parsed, { autoOpen: true });
          if (desktop) event.stopPropagation();
          return true;
        }
        return false;
      }
      const sshTarget = parseSshLink(anchor.href);
      if (!sshTarget || !activeSessionId) return false;
      event.preventDefault();
      event.stopPropagation();
      runtime.dispatchLink?.(activeSessionId, sshTarget, { autoOpen: true });
      service.openTab?.({ type: kind }, { sessionId: activeSessionId });
      return true;
    }

    return {
      inject: ['betterSidebar', 'locale', 'slots', 'layout', 'configForms', 'sidebarRight'],
      apply(ctx) {
        const t = ctx.locale.bind(ns);
        const service = ctx.betterSidebar;
        const runtime = createRuntime(service);
        const preview = createPreviewClient(service, ctx.sidebarRight);
        const configForms = ctx.configForms;
        let sessionById = {};
        const getSessionCwd = id => sessionById?.[id]?.cwd;
        ctx.effect(() => () => preview.dispose());
        ctx.effect(() => ctx.locale.register(ns, dictionaries));
        ctx.effect(() => {
          runtime.loadConfig();
          const guard = event => {
            if (!runtime.drafts.size) return;
            event.preventDefault();
            event.returnValue = '';
          };
          const linkRoot = typeof document !== 'undefined' ? (document.documentElement ?? document) : null;
          const onLinkClick = event => {
            if (desktop && stopTakenOverLinkClick(event, runtime, service)) return;
            handleInAppLinkClick(event, runtime, service);
          };
          window.addEventListener('beforeunload', guard);
          linkRoot?.addEventListener?.('click', onLinkClick, true);
          return () => {
            linkRoot?.removeEventListener?.('click', onLinkClick, true);
            window.removeEventListener('beforeunload', guard);
            runtime.dispose();
          };
        });
        ctx.inject?.(['sessions'], sessionCtx => {
          const list = sessionCtx.sessions.list;
          const syncSessions = () => {
            const snapshot = list.getSnapshot();
            if (snapshot?.byId) sessionById = snapshot.byId;
            if (!snapshot?.byId || !Object.keys(snapshot.byId).length) return;
            const live = new Set(Object.keys(snapshot.byId));
            const active = service.getSnapshot().sessionId;
            if (active) live.add(active);
            runtime.dropSessions(live);
          };
          syncSessions();
          sessionCtx.effect(() => list.subscribe(syncSessions));
        });
        ctx.effect(() => service.registerTab({
          id: kind, title: () => t('title'), description: () => t('description'), icon, order: 45, single: true,
          urlTarget: url => runtime.parseLink(url.href) !== null,
          component: createRemoteCard(runtime, service, t, () => ctx.layout.selectPanel('ssh'), configForms, preview),
        }));
        ctx.effect(() => service.registerTab({
          id: editorKind, hidden: true, single: true, title: () => t('editorTitle'), icon,
          component: createEditor(runtime, t),
        }));
        ctx.inject?.(['sidebarRightTabs', 'sidebarRight'], nativeCtx => {
          const tabsRegistry = nativeCtx.sidebarRightTabs ?? nativeCtx.get?.('sidebarRightTabs');
          const right = nativeCtx.sidebarRight ?? nativeCtx.get?.('sidebarRight');
          if (typeof tabsRegistry?.register !== 'function') return;
          const Launcher = createRemoteNativeLauncher(runtime, service, t, configForms, preview, right);
          nativeCtx.effect(() => {
            const disposers = [];
            try {
              disposers.push(tabsRegistry.register({
                id: nativeRemoteKind,
                kind: nativeRemoteKind,
                keepMounted: false,
                priority: 'extension',
                patterns: ['dsh-resource://file/session/**', 'dsh-resource://file/absolute/**'],
                canOpen: address => canOpenRemoteAddress(address, runtime, service, defaultWindowsHost, getSessionCwd),
                title: address => {
                  const parsed = parseNativeFileAddress(address);
                  return parsed ? basename(parsed.path) : t('remoteLinkTitle');
                },
              }));
              disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
                name: 'sidebar.right.pane.tab',
                key: nativeRemoteKind,
                inject: sessionId => ({ sessionId }),
              }, Launcher)));
            } catch (error) {
              for (const dispose of disposers.reverse()) dispose?.();
              throw error;
            }
            return () => { for (const dispose of disposers.reverse()) dispose?.(); };
          });
        });
        if (desktop) ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: ns, order: 15,
        }, createInbox(runtime, service, t)));
      },
    };
  },
});
