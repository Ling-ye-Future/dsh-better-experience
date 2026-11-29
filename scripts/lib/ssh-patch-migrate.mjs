import YAML from 'yaml';

function findTopLevelEntryBlocks(lines) {
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^- id:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/.exec(lines[i]);
    if (!match) continue;
    const id = match[1];
    let end = i + 1;
    while (end < lines.length && !/^-\s/.test(lines[end])) {
      end += 1;
    }
    blocks.push({ id, start: i, end });
    i = end - 1;
  }
  return blocks;
}

function mergeDictOfStringArrays(legacyDict, activeDict) {
  const out = {};
  for (const src of [legacyDict, activeDict]) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (!Array.isArray(v)) continue;
      const existing = out[k] ?? [];
      out[k] = [...new Set([...existing, ...v.filter(x => typeof x === 'string')])];
    }
  }
  return out;
}

function mergeHostPolicyDict(legacyDict, activeDict) {
  const out = {};
  if (legacyDict && typeof legacyDict === 'object' && !Array.isArray(legacyDict)) {
    for (const [k, v] of Object.entries(legacyDict)) {
      if (Array.isArray(v)) out[k] = [...new Set(v.filter(x => typeof x === 'string'))];
    }
  }
  if (activeDict && typeof activeDict === 'object' && !Array.isArray(activeDict)) {
    for (const [k, v] of Object.entries(activeDict)) {
      if (!Array.isArray(v)) continue;
      // Only let active override legacy when active has non-empty list or legacy had nothing
      if (v.length > 0 || !(k in out)) {
        out[k] = [...new Set(v.filter(x => typeof x === 'string'))];
      }
    }
  }
  return out;
}

/**
 * Surgically migrate orphaned `- id: local-dsh-better-ssh` config to `- id: exp-better-ssh`
 * in a profile's `cordis.patch.yml` when standalone `@local/dsh-better-ssh` is not installed,
 * without touching or reformatting any other lines/comments in the file.
 */
export function migrateOrphanedSshPatchConfig(patchText, hasStandaloneSsh = false) {
  if (hasStandaloneSsh || typeof patchText !== 'string' || !patchText) {
    return { changed: false, text: patchText };
  }
  const eol = patchText.includes('\r\n') ? '\r\n' : '\n';
  const lines = patchText.split(/\r?\n/);
  const blocks = findTopLevelEntryBlocks(lines);
  const legacyBlock = blocks.find(b => b.id === 'local-dsh-better-ssh');
  if (!legacyBlock) {
    return { changed: false, text: patchText };
  }

  const expBlock = blocks.find(b => b.id === 'exp-better-ssh');
  if (!expBlock) {
    const nextLines = [...lines];
    nextLines[legacyBlock.start] = nextLines[legacyBlock.start].replace(
      /^(- id:\s*['"]?)local-dsh-better-ssh(['"]?)/,
      '$1exp-better-ssh$2',
    );
    return { changed: true, text: nextLines.join(eol) };
  }

  // Both blocks exist: parse only these two blocks, merge config into exp-better-ssh, and drop orphaned block
  const yamlOpts = { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: str => str }] };
  const legacyEntry = YAML.parse(lines.slice(legacyBlock.start, legacyBlock.end).join('\n'), yamlOpts)?.[0] ?? {};
  const expEntry = YAML.parse(lines.slice(expBlock.start, expBlock.end).join('\n'), yamlOpts)?.[0] ?? {};
  const lCfg = legacyEntry?.config ?? {};
  const eCfg = expEntry?.config ?? {};

  const mergedConfig = {
    ...lCfg,
    ...eCfg,
  };
  const roots = mergeDictOfStringArrays(lCfg.roots, eCfg.roots);
  const workspaceHosts = mergeHostPolicyDict(lCfg.workspaceHosts, eCfg.workspaceHosts);
  const sessionHosts = mergeHostPolicyDict(lCfg.sessionHosts, eCfg.sessionHosts);
  const sessionExcludedHosts = mergeHostPolicyDict(lCfg.sessionExcludedHosts, eCfg.sessionExcludedHosts);
  if (Object.keys(roots).length) mergedConfig.roots = roots;
  if (Object.keys(workspaceHosts).length) mergedConfig.workspaceHosts = workspaceHosts;
  if (Object.keys(sessionHosts).length) mergedConfig.sessionHosts = sessionHosts;
  if (Object.keys(sessionExcludedHosts).length) mergedConfig.sessionExcludedHosts = sessionExcludedHosts;

  const mergedEntry = {
    ...expEntry,
    id: 'exp-better-ssh',
    name: expEntry.name ?? legacyEntry.name ?? '@local/dsh-better-ssh',
    ...(Object.keys(mergedConfig).length ? { config: mergedConfig } : {}),
  };
  const renderedExpLines = YAML.stringify([mergedEntry]).trimEnd().split('\n');

  const outLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i === legacyBlock.start) {
      i = legacyBlock.end - 1;
      continue;
    }
    if (i === expBlock.start) {
      outLines.push(...renderedExpLines);
      i = expBlock.end - 1;
      continue;
    }
    outLines.push(lines[i]);
  }
  return { changed: true, text: outLines.join(eol) };
}
