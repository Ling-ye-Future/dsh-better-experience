import { memo } from 'react';
import {
  type CapabilityKind,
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
  onChange?: (next: TriState) => void;
  itemKind?: CapabilityKind;
  itemName?: string;
  onSetRule?: (kind: CapabilityKind, name: string, next: TriState) => void;
}

export const TriStateControl = memo(function TriStateControl({
  state,
  scope,
  lang,
  disabled = false,
  onChange,
  itemKind,
  itemName,
  onSetRule,
}: TriStateControlProps) {
  const inheritLabel =
    scope === 'global'
      ? translate(lang, 'state.default')
      : translate(lang, 'state.inherit');
  const badgeText = originBadgeText(state, scope, lang);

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

  const dispatch = (next: TriState) => {
    if (onSetRule && itemKind && itemName !== undefined) {
      onSetRule(itemKind, itemName, next);
      return;
    }
    onChange?.(next);
  };

  return (
    <div className="dtc-tristate-wrap">
      <span
        className="dtc-pill"
        data-tone={badgeTone}
        title={badgeText}
      >
        {badgeText}
      </span>
      <div className="dtc-tristate" role="group">
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="inherit"
          data-selected={state.localState === 'inherit'}
          disabled={disabled}
          onClick={() => dispatch('inherit')}
        >
          {inheritLabel}
        </button>
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="allow"
          data-selected={state.localState === 'allow'}
          disabled={disabled}
          onClick={() => dispatch('allow')}
        >
          {translate(lang, 'state.allow')}
        </button>
        <button
          type="button"
          className="dtc-tri-btn"
          data-val="deny"
          data-selected={state.localState === 'deny'}
          disabled={disabled}
          onClick={() => dispatch('deny')}
        >
          {translate(lang, 'state.deny')}
        </button>
      </div>
    </div>
  );
});
