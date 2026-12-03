import { useMemo } from 'react';

export function encodeRouteValue(route) {
  if (!route || !route.provider || !route.model) return '';
  return `${route.provider}:::${route.model}`;
}

export function decodeRouteValue(val) {
  if (!val || typeof val !== 'string' || !val.includes(':::')) return null;
  const [provider, ...rest] = val.split(':::');
  const model = rest.join(':::');
  return provider && model ? { provider: provider.trim(), model: model.trim() } : null;
}

export function buildModelOptionGroups(catalog, recentGroupLabel = 'Recent session models') {
  const groups = [];
  const seen = new Set();

  for (const p of catalog?.providers || []) {
    const items = [];
    for (const m of p?.models || []) {
      const val = encodeRouteValue({ provider: p.provider, model: m.id });
      if (!val || seen.has(val)) continue;
      seen.add(val);
      items.push({ value: val, label: `${p.label || p.provider} / ${m.name || m.id}` });
    }
    if (items.length > 0) {
      groups.push({ label: p.label || p.provider, items });
    }
  }

  const recentItems = [];
  for (const r of catalog?.recentRoutes || []) {
    const val = encodeRouteValue(r);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    recentItems.push({ value: val, label: `${r.provider} / ${r.model}` });
  }
  if (recentItems.length > 0) {
    groups.push({ label: recentGroupLabel, items: recentItems });
  }

  return groups;
}

/**
 * Shared model route `<select>` preserving stale custom routes across plugins.
 */
export function ModelRouteSelect({
  id,
  value = '',
  onChange,
  onFocus,
  allModelOptions = [],
  followLabel,
  className,
  compact = false,
  ariaLabel,
  disabled = false,
}) {
  const hasCurrentInCatalog = useMemo(
    () => !value || allModelOptions.some(g => g.items.some(i => i.value === value)),
    [value, allModelOptions],
  );
  const selectClass = className || (compact ? 'dad-select dad-select-compact' : 'dad-select');

  return (
    <select
      id={id}
      className={selectClass}
      value={value}
      aria-label={ariaLabel}
      disabled={disabled}
      onFocus={onFocus}
      onChange={e => onChange?.(e.target.value)}
    >
      <option value="">{followLabel}</option>
      {!hasCurrentInCatalog && (
        <option value={value}>{value.replace(':::', ' / ')}</option>
      )}
      {allModelOptions.map(group => (
        <optgroup key={group.label} label={group.label}>
          {group.items.map(item => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
