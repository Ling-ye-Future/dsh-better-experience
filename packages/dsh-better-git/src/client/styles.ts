/**
 * The panel's stylesheet, rendered in-tree.
 *
 * Two constraints shape this file.
 *
 * **No hard-coded color.** Every color is a DSH theme alias token
 * (`--dsw-alias-*`) or a design-platform variable (`--dsw-radius-*`,
 * `--dsw-font-family`, `--ds-font-family-code`, `--dsw-elevation-panel`), so the
 * panel follows the active light/dark theme with no branch of its own. A literal
 * hex would look correct in exactly one theme.
 *
 * **No host DOM.** The stylesheet is a `<style>` element rendered as part of the
 * component tree, so React inserts it where the panel is and removes it when the
 * panel unmounts.
 * @module @local/dsh-git-scm/client/styles
 */

export const GIT_SCM_CSS = `
.git-scm-root {
  position: relative;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  --git-scm-lane-width: 12px;
  /* Theme-derived lane palette: zero literal colours, automatic light/dark adaptation. */
  --git-scm-lane-color-0: var(--dsw-alias-brand-primary);
  --git-scm-lane-color-1: var(--dsw-alias-state-success-primary);
  --git-scm-lane-color-2: var(--dsw-alias-state-warn-primary);
  --git-scm-lane-color-3: color-mix(in oklab, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-state-error-primary));
  --git-scm-lane-color-4: color-mix(in oklab, var(--dsw-alias-brand-primary) 50%, var(--dsw-alias-state-success-primary));
  --git-scm-lane-color-5: color-mix(in oklab, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-state-error-primary));
}
.git-scm-root *, .git-scm-root *::before, .git-scm-root *::after { box-sizing: border-box; }
.git-scm-main { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.git-scm-main[hidden] { display: none; }

/* ---- title bar ---- */
.git-scm-titlebar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 5px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-titlebar-heading {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-live {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
}
.git-scm-live-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent);
}
.git-scm-auto {
  display: inline-flex;
  align-items: center;
  flex: none;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
}
.git-scm-iconbutton {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  cursor: pointer;
}
.git-scm-iconbutton:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.git-scm-iconbutton:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-iconbutton:disabled { color: var(--dsw-alias-label-caption); cursor: default; opacity: 0.55; }
.git-scm-iconbutton--active {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.git-scm-iconbutton--danger:hover:not(:disabled),
.git-scm-iconbutton--danger:focus-visible:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
}
.git-scm-iconbutton--spinning svg { animation: git-scm-spin 0.9s linear infinite; }
@keyframes git-scm-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .git-scm-iconbutton--spinning svg { animation: none; }
}

.git-scm-menu { position: relative; flex: none; }
.git-scm-menu-list {
  position: absolute;
  z-index: 20;
  top: calc(100% + 4px);
  right: 0;
  min-width: 190px;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--dsw-alias-bg-overlay);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  box-shadow: var(--dsw-elevation-panel);
}
.git-scm-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-menu-item:hover, .git-scm-menu-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.git-scm-menu-icon { flex: none; display: inline-flex; color: var(--dsw-alias-label-secondary); }
.git-scm-menu-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
}

/* ---- notices ---- */
.git-scm-scroll { flex: 1; min-height: 0; overflow: auto; }
.git-scm-notice {
  margin: 8px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
}
.git-scm-notice--error { border-color: var(--dsw-alias-state-error-primary); }
.git-scm-notice-title { display: block; color: var(--dsw-alias-label-primary); }
.git-scm-notice--error .git-scm-notice-title { color: var(--dsw-alias-state-error-primary); }
.git-scm-notice-hint { display: block; margin-top: 4px; color: var(--dsw-alias-label-tertiary); }
.git-scm-notice-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.git-scm-details { margin-top: 6px; }
.git-scm-details > summary { color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.git-scm-pre {
  margin: 6px 0 0;
  max-height: 240px;
  overflow: auto;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ---- buttons ---- */
.git-scm-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 3px 10px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.git-scm-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-button:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-button:disabled { color: var(--dsw-alias-label-caption); border-color: var(--dsw-alias-border-l2); cursor: default; }
.git-scm-button--primary {
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
  border-color: transparent;
}
.git-scm-button--primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); opacity: 0.9; }
.git-scm-button--primary:disabled { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-caption); opacity: 1; }
.git-scm-button--small { padding: 1px 7px; font-size: 11px; gap: 4px; }
.git-scm-button--ghost {
  padding: 1px 6px;
  border-color: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.git-scm-button--ghost:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.git-scm-button--active {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.git-scm-button--danger {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-foreground);
  border-color: transparent;
}
.git-scm-button--danger:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary); opacity: 0.9; }
.git-scm-button--danger:disabled { background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-caption); opacity: 1; }

/* ---- repository section ---- */
.git-scm-repo { border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.git-scm-repo-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 6px;
}
.git-scm-repo-bar:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-repo-header {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding: 6px 4px 6px 8px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-repo-header:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-repo-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.git-scm-chevron { flex: none; display: inline-flex; width: 12px; color: var(--dsw-alias-label-tertiary); transition: transform 0.15s ease; }
.git-scm-chevron--expanded { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .git-scm-chevron { transition: none; } }
.git-scm-repo-name { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.git-scm-repo-branch {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 45%;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-count {
  flex: none;
  min-width: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  text-align: center;
  font-size: 11px;
}
.git-scm-repo-body { padding: 0 8px 10px; }

/* ---- commit box (distinct from .git-scm-commit history rows!) ---- */
.git-scm-commit-box { display: flex; flex-direction: column; gap: 6px; padding: 6px 0 8px; }
.git-scm-commit-title-row {
  display: flex;
  align-items: stretch;
  gap: 4px;
}
.git-scm-commit-input {
  box-sizing: border-box;
  width: 100%;
  min-height: 30px;
  max-height: 180px;
  padding: 5px 8px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  resize: vertical;
}
.git-scm-commit-input[rows="1"] { min-height: 30px; resize: none; }
.git-scm-commit-description { min-height: 68px; }
.git-scm-commit-ai-btn {
  flex: none;
  height: auto;
  min-height: 30px;
  padding: 0 8px;
}
.git-scm-commit-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.git-scm-commit-body-toggle { flex: none; }
.git-scm-commit-description[hidden] { display: none; }
.git-scm-commit-suggestion {
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  padding: 8px;
  border-radius: var(--dsw-radius-sm);
  min-width: 0;
}
.git-scm-commit-suggestion p { margin: 0 0 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.git-scm-commit-suggestion pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 200px; overflow: auto; }
.git-scm-commit-privacy { border-color: var(--dsw-alias-error-primary, var(--dsw-alias-border-l3)); }
.git-scm-commit-privacy-title { color: var(--dsw-alias-error-primary, var(--dsw-alias-label-primary)) !important; font-weight: 600; }
.git-scm-commit-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.git-scm-commit-input:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-commit-input:disabled { color: var(--dsw-alias-label-caption); }
.git-scm-commit-actions { display: flex; align-items: center; gap: 6px; }
.git-scm-commit-submit { width: 100%; padding: 4px 10px; font-weight: 600; }
.git-scm-commit-hint { flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; }

/* ---- groups and rows ---- */
.git-scm-group { margin-top: 2px; }
.git-scm-group-header {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 2px;
  border-radius: var(--dsw-radius-xs);
}
.git-scm-group-header:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-group-label {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-group-actions {
  display: inline-flex;
  gap: 2px;
  flex: none;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.git-scm-group-header:hover .git-scm-group-actions,
.git-scm-group-header:focus-within .git-scm-group-actions {
  opacity: 1;
  pointer-events: auto;
}
.git-scm-group-actions .git-scm-iconbutton { width: 20px; height: 20px; }

.git-scm-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding-inline-start: calc(var(--git-scm-depth, 0) * 12px);
  border-radius: var(--dsw-radius-xs);
}
.git-scm-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-row-open {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex: 1;
  min-width: 0;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-row-open:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-badge {
  flex: none;
  width: 14px;
  text-align: center;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  font-weight: 700;
  color: var(--dsw-alias-label-secondary);
}
.git-scm-badge--added, .git-scm-badge--untracked { color: var(--dsw-alias-state-success-primary); }
.git-scm-badge--deleted, .git-scm-badge--conflicted { color: var(--dsw-alias-state-error-primary); }
.git-scm-badge--modified { color: var(--dsw-alias-state-warn-primary); }
.git-scm-badge--renamed, .git-scm-badge--copied { color: var(--dsw-alias-brand-primary); }

/* Filename-first path layout: file name stays readable even in narrow sidebars,
   while long parent directories truncate gracefully after it. */
.git-scm-path {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.git-scm-path-base {
  flex: 0 1 auto;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-path-dir {
  flex: 1 1 0;
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-row-actions {
  display: inline-flex;
  gap: 2px;
  flex: none;
  padding-right: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.git-scm-row:hover .git-scm-row-actions,
.git-scm-row:focus-within .git-scm-row-actions {
  opacity: 1;
  pointer-events: auto;
}
.git-scm-row-actions .git-scm-iconbutton { width: 20px; height: 20px; }

/* ---- diff ---- */
.git-scm-diff { display: flex; flex-direction: column; height: 100%; min-height: 0; flex: 1; }
.git-scm-diff-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 5px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-diff-nav {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
}
.git-scm-diff-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  margin-left: auto;
}
.git-scm-diff-path {
  flex: 1;
  min-width: 80px;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-diff-file {
  position: relative;
  flex: 1;
  min-width: 90px;
}
.git-scm-diff-file-trigger {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
  padding: 2px 6px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.git-scm-diff-file-trigger:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-diff-file-trigger:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-file-option-list {
  position: absolute;
  z-index: 20;
  top: calc(100% + 4px);
  left: 0;
  min-width: 100%;
  max-width: min(420px, 90vw);
  max-height: 260px;
  overflow: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--dsw-alias-bg-overlay);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  box-shadow: var(--dsw-elevation-panel);
}
.git-scm-file-option { display: flex; }
.git-scm-file-option-button {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 3px 6px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.git-scm-file-option-button:hover, .git-scm-file-option-button:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.git-scm-file-option--active .git-scm-file-option-button { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-file-option[aria-selected="true"] .git-scm-file-option-button { background: var(--dsw-alias-bg-layer-2); }
.git-scm-file-option-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-file-option-counts {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--ds-font-family-code);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.git-scm-diff-meta-details {
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.git-scm-diff-meta-details > summary {
  padding: 2px 8px;
  font-family: var(--dsw-font-family);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  user-select: none;
}
.git-scm-diff-meta-details > summary:hover { color: var(--dsw-alias-label-secondary); }
.git-scm-diff-body { flex: 1; min-height: 0; overflow: auto; }
.git-scm-diff-lines {
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre;
  color: var(--dsw-alias-label-primary);
  caret-color: var(--dsw-alias-label-primary);
}
.git-scm-diff-lines--wrap {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.git-scm-diff-line {
  display: grid;
  grid-template-columns: 7ch 1.5ch minmax(0, 1fr);
  align-items: stretch;
  width: max-content;
  min-width: 100%;
}
.git-scm-diff-lines--wrap .git-scm-diff-line {
  width: 100%;
  min-width: 0;
}
.git-scm-diff-gutter {
  display: grid;
  grid-template-columns: 3.5ch 3.5ch;
  color: var(--dsw-alias-label-tertiary);
  user-select: none;
}
.git-scm-diff-gutter > span { padding-right: 0.5ch; text-align: right; }
.git-scm-diff-marker { text-align: center; user-select: none; }
.git-scm-diff-content { min-width: 0; }
.git-scm-hunk {
  content-visibility: auto;
  contain-intrinsic-size: auto 20px;
}
.git-scm-diff-line--add { background: var(--dsw-alias-file-diff-added-bg); }
.git-scm-diff-line--add .git-scm-diff-gutter { background: var(--dsw-alias-file-diff-added-gutter); }
.git-scm-diff-line--add .git-scm-diff-marker { color: var(--dsw-alias-file-diff-added-marker); }
.git-scm-diff-line--del { background: var(--dsw-alias-file-diff-deleted-bg); }
.git-scm-diff-line--del .git-scm-diff-gutter { background: var(--dsw-alias-file-diff-deleted-gutter); }
.git-scm-diff-line--del .git-scm-diff-marker { color: var(--dsw-alias-file-diff-deleted-marker); }
.git-scm-diff-line--context { color: var(--dsw-alias-label-secondary); }
.git-scm-diff-line--hunk {
  color: var(--dsw-alias-label-tertiary);
  background: var(--dsw-alias-bg-layer-2);
}
.git-scm-diff-line--meta { color: var(--dsw-alias-label-tertiary); }
.git-scm-diff-line--mod { background: var(--dsw-alias-file-diff-deleted-bg); }
.git-scm-diff-line--mod .git-scm-diff-gutter { background: var(--dsw-alias-file-diff-deleted-gutter); }
.git-scm-diff-line--mod .git-scm-diff-marker { color: var(--dsw-alias-file-diff-deleted-marker); font-weight: 700; }
.git-scm-diff-line--mod .git-scm-diff-content--add { background: var(--dsw-alias-file-diff-added-bg); }
.git-scm-diff-line--mod .git-scm-diff-line-number--add { background: var(--dsw-alias-file-diff-added-gutter); }
.git-scm-diff-line--mod .git-scm-diff-line-number--del { background: var(--dsw-alias-file-diff-deleted-gutter); }
.git-scm-diff-line--mod .git-scm-diff-inline-change {
  background: color-mix(in srgb, var(--dsw-alias-file-diff-deleted-marker) 22%, transparent);
}
.git-scm-diff-line--add .git-scm-diff-inline-change {
  background: color-mix(in srgb, var(--dsw-alias-file-diff-added-marker) 22%, transparent);
}
.git-scm-diff-inline-change {
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 18%, transparent);
  border-radius: 2px;
  padding: 0 1px;
  font-weight: 600;
}
.git-scm-tok-comment { color: var(--dsw-alias-label-tertiary); font-style: italic; }
.git-scm-tok-keyword { color: var(--dsw-alias-brand-primary); font-weight: 500; }
.git-scm-tok-string { color: var(--dsw-alias-state-success-primary); }
.git-scm-tok-number { color: var(--dsw-alias-label-secondary); }
.git-scm-diff-gap {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 1px 8px;
  border: 0;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.git-scm-diff-gap:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.git-scm-diff-gap:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-diff-gap:disabled { cursor: default; color: var(--dsw-alias-label-caption); }
.git-scm-diff-gap-label { user-select: none; }
.git-scm-diff-line--gap { color: var(--dsw-alias-label-secondary); }
.git-scm-diff-line--folded { cursor: pointer; }
.git-scm-diff-line--folded:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-diff-fold { color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-layer-2); border-radius: 2px; }

/* ---- unified <dialog> modals ---- */
.git-scm-modal {
  box-sizing: border-box;
  margin: auto;
  width: min(380px, calc(100vw - 24px));
  max-width: 380px;
  padding: 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-panel);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 1.5;
}
.git-scm-modal::backdrop { background: var(--dsw-alias-bg-mask-1, revert); }
.git-scm-remote-dialog { box-sizing: border-box; width: min(380px, calc(100vw - 24px)); color: var(--dsw-alias-label-primary); }
.git-scm-remote-dialog .git-scm-modal-title { overflow-wrap: anywhere; }
.git-scm-remote-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, revert); }
.git-scm-remote-form { display: grid; gap: 10px; }
.git-scm-identity { position: relative; min-width: 0; max-width: 65%; display: flex; justify-content: flex-end; }
.git-scm-identity-notices { display: flex; flex-direction: column; gap: 4px; }
.git-scm-identity-stale { margin: 0; color: var(--dsw-alias-state-warn-primary); }
.git-scm-identity-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  height: 22px;
  padding: 0 7px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  min-width: 0;
}
.git-scm-identity-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l4);
  color: var(--dsw-alias-label-primary);
}
.git-scm-identity-pill:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-identity-pill--override {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-label-primary);
}
.git-scm-identity-pill--warn {
  border-color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.git-scm-identity-pill--open { border-color: var(--dsw-alias-brand-primary); }
.git-scm-identity-pill-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-identity-pill-tag {
  flex: none;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
  font-size: 10px;
  line-height: 1.4;
}
.git-scm-identity-pill--warn .git-scm-identity-pill-tag {
  background: var(--dsw-alias-state-warn-primary);
}
.git-scm-identity-caret {
  flex: none;
  display: inline-flex;
  transform: rotate(90deg);
  transition: transform 0.15s ease;
  color: var(--dsw-alias-label-tertiary);
}
.git-scm-identity-caret--open { transform: rotate(-90deg); }
@media (prefers-reduced-motion: reduce) { .git-scm-identity-caret { transition: none; } }

.git-scm-identity-popover {
  position: absolute;
  z-index: 30;
  top: calc(100% + 4px);
  right: 0;
  width: min(272px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-overlay);
  box-shadow: var(--dsw-elevation-panel);
  color: var(--dsw-alias-label-primary);
}
.git-scm-identity-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.git-scm-identity-popover-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}
.git-scm-identity-popover-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-identity-popover-caption {
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
}
.git-scm-identity-popover-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 180px;
  overflow-y: auto;
}
.git-scm-identity-option {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.git-scm-identity-option-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  width: 100%;
  padding: 4px 6px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-identity-option-main:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-identity-option-main:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-identity-option-main--active {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l3);
}
.git-scm-identity-check {
  flex: none;
  width: 12px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-brand-primary);
}
.git-scm-identity-option-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.git-scm-identity-option-title {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.git-scm-identity-option-name {
  min-width: 0;
  font-weight: 600;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-identity-option-meta {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-identity-default-btn { flex: none; }
.git-scm-identity-badge {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  white-space: nowrap;
}
.git-scm-identity-popover-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 6px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}

/* ---- visual identity manager modal ---- */
.git-scm-identity-manager { display: flex; flex-direction: column; gap: 12px; }
.git-scm-identity-list-section { display: flex; flex-direction: column; gap: 6px; }
.git-scm-identity-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.git-scm-identity-empty {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px dashed var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-xs);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.git-scm-identity-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 196px;
  overflow-y: auto;
}
.git-scm-identity-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
}
.git-scm-identity-card--editing {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.git-scm-identity-card-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.git-scm-identity-card-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.git-scm-identity-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.git-scm-identity-card-name {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-identity-card-email {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-identity-card-actions {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.git-scm-identity-delete-confirm { margin: 0; }
.git-scm-identity-editor {
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-identity-editor-title {
  font-weight: 600;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.git-scm-identity-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.git-scm-remote-field { display: grid; gap: 4px; }
.git-scm-remote-field .git-scm-select { max-width: none; width: 100%; }
.git-scm-checkbox-field {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.git-scm-modal-title { margin: 0 0 8px; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.git-scm-modal-body { margin: 0 0 8px; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.git-scm-modal-warning {
  margin: 0 0 10px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-xs);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.git-scm-modal-warning p { margin: 0 0 6px; }
.git-scm-modal-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 4px; }

/* ---- view switch ---- */
.git-scm-views {
  display: flex;
  align-items: stretch;
  gap: 2px;
  flex: none;
  padding: 4px 8px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-view {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 6px;
  border: 0;
  border-bottom: 1.5px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.git-scm-view:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-view:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-view--active {
  color: var(--dsw-alias-label-primary);
  border-bottom-color: var(--dsw-alias-brand-primary);
  font-weight: 600;
}
.git-scm-view-count {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.git-scm-view-count--error {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-weight: 600;
}

/* ---- toolbars & filter bars ---- */
.git-scm-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 5px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-history-filters {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: none;
  padding: 5px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-filter-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.git-scm-refs-toolbar {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: none;
  padding: 5px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-refs-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.git-scm-toolbar-more {
  position: relative;
  display: inline-flex;
  margin-left: auto;
}
.git-scm-toolbar-more-btn {
  min-width: 26px;
  padding: 0 6px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.git-scm-toolbar-menu {
  position: absolute;
  z-index: 25;
  top: calc(100% + 4px);
  right: 0;
  min-width: 176px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px;
  background: var(--dsw-alias-bg-overlay);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  box-shadow: var(--dsw-elevation-panel);
}
.git-scm-toolbar-menu[hidden] { display: none; }
.git-scm-toolbar-menu-action { display: flex; width: 100%; }
.git-scm-toolbar-menu-item { font-size: 11px; }
.git-scm-toolbar-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.git-scm-toolbar-sep {
  flex: none;
  width: 1px;
  height: 14px;
  margin: 0 2px;
  background: var(--dsw-alias-border-l2);
}
.git-scm-toolbar-action { display: inline-flex; }
.git-scm-toolbar-action > button:disabled { pointer-events: none; }
.git-scm-toolbar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 6px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
}
.git-scm-toolbar-btn--icon { width: 24px; padding: 0; }
.git-scm-toolbar-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l4);
}
.git-scm-toolbar-btn:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-toolbar-btn:disabled { color: var(--dsw-alias-label-caption); border-color: var(--dsw-alias-border-l2); cursor: default; opacity: 0.6; }

.git-scm-remote-progress {
  height: 3px;
  overflow: hidden;
  background: var(--dsw-alias-border-l2);
}
.git-scm-remote-progress::before {
  content: '';
  display: block;
  height: 100%;
  width: 35%;
  background: var(--dsw-alias-brand-primary);
  animation: git-scm-remote-sweep 1.1s ease-in-out infinite alternate;
}
@keyframes git-scm-remote-sweep { to { transform: translateX(185%); } }
@media (prefers-reduced-motion: reduce) {
  .git-scm-remote-progress::before { animation: none; width: 100%; }
}
.git-scm-field {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.git-scm-field-label { color: var(--dsw-alias-label-tertiary); white-space: nowrap; font-size: 11px; }
.git-scm-select, .git-scm-input {
  min-width: 0;
  height: 24px;
  padding: 2px 6px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 11px;
}
.git-scm-select { max-width: 130px; }
.git-scm-repo-picker-select { flex: 1; max-width: none; }
.git-scm-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.git-scm-select:focus-visible, .git-scm-input:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-input--search { flex: 1; min-width: 70px; }
.git-scm-search-box {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 80px;
}
.git-scm-search-box .git-scm-search-icon {
  position: absolute;
  left: 6px;
  display: inline-flex;
  color: var(--dsw-alias-label-tertiary);
  pointer-events: none;
}
.git-scm-search-box .git-scm-input {
  width: 100%;
  padding-left: 22px;
  padding-right: 20px;
}
.git-scm-search-clear {
  position: absolute;
  right: 2px;
  width: 18px;
  height: 18px;
}

/* ---- history: continuous multi-lane SVG graph and rows ---- */
.git-scm-log { margin: 0; padding: 0; list-style: none; }
.git-scm-commit { padding: 0; }
.git-scm-commit--selected { background: var(--dsw-alias-bg-layer-2); }
.git-scm-commit-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  width: 100%;
  padding: 0 8px 0 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-commit-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-commit-row:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-graph {
  position: relative;
  flex: none;
  display: block;
  align-self: stretch;
  min-height: 28px;
}
.git-scm-graph-continuation { min-height: 0; }
.git-scm-graph-svg {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.git-scm-graph-node {
  position: absolute;
  top: 50%;
  width: 7px;
  height: 7px;
  margin-left: -3.5px;
  margin-top: -3.5px;
  border: 1.5px solid var(--lane-color, var(--dsw-alias-brand-primary));
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
}
.git-scm-graph-node--merge {
  background: var(--lane-color, var(--dsw-alias-brand-primary));
  box-shadow: 0 0 0 1.25px var(--dsw-alias-bg-base) inset;
}
.git-scm-graph-node--root { border-color: var(--dsw-alias-label-tertiary); }
.git-scm-commit-body {
  flex: 1;
  min-width: 0;
  padding: 3px 0;
  line-height: 1.25;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
}
.git-scm-commit-row[aria-expanded="true"] .git-scm-commit-body { border-bottom-color: transparent; }
.git-scm-commit-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.git-scm-commit-subject {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-commit-meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  margin-top: 1px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 10.5px;
  line-height: 1.2;
}
.git-scm-commit-author, .git-scm-commit-time { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.git-scm-commit-time { flex: none; }
.git-scm-commit-hash { flex: none; font-family: var(--ds-font-family-code); }
.git-scm-commit-refs { display: flex; flex-wrap: wrap; gap: 3px; min-width: 0; }
.git-scm-commit-expanded-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}
.git-scm-commit-expanded {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 2px 8px 8px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
}

/* ---- ref badges ---- */
.git-scm-ref {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 160px;
  padding: 0 6px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-999, 999px);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-ref-name { overflow: hidden; text-overflow: ellipsis; }
.git-scm-ref--head {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
}
.git-scm-ref--tag { border-style: dashed; }
.git-scm-ref-letter { font-family: var(--ds-font-family-code); color: var(--dsw-alias-label-caption); }

/* ---- commit detail ---- */
.git-scm-commit-detail {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
}
.git-scm-kv { display: flex; align-items: center; gap: 8px; min-width: 0; }
.git-scm-kv-label { flex: none; width: 58px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.git-scm-kv-value {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  word-break: break-all;
}
.git-scm-commit-message {
  margin: 6px 0 0;
  padding: 6px 8px;
  max-height: 220px;
  overflow: auto;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ---- the commit's changed files ---- */
.git-scm-commit-files {
  margin: 0;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
}
.git-scm-commit-files-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}
.git-scm-commit-files-title {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-commit-files-open {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  font-family: inherit;
  font-size: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-commit-files-open:hover { color: var(--dsw-alias-label-primary); }
.git-scm-commit-files-open:focus-visible {
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: -1px;
  border-radius: var(--dsw-radius-xs);
}
.git-scm-commit-files-toggle { display: inline-flex; gap: 2px; flex: none; }
.git-scm-file-list { margin: 0; padding: 0; list-style: none; }
.git-scm-file-row {
  padding-inline-start: calc(var(--git-scm-depth, 0) * 12px);
}
.git-scm-file-dir {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  padding-block: 1px;
}
.git-scm-dir-open {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-dir-open:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-dir-open:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-dir-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-file-open {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-file-open:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-file-open:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-file-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-file-counts {
  flex: none;
  display: inline-flex;
  gap: 4px;
  font-family: var(--ds-font-family-code);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.git-scm-file-counts-add { color: var(--dsw-alias-file-diff-added-marker); }
.git-scm-file-counts-del { color: var(--dsw-alias-file-diff-deleted-marker); }

/* ---- refs view ---- */
.git-scm-ref-group { border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.git-scm-ref-group-header {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 6px 3px 2px;
}
.git-scm-ref-group-header:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-ref-list { margin: 0; padding: 0 4px 6px; list-style: none; }
.git-scm-ref-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 2px 4px 2px 8px;
  border-radius: var(--dsw-radius-xs);
}
.git-scm-ref-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-ref-row--head { background: var(--dsw-alias-bg-layer-2); }
.git-scm-ref-row-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-ref-row--head .git-scm-ref-row-name { font-weight: 600; color: var(--dsw-alias-label-primary); }
.git-scm-ref-row-hash { flex: none; color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code); font-size: 11px; }
.git-scm-ref-row-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.git-scm-ref-row:hover .git-scm-ref-row-actions,
.git-scm-ref-row:focus-within .git-scm-ref-row-actions {
  opacity: 1;
  pointer-events: auto;
}
.git-scm-ref-row-actions .git-scm-iconbutton { width: 20px; height: 20px; }
.git-scm-mark {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
}
.git-scm-mark--head { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); }
.git-scm-remote { padding: 4px 4px 6px 8px; border-radius: var(--dsw-radius-xs); }
.git-scm-remote:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-remote-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; }
.git-scm-remote-name { color: var(--dsw-alias-label-primary); font-weight: 600; overflow-wrap: anywhere; }
.git-scm-remote-url {
  display: block;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  word-break: break-all;
}
.git-scm-readonly {
  margin: 8px;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-tertiary);
}

/* ---- git output ---- */
.git-scm-output-list { margin: 0; padding: 0; list-style: none; }
.git-scm-output-entry { border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
.git-scm-output-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  padding: 4px 8px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.git-scm-output-head:hover { background: var(--dsw-alias-interactive-bg-hover); }
.git-scm-output-head:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.git-scm-output-command {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-output-meta { flex: none; display: flex; gap: 6px; color: var(--dsw-alias-label-tertiary); font-size: 10px; }
.git-scm-output-state { flex: none; width: 8px; text-align: center; font-weight: 700; }
.git-scm-output-entry--ok .git-scm-output-state { color: var(--dsw-alias-state-success-primary); }
.git-scm-output-entry--failed .git-scm-output-state { color: var(--dsw-alias-state-error-primary); }
.git-scm-output-entry--failed .git-scm-output-command { color: var(--dsw-alias-state-error-primary); }
.git-scm-output-entry--timedOut .git-scm-output-state { color: var(--dsw-alias-state-warn-primary); }
.git-scm-output-entry--timedOut .git-scm-output-command { color: var(--dsw-alias-state-warn-primary); }
.git-scm-output-body { padding: 0 8px 6px 22px; }
.git-scm-stream-label {
  display: block;
  margin-top: 4px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.git-scm-stream {
  margin: 2px 0 0;
  max-height: 220px;
  overflow: auto;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre;
}
.git-scm-output-entry--failed .git-scm-stream--stderr { color: var(--dsw-alias-state-error-primary); }

/* ---- bottom resizable Git Output dock ---- */
.git-scm-output-dock {
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.git-scm-output-dock--open {
  height: 38%;
  min-height: 120px;
  max-height: 75%;
}
.git-scm-output-sash {
  flex: none;
  height: 4px;
  margin-top: -2px;
  cursor: ns-resize;
  background: transparent;
  touch-action: none;
}
.git-scm-output-sash:hover,
.git-scm-output-sash:focus-visible {
  background: var(--dsw-alias-brand-primary);
  outline: none;
}
.git-scm-output-dock-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px 2px 4px;
  min-height: 26px;
}
.git-scm-output-dock--open .git-scm-output-dock-bar {
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.git-scm-output-dock-toggle {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 4px;
  border: 0;
  border-radius: var(--dsw-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.git-scm-output-dock-toggle:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.git-scm-output-dock-toggle:focus-visible {
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: -1px;
}
.git-scm-output-dock-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.git-scm-output-repo-select {
  max-width: 110px;
  height: 20px;
  padding: 0 4px;
}
.git-scm-output-dock-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-base);
}
`
