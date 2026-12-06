import {
  type ResolvedItemState,
  type ScopeLevel,
  type TriState,
} from '../../shared/types.js';
import { originBadgeText, translate, type UiLang } from '../i18n.js';

export interface TriStateControlProps {
  state: ResolvedItemState;
  scope: ScopeLevel;
  lang: UiLang;
  disabled?: boolean;
  onChange: (next: TriState) => void;
}

export function TriStateControl({
  state,
  scope,
  lang,
  disabled = false,
  onChange,
}: TriStateControlProps) {
  const inheritLabel =
    scope === 'global'
      ? translate(lang, 'state.default')
      : translate(lang, 'state.inherit');

  const badgeTone =
    state.localState === 'allow'
      ? 'green'
      : state.localState === 'deny'
        ? 'red'
        : state.origin === 'parent-session'
          ? 'amber'
          : state.origin === 'workspace' || state.origin === 'global'
            ? 'accent'
            : undefined;

  return (
    <div className="dtc-tristate-wrap">
      <span
        className="dtc-pill"
        data-tone={badgeTone}
        title={originBadgeText(state, scope, lang)}
      >
        {originBadgeText(state, scope, lang)}
      </span>
      <div className="dtc-tristate" role="group">
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="inherit"
          data-selected={state.localState === 'inherit'}
          disabled={disabled}
          onClick={() => onChange('inherit')}
        >
          {inheritLabel}
        </button>
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="allow"
          data-selected={state.localState === 'allow'}
          disabled={disabled}
          onClick={() => onChange('allow')}
        >
          {translate(lang, 'state.allow')}
        </button>
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="deny"
          data-selected={state.localState === 'deny'}
          disabled={disabled}
          onClick={() => onChange('deny')}
        >
          {translate(lang, 'state.deny')}
        </button>
      </div>
    </div>
  );
}
