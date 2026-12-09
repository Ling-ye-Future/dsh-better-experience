/**
 * Lazy panel chunk entry for @local/dsh-better-git (`lib/client.panel.js`).
 * Loaded on demand via `require.async('./client.panel.js')` when the user opens
 * the Source Control sidebar tab, keeping startup boot JS ultra-thin.
 */
import {
  GitScmPanel,
  GitScmTitle,
  resetSessionStores,
  sessionChangeCount,
} from './client/components.js'

const HOOKS_KEY = '__DSH_BETTER_GIT_PANEL_HOOKS__'
const host = typeof globalThis !== 'undefined' ? (globalThis as Record<string, unknown>) : undefined
if (host) {
  host[HOOKS_KEY] = { resetSessionStores, sessionChangeCount }
}

export { GitScmPanel, GitScmTitle, resetSessionStores, sessionChangeCount }
