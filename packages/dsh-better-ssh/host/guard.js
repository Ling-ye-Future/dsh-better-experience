import { effectiveHosts } from './policy.js';

const singleKeys = ['alias', 'host', 'target', 'server'];
const multiKeys = ['aliases', 'hosts', 'targets', 'servers'];
const auxKeys = ['jumpHost', 'via', 'proxyJump'];
const controlActions = new Set(['list', 'stop', 'close', 'remove', 'status']);

export function classifySshTool(name) {
  if (typeof name !== 'string' || !name) return null;
  if (name === 'remote_file_link') return 'link';
  if (!/(?:^|[:/])(?:dsh[_-])?ssh(?:$|[_:-])/i.test(name)) return null;
  if (/(?:^|[:/_-])ssh[_-](?:list|hosts|status)$/i.test(name)) return 'list';
  if (/(?:^|[:/_-])ssh[_-](?:cluster|exec[_-]multi|batch|broadcast|multi)$/i.test(name)) return 'cluster';
  if (/(?:^|[:/_-])ssh[_-](?:forward|port[_-]forward|tunnels?)$/i.test(name)) return 'forward';
  if (/(?:^|[:/_-])ssh[_-](?:exec|run|upload|download|sftp|copy|cat|read|write|stat|ls|shell|pty|connect|test)$/i.test(name)) return 'single';
  return 'other';
}

function collectExplicitHosts(args) {
  const found = [];
  let sawTargetField = false;
  let invalidTarget = false;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { found, sawTargetField, invalidTarget };
  }
  for (const key of singleKeys) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
    sawTargetField = true;
    if (typeof args[key] === 'string' && args[key].trim()) found.push(args[key].trim());
    else invalidTarget = true;
  }
  for (const key of multiKeys) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
    sawTargetField = true;
    if (Array.isArray(args[key]) && args[key].length > 0 && args[key].every(v => typeof v === 'string' && v.trim())) {
      for (const value of args[key]) found.push(value.trim());
    } else {
      invalidTarget = true;
    }
  }
  for (const key of auxKeys) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
    if (typeof args[key] === 'string' && args[key].trim()) found.push(args[key].trim());
    else invalidTarget = true;
  }
  return { found: [...new Set(found)], sawTargetField, invalidTarget };
}

function matchClusterHosts(args, ssh) {
  if (!ssh || ssh.apiVersion !== 1 || typeof ssh.hosts?.list !== 'function') return null;
  const list = ssh.hosts.list();
  if (!Array.isArray(list) || !list.length) return null;
  const envFilter = typeof args?.environment === 'string' && args.environment.trim() ? args.environment.trim() : null;
  const rawTags = args?.tags ?? (typeof args?.tag === 'string' ? [args.tag] : undefined);
  const tagFilter = Array.isArray(rawTags) ? rawTags.filter(tag => typeof tag === 'string' && tag.trim()).map(tag => tag.trim()) : null;
  const matched = [];
  for (const entry of list) {
    if (!entry || typeof entry.alias !== 'string' || !entry.alias) continue;
    if (envFilter && entry.environment !== envFilter) continue;
    if (tagFilter && tagFilter.length) {
      const hostTags = Array.isArray(entry.tags) ? entry.tags : [];
      if (!tagFilter.every(tag => hostTags.includes(tag))) continue;
    }
    matched.push(entry.alias);
  }
  return matched.length ? [...new Set(matched)] : null;
}

export function extractTargetHosts(kind, args, ssh) {
  const { found, sawTargetField, invalidTarget } = collectExplicitHosts(args);
  if (invalidTarget) return { mode: 'invalid', hosts: [] };
  if (kind === 'link') {
    const alias = typeof args?.alias === 'string' && args.alias.trim() ? args.alias.trim() : null;
    return alias ? { mode: 'explicit', hosts: [alias] } : { mode: 'missing', hosts: [] };
  }
  if (kind === 'list') {
    return found.length ? { mode: 'explicit', hosts: found } : { mode: 'list', hosts: [] };
  }
  if (kind === 'forward') {
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (!sawTargetField && controlActions.has(action)) return { mode: 'control', hosts: [] };
    return found.length ? { mode: 'explicit', hosts: found } : { mode: 'missing', hosts: [] };
  }
  if (kind === 'cluster') {
    if (sawTargetField) return found.length ? { mode: 'explicit', hosts: found } : { mode: 'invalid', hosts: [] };
    const matched = matchClusterHosts(args, ssh);
    return matched ? { mode: 'explicit', hosts: matched } : { mode: 'unresolvable', hosts: [] };
  }
  return found.length ? { mode: 'explicit', hosts: found } : { mode: 'missing', hosts: [] };
}

function evaluateDecision(name, args, config, ssh, scope) {
  const kind = classifySshTool(name);
  if (!kind) return undefined;
  if (!scope?.valid) {
    return 'SSH access is locked: unable to verify the current workspace or session scope.';
  }
  const allowed = effectiveHosts(config, scope);
  if (!allowed.size) {
    return 'SSH access is locked for this workspace/session (no SSH hosts are unlocked). Ask the user to unlock SSH hosts in the Remote files panel.';
  }
  const allowedList = [...allowed].sort().join(', ');
  const extracted = extractTargetHosts(kind, args, ssh);
  if (extracted.mode === 'list' || extracted.mode === 'control') return undefined;
  if (extracted.mode !== 'explicit' || !extracted.hosts.length) {
    return `SSH tool "${name}" requires explicit allowed host alias(es). Allowed SSH hosts for this session: ${allowedList}.`;
  }
  const blocked = extracted.hosts.filter(alias => !allowed.has(alias));
  if (blocked.length) {
    return `SSH host(s) locked for this workspace/session: ${blocked.join(', ')}. Allowed SSH hosts: ${allowedList}.`;
  }
  return undefined;
}

export function createSshToolGuard({ config, getSsh, resolveScope }) {
  function evaluateSync(exec) {
    const name = exec?.name ?? exec?.tool?.name;
    if (!classifySshTool(name)) return undefined;
    const scope = resolveScope?.resolveExecutionSync?.(exec);
    return evaluateDecision(name, exec?.arguments ?? exec?.args, config, getSsh?.(), scope);
  }

  async function evaluateAsync(exec) {
    const name = exec?.name ?? exec?.tool?.name;
    if (!classifySshTool(name)) return undefined;
    const scope = await resolveScope?.resolveExecution?.(exec);
    return evaluateDecision(name, exec?.arguments ?? exec?.args, config, getSsh?.(), scope);
  }

  return { evaluateSync, evaluateAsync };
}
