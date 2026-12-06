import minimalistCss from '@local/dsh-better-shared/minimalist.css';
import en from '../locale/en.json';
import zh from '../locale/zh.json';
import css from './suite.css';

export const PLUGIN_ID = '@local/dsh-better-experience';
export const COMBINED_CSS = `${minimalistCss}\n${css}`;

export function createTranslator(rawT) {
  if (typeof rawT !== 'function') {
    return k => zh.ui[k] ?? en.ui[k] ?? k;
  }
  return (k) => {
    const out = rawT(k);
    if (out === undefined || out === null || out === k) {
      return zh.ui[k] ?? en.ui[k] ?? k;
    }
    return out;
  };
}
