import enLocale from '../../locale/en.json';
import zhLocale from '../../locale/zh.json';
import {
  type OriginLevel,
  type PurposeCategoryId,
  type ResolvedItemState,
  type ScopeLevel,
} from '../shared/types.js';

export type UiLang = 'zh' | 'en';

export const LOCALE_NAMESPACE = 'dsh-better-tools-ctrl';

export const MESSAGES: Record<UiLang, Record<string, string>> = {
  zh: zhLocale.ui,
  en: enLocale.ui,
};

export const PURPOSE_LABELS: Record<PurposeCategoryId, { zh: string; en: string }> = {
  filesystem: { zh: zhLocale.purpose.filesystem, en: enLocale.purpose.filesystem },
  search: { zh: zhLocale.purpose.search, en: enLocale.purpose.search },
  shell: { zh: zhLocale.purpose.shell, en: enLocale.purpose.shell },
  web: { zh: zhLocale.purpose.web, en: enLocale.purpose.web },
  agents: { zh: zhLocale.purpose.agents, en: enLocale.purpose.agents },
  planning: { zh: zhLocale.purpose.planning, en: enLocale.purpose.planning },
  'skills-plugins': { zh: zhLocale.purpose['skills-plugins'], en: enLocale.purpose['skills-plugins'] },
  other: { zh: zhLocale.purpose.other, en: enLocale.purpose.other },
};

function extractLocaleString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    for (const key of ['active', 'value', 'current', 'language', 'locale']) {
      const candidate = rec[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  }
  return undefined;
}

export function detectUiLang(rawLocale?: unknown): UiLang {
  const fromArg = extractLocaleString(rawLocale);
  const fromNav =
    typeof navigator !== 'undefined' ? extractLocaleString(navigator.language) : undefined;
  const candidate = fromArg ?? fromNav ?? 'zh-CN';
  return candidate.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function translate(lang: UiLang, key: string, params?: Record<string, string | number>): string {
  const template = MESSAGES[lang][key] ?? MESSAGES.en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    params[k] !== undefined ? String(params[k]) : `{${k}}`,
  );
}

export function purposeLabel(purposeId: PurposeCategoryId, lang: UiLang): string {
  return PURPOSE_LABELS[purposeId]?.[lang] ?? purposeId;
}

export function originBadgeText(
  state: ResolvedItemState,
  currentScope: ScopeLevel,
  lang: UiLang,
): string {
  if (state.localState !== 'inherit') {
    return translate(lang, 'origin.override');
  }
  if (state.viaServer && state.origin === currentScope) {
    return translate(lang, 'origin.viaServer');
  }
  const map: Record<OriginLevel, string> = {
    default: 'origin.default',
    global: 'origin.global',
    workspace: 'origin.workspace',
    'parent-session': 'origin.parent-session',
    session: 'origin.session',
  };
  const base = translate(lang, map[state.origin]);
  if (state.viaServer) {
    return `${base} · Server`;
  }
  return base;
}
