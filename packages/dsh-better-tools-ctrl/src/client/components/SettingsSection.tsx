import { useRef, useState } from 'react';
import {
  type ControlStateSnapshot,
  type ScopeLevel,
  type WorkspaceSummary,
} from '../../shared/types.js';
import { type ControlApiClient } from '../api.js';
import { translate, type UiLang } from '../i18n.js';
import { CapabilityPanel } from './CapabilityPanel.js';

export interface SettingsSectionProps {
  api: ControlApiClient;
  lang: UiLang;
  initialSnapshot?: ControlStateSnapshot;
}

export function SettingsSection({ api, lang, initialSnapshot }: SettingsSectionProps) {
  const [selectedScope, setSelectedScope] = useState<ScopeLevel>('global');
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | undefined>(undefined);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>(initialSnapshot?.workspaces ?? []);
  const [newWorkspacePath, setNewWorkspacePath] = useState('');
  const [notice, setNotice] = useState<{ tone: 'green' | 'red'; text: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleAddWorkspace = async () => {
    const trimmed = newWorkspacePath.trim();
    if (!trimmed) return;
    try {
      const result = await api.addWorkspace(trimmed);
      setWorkspaces(result.workspaces);
      setNewWorkspacePath('');
      setSelectedScope('workspace');
      setSelectedWorkspace(result.key);
      setNotice(null);
    } catch (err) {
      setNotice({
        tone: 'red',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleRemoveWorkspace = async (key: string) => {
    try {
      const result = await api.removeWorkspace(key);
      setWorkspaces(result.workspaces);
      if (selectedWorkspace === key) {
        setSelectedScope('global');
        setSelectedWorkspace(undefined);
      }
    } catch (err) {
      setNotice({
        tone: 'red',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleExport = async () => {
    try {
      const doc = await api.exportRules();
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'dsh-better-tools-ctrl-rules.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setNotice({
        tone: 'red',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      await api.importRules(parsed);
      setNotice({ tone: 'green', text: translate(lang, 'settings.importOk') });
      setRefreshTick((n) => n + 1);
    } catch {
      setNotice({ tone: 'red', text: translate(lang, 'settings.importErr') });
    }
  };

  return (
    <div className="dtc-root dtc-settings" style={{ height: 'auto' }}>
      <div className="dtc-settings-head">
        <div>
          <h3 className="dtc-settings-title">{translate(lang, 'settings.title')}</h3>
          <p className="dtc-settings-desc">{translate(lang, 'settings.desc')}</p>
        </div>
        <div className="dtc-group-actions">
          <button type="button" className="dtc-btn" onClick={() => void handleExport()}>
            {translate(lang, 'action.export')}
          </button>
          <button
            type="button"
            className="dtc-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            {translate(lang, 'action.import')}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportFile(file);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {notice ? (
        <div
          className="dtc-banner"
          style={{
            color: notice.tone === 'green' ? 'var(--dtc-green)' : 'var(--dtc-red)',
          }}
        >
          {notice.text}
        </div>
      ) : null}

      <div className="dtc-settings-grid">
        <div className="dtc-settings-nav">
          <button
            type="button"
            className="dtc-nav-item"
            data-active={selectedScope === 'global'}
            onClick={() => {
              setSelectedScope('global');
              setSelectedWorkspace(undefined);
            }}
          >
            <span>{translate(lang, 'settings.globalItem')}</span>
          </button>

          <div
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--dtc-text-tertiary)',
              marginTop: 6,
            }}
          >
            {translate(lang, 'settings.workspacesTitle')}
          </div>

          <div style={{ display: 'flex', gap: 4 }}>
            <input
              type="text"
              className="dtc-search"
              style={{ flex: 1, minWidth: 0 }}
              value={newWorkspacePath}
              onChange={(e) => setNewWorkspacePath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAddWorkspace();
              }}
              placeholder={translate(lang, 'settings.workspacePlaceholder')}
            />
            <button
              type="button"
              className="dtc-btn dtc-btn-primary"
              onClick={() => void handleAddWorkspace()}
            >
              +
            </button>
          </div>

          {workspaces.length === 0 ? (
            <div className="dtc-desc" style={{ whiteSpace: 'normal', padding: '4px 2px' }}>
              {translate(lang, 'settings.noWorkspaces')}
            </div>
          ) : (
            workspaces.map((ws) => (
              <div
                key={ws.key}
                style={{ display: 'flex', alignItems: 'center', gap: 4 }}
              >
                <button
                  type="button"
                  className="dtc-nav-item"
                  style={{ flex: 1, minWidth: 0 }}
                  data-active={selectedScope === 'workspace' && selectedWorkspace === ws.key}
                  title={ws.key}
                  onClick={() => {
                    setSelectedScope('workspace');
                    setSelectedWorkspace(ws.key);
                  }}
                >
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {ws.displayName}
                  </span>
                  {ws.overrideCount > 0 ? (
                    <span className="dtc-tab-count">{ws.overrideCount}</span>
                  ) : null}
                </button>
                {ws.hasRules ? (
                  <button
                    type="button"
                    className="dtc-btn dtc-btn-xs"
                    title={translate(lang, 'action.removeWorkspace')}
                    onClick={() => void handleRemoveWorkspace(ws.key)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>

        <div className="dtc-settings-pane">
          <CapabilityPanel
            key={`${selectedScope}:${selectedWorkspace ?? ''}:${refreshTick}`}
            api={api}
            mode="settings"
            lang={lang}
            scope={selectedScope}
            {...(selectedScope === 'workspace' && selectedWorkspace
              ? { workspacePath: selectedWorkspace }
              : {})}
            {...(initialSnapshot && selectedScope === 'global' && refreshTick === 0
              ? { initialSnapshot }
              : {})}
            onWorkspacesUpdated={setWorkspaces}
          />
        </div>
      </div>
    </div>
  );
}
