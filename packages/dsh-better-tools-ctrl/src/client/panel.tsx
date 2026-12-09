import { useEffect } from 'react';
import { ensureStyles } from '@local/dsh-better-shared/client';
import stylesCss from './styles.css';
import {
  CapabilityPanel as RawCapabilityPanel,
  type CapabilityPanelProps,
  resolveEffectiveWorkspace,
  resolveGroupOpen,
} from './components/CapabilityPanel.js';
import {
  SettingsSection as RawSettingsSection,
  type SettingsSectionProps,
} from './components/SettingsSection.js';
import { TriStateControl, type TriStateControlProps } from './components/TriStateControl.js';

const PLUGIN_ID = '@local/dsh-better-tools-ctrl';

function injectPanelStyles(): void {
  ensureStyles(PLUGIN_ID, stylesCss);
}

export function CapabilityPanel(props: CapabilityPanelProps) {
  useEffect(injectPanelStyles, []);
  return <RawCapabilityPanel {...props} />;
}

export function SettingsSection(props: SettingsSectionProps) {
  useEffect(injectPanelStyles, []);
  return <RawSettingsSection {...props} />;
}

export {
  TriStateControl,
  resolveEffectiveWorkspace,
  resolveGroupOpen,
  type CapabilityPanelProps,
  type SettingsSectionProps,
  type TriStateControlProps,
};
