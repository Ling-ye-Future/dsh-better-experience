import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { GitRepositorySnapshot } from '../shared/index.js'
import { ManageIdentitiesDialog, identityLookupNotice, identityText } from './dialogs.js'
import { describeError } from './errors.js'
import { IconCheck, IconChevron, IconClear, IconMinus, IconPlus, IconRefresh, IconSparkles } from './icons.js'
import { identityChoiceIsCurrent, identityScopeKey, type GitIdentityLookup, type GitScmStore } from './store.js'
import { type GitScmTranslate, useStoreSelector, shallowEqualRecord, dom, renderIcon, h } from './component-common.js'
import { IconButton } from './component-controls.js'

/**
 * Full-width recovery / stale notices associated with commit identity selection,
 * rendered below the commit subbar so they never squeeze the author pill.
 */
function CommitIdentityNotices({
  t,
  store,
  repoId,
  busy,
}: {
  readonly t: GitScmTranslate
  readonly store: GitScmStore
  readonly repoId: string
  readonly busy: boolean
}): ReactNode {
  const key = identityScopeKey(repoId)
  const slice = useStoreSelector(
    store,
    (state) => ({
      lookupPhase: state.identityLookups[key]?.phase,
      stale: !identityChoiceIsCurrent(state, repoId),
      recovery: state.identityRecovery?.repoId === repoId,
    }),
    shallowEqualRecord,
  )
  const { lookupPhase, stale, recovery } = slice
  if (!recovery && !(stale && lookupPhase !== 'loading')) return null
  return dom(
    'div',
    { className: 'git-scm-identity-notices' },
    recovery
      ? dom(
          'div',
          { className: 'git-scm-notice', role: 'status' },
          t('identity.initPartial'),
          dom(
            'button',
            {
              type: 'button',
              className: 'git-scm-button git-scm-button--small',
              disabled: busy,
              onClick: () => store.retryDefaultIdentity(repoId),
            },
            t('identity.retryDefault'),
          ),
        )
      : null,
    stale && lookupPhase !== 'loading'
      ? dom('p', { className: 'git-scm-commit-hint git-scm-identity-stale', role: 'status' }, t('identity.reselect'))
      : null,
  )
}

/**
 * Pure-text Author Pill + floating Popover menu (no person/avatar glyph).
 *
 * Eagerly reads the repository's effective Git author on client mount, supports
 * both single-commit overrides and setting the repository-local default identity
 * (`git config --local user.name / user.email`), and opens the visual identity
 * library manager dialog.
 */
export function CommitIdentityControl({
  t,
  store,
  repoId,
  busy,
}: {
  readonly t: GitScmTranslate
  readonly store: GitScmStore
  readonly repoId: string
  readonly busy: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [managing, setManaging] = useState(false)
  const container = useRef<HTMLDivElement | null>(null)
  const key = identityScopeKey(repoId)
  const slice = useStoreSelector(
    store,
    (state) => ({
      lookup: state.identityLookups[key] as GitIdentityLookup | undefined,
      library: state.identityLibrary,
      selected: state.identityChoices[key],
      stale: !identityChoiceIsCurrent(state, repoId),
      savingIdentities: state.savingIdentities,
    }),
    shallowEqualRecord,
  )
  const { lookup, library, selected, stale, savingIdentities } = slice
  const defaultIdentity = lookup?.phase === 'ready' ? lookup.defaultIdentity : null
  const load = () => store.loadIdentities(repoId, true)

  useEffect(() => {
    if (lookup === undefined) {
      store.loadIdentities(repoId)
    }
  }, [lookup, repoId, store])

  useEffect(() => {
    if (!open) return
    const node = container.current
    if (node === null) return
    const onPointerDown = (event: Event): void => {
      const target = event.target
      if (target instanceof Node && node.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    const doc = node.ownerDocument
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const pillClasses = ['git-scm-identity-pill']
  let pillText: string
  let pillTitle: string
  let pillBadge: string | null = null

  if (selected !== undefined) {
    pillText = selected.name
    pillTitle = `${t('identity.label')}: ${identityText(selected)} — ${t('identity.once')}`
    if (stale) {
      pillClasses.push('git-scm-identity-pill--warn')
      pillBadge = '!'
    } else {
      pillClasses.push('git-scm-identity-pill--override')
      pillBadge = t('identity.onceBadge')
    }
  } else if (lookup?.phase === 'ready') {
    if (defaultIdentity !== null) {
      pillText = defaultIdentity.name
      pillTitle = t('identity.defaultNamed', { identity: identityText(defaultIdentity) })
    } else {
      pillText = t('identity.unconfigured')
      pillTitle = `${t('identity.unconfigured')} — ${t('identity.unconfiguredHint')}`
      pillClasses.push('git-scm-identity-pill--warn')
    }
  } else if (lookup?.phase === 'loading') {
    pillText = t('identity.default')
    pillTitle = t('identity.loading')
  } else if (lookup?.phase === 'failed') {
    const errDisplay = describeError(lookup.error)
    pillText = t('identity.default')
    pillTitle = t(errDisplay.key, errDisplay.params)
    pillClasses.push('git-scm-identity-pill--warn')
  } else {
    pillText = t('identity.default')
    pillTitle = lookup?.phase === 'unsupported' ? t('identity.unsupported') : t('identity.label')
  }
  if (open) pillClasses.push('git-scm-identity-pill--open')

  return dom(
    'div',
    { className: 'git-scm-identity', ref: container },
    dom(
      'button',
      {
        type: 'button',
        className: pillClasses.join(' '),
        'aria-label': `${t('identity.label')}: ${pillText}`,
        'aria-expanded': open,
        'aria-haspopup': 'dialog',
        title: pillTitle,
        onClick: () => {
          const nextOpen = !open
          setOpen(nextOpen)
          if (nextOpen && (lookup === undefined || lookup.phase === 'failed')) {
            load()
          }
        },
      },
      dom('span', { className: 'git-scm-identity-pill-name' }, pillText),
      pillBadge === null ? null : dom('span', { className: 'git-scm-identity-pill-tag' }, pillBadge),
      dom(
        'span',
        {
          className: open ? 'git-scm-identity-caret git-scm-identity-caret--open' : 'git-scm-identity-caret',
          'aria-hidden': 'true',
        },
        renderIcon(IconChevron, 10),
      ),
    ),
    open
      ? dom(
          'div',
          { className: 'git-scm-identity-popover', role: 'dialog', 'aria-label': t('identity.label') },
          dom(
            'div',
            { className: 'git-scm-identity-popover-head' },
            dom('span', { className: 'git-scm-identity-popover-title' }, t('identity.label')),
            dom(
              'button',
              {
                type: 'button',
                className:
                  lookup?.phase === 'loading'
                    ? 'git-scm-iconbutton git-scm-iconbutton--spinning'
                    : 'git-scm-iconbutton',
                disabled: lookup?.phase === 'loading',
                'aria-label': t('identity.refresh'),
                title: t('identity.refresh'),
                onClick: load,
              },
              renderIcon(IconRefresh, 12),
            ),
          ),
          identityLookupNotice(t, lookup, load),
          lookup?.phase === 'ready' || selected !== undefined
            ? dom(
                'button',
                {
                  type: 'button',
                  className:
                    selected === undefined
                      ? 'git-scm-identity-option-main git-scm-identity-option-main--active'
                      : 'git-scm-identity-option-main',
                  disabled: busy,
                  onClick: () => {
                    store.selectIdentity(repoId, null)
                    setOpen(false)
                  },
                },
                dom('span', { className: 'git-scm-identity-check', 'aria-hidden': 'true' }, selected === undefined ? renderIcon(IconCheck, 12) : null),
                dom(
                  'span',
                  { className: 'git-scm-identity-option-text' },
                  dom(
                    'span',
                    { className: 'git-scm-identity-option-title' },
                    dom(
                      'span',
                      { className: 'git-scm-identity-option-name' },
                      defaultIdentity !== null ? defaultIdentity.name : t('identity.unconfigured'),
                    ),
                    dom('span', { className: 'git-scm-identity-badge' }, t('identity.defaultBadge')),
                  ),
                  dom(
                    'span',
                    { className: 'git-scm-identity-option-meta' },
                    defaultIdentity !== null ? `<${defaultIdentity.email}>` : t('identity.unconfiguredHint'),
                  ),
                ),
              )
            : null,
          lookup?.phase === 'ready' && library !== null
            ? dom(
                'div',
                { className: 'git-scm-identity-popover-section' },
                dom('div', { className: 'git-scm-identity-popover-caption' }, t('identity.savedSectionHint')),
                library.profiles.length === 0
                  ? dom('p', { className: 'git-scm-identity-empty' }, t('identity.emptyLibrary'))
                  : dom(
                      'ul',
                      { className: 'git-scm-identity-popover-list' },
                      library.profiles.map((profile) => {
                        const isSelected = !stale && selected?.identityId === profile.id
                        const isRepoDefault =
                          defaultIdentity !== null &&
                          defaultIdentity.name === profile.name &&
                          defaultIdentity.email === profile.email
                        return dom(
                          'li',
                          { key: profile.id, className: 'git-scm-identity-option' },
                          dom(
                            'button',
                            {
                              type: 'button',
                              className: isSelected
                                ? 'git-scm-identity-option-main git-scm-identity-option-main--active'
                                : 'git-scm-identity-option-main',
                              disabled: busy,
                              onClick: () => {
                                store.selectIdentity(repoId, {
                                  identityId: profile.id,
                                  libraryRevision: library.revision,
                                })
                                setOpen(false)
                              },
                            },
                            dom(
                              'span',
                              { className: 'git-scm-identity-check', 'aria-hidden': 'true' },
                              isSelected ? renderIcon(IconCheck, 12) : null,
                            ),
                            dom(
                              'span',
                              { className: 'git-scm-identity-option-text' },
                              dom(
                                'span',
                                { className: 'git-scm-identity-option-title' },
                                dom('span', { className: 'git-scm-identity-option-name' }, profile.name),
                              ),
                              dom('span', { className: 'git-scm-identity-option-meta' }, `<${profile.email}>`),
                            ),
                          ),
                          isRepoDefault
                            ? dom('span', { className: 'git-scm-identity-badge' }, t('identity.isRepoDefault'))
                            : dom(
                                'button',
                                {
                                  type: 'button',
                                  className: 'git-scm-button git-scm-button--small git-scm-identity-default-btn',
                                  disabled: busy,
                                  title: t('identity.setRepoDefaultHint'),
                                  onClick: () => {
                                    store.setDefaultIdentity(repoId, { name: profile.name, email: profile.email })
                                    setOpen(false)
                                  },
                                },
                                t('identity.setRepoDefault'),
                              ),
                        )
                      }),
                    ),
              )
            : null,
          dom(
            'div',
            { className: 'git-scm-identity-popover-foot' },
            dom('small', { className: 'git-scm-commit-hint' }, t('identity.once')),
            library === null
              ? null
              : library.canManage
                ? dom(
                    'button',
                    {
                      type: 'button',
                      className: 'git-scm-button git-scm-button--small',
                      disabled: busy || savingIdentities,
                      onClick: () => {
                        setOpen(false)
                        setManaging(true)
                      },
                    },
                    t('identity.manage'),
                  )
                : dom('small', { className: 'git-scm-commit-hint' }, t('identity.manageUnavailable')),
          ),
        )
      : null,
    !managing || library?.canManage !== true
      ? null
      : h(ManageIdentitiesDialog, {
          t,
          store,
          repoId,
          library,
          defaultIdentity,
          busy: savingIdentities,
          onCancel: () => setManaging(false),
        }),
  )
}

/** Props of the commit box. */
interface CommitBoxProps {
  readonly store: GitScmStore
  readonly t: GitScmTranslate
  readonly snapshot: GitRepositorySnapshot
  readonly draft?: string
  readonly busy: boolean
  readonly onDraft: (message: string) => void
  readonly onCommit: () => void
  readonly onStageAllAndCommit?: (() => void) | undefined
}

/**
 * Compact commit box: single-row title + inline AI button (tooltip carries scope
 * notice), collapsible optional description field that auto-opens when populated,
 * and full-width primary Commit (or 1-click Stage All & Commit) action.
 */
export function CommitBox(props: CommitBoxProps): ReactNode {
  const { t, snapshot, busy } = props
  const repoId = snapshot.repoId
  const slice = useStoreSelector(
    props.store,
    (state) => ({
      draft: state.drafts[repoId] ?? '',
      bodyValue: state.draftBodies[repoId] ?? '',
      generation: state.commitGenerations[repoId],
      privacyError: state.repositoryErrors[repoId]?.code === 'git-scm/privacy-findings'
        ? state.repositoryErrors[repoId]
        : null,
      identityCurrent: identityChoiceIsCurrent(state, repoId),
      sessionId: state.sessionId,
      workspaceRoot: state.workspaceRoot,
    }),
    shallowEqualRecord,
  )
  const draft = props.draft ?? slice.draft
  const bodyValue = slice.bodyValue
  const [bodyExpanded, setBodyExpanded] = useState(() => bodyValue !== '')
  const canStageAll =
    !snapshot.hasStagedChanges &&
    snapshot.counts.staged === 0 &&
    snapshot.counts.conflicted === 0 &&
    snapshot.counts.worktree + snapshot.counts.untracked > 0
  const draftReady =
    !busy &&
    draft.trim() !== '' &&
    slice.identityCurrent
  const ready = snapshot.hasStagedChanges && draftReady
  const readyStageAll = canStageAll && draftReady
  const generation = slice.generation
  const generateButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (bodyValue !== '') setBodyExpanded(true)
  }, [bodyValue])

  const showBody = bodyExpanded || bodyValue !== ''

  const dismiss = (): void => {
    props.store.cancelCommitGeneration(repoId)
    generateButton.current?.focus()
  }
  const submit = (): void => {
    if (ready) {
      props.onCommit()
      return
    }
    if (readyStageAll) {
      const commitAll = props.onStageAllAndCommit ?? (() => props.store.stageAllAndCommit(repoId))
      commitAll()
    }
  }
  const onChord = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return
    event.preventDefault()
    submit()
  }

  const titleAttributes: Record<string, unknown> = {
    className: 'git-scm-commit-input',
    rows: 1,
    value: draft,
    placeholder: t('commit.placeholder'),
    'aria-label': t('commit.label'),
    spellCheck: false,
    onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
      props.onDraft(event.target.value.replace(/[\r\n\u2028\u2029]+/g, ' '))
    },
    onKeyDown: onChord,
  }
  if (busy) titleAttributes['disabled'] = true

  const aiLoading = generation?.phase === 'loading'

  return dom(
    'div',
    { className: 'git-scm-commit-box' },
    dom(
      'div',
      { className: 'git-scm-commit-title-row' },
      dom('textarea', titleAttributes),
      dom(
        'button',
        {
          type: 'button',
          className: aiLoading
            ? 'git-scm-button git-scm-commit-ai-btn git-scm-iconbutton--spinning'
            : 'git-scm-button git-scm-commit-ai-btn',
          ref: generateButton,
          disabled: busy || snapshot.changes.length === 0 || aiLoading,
          'aria-busy': aiLoading,
          title: t('commit.aiNotice'),
          'aria-label': `${t(aiLoading ? 'commit.generating' : 'commit.generate')} — ${t('commit.aiNotice')}`,
          onClick: () => {
            props.store.generateCommitMessage(repoId, t('commit.aiLanguage') === 'zh' ? 'zh' : 'en')
          },
        },
        renderIcon(aiLoading ? IconRefresh : IconSparkles, 13),
        t(aiLoading ? 'commit.generating' : 'commit.generate'),
      ),
      aiLoading
        ? h(IconButton, {
            label: t('action.cancel'),
            glyph: IconClear,
            onClick: dismiss,
          })
        : null,
    ),
    dom(
      'div',
      { className: 'git-scm-commit-subbar' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-button git-scm-button--ghost git-scm-commit-body-toggle',
          'aria-expanded': showBody,
          onClick: () => {
            setBodyExpanded((open) => !open)
          },
        },
        renderIcon(showBody ? IconMinus : IconPlus, 11),
        t(showBody ? 'commit.hideBody' : 'commit.addBody'),
      ),
      h(CommitIdentityControl, {
        key: JSON.stringify([slice.sessionId, slice.workspaceRoot, repoId]),
        t,
        store: props.store,
        repoId,
        busy,
      }),
    ),
    dom('textarea', {
      className: 'git-scm-commit-input git-scm-commit-description',
      value: bodyValue,
      rows: 3,
      hidden: !showBody,
      disabled: busy,
      placeholder: t('commit.bodyPlaceholder'),
      'aria-label': t('commit.bodyLabel'),
      onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
        props.store.setBody(repoId, event.target.value)
      },
      onKeyDown: onChord,
    }),
    h(CommitIdentityNotices, {
      t,
      store: props.store,
      repoId,
      busy,
    }),
    generation?.value?.truncated ? dom('div', { className: 'git-scm-notice', role: 'status' }, t('commit.truncated')) : null,
    generation?.error
      ? dom(
          'div',
          { className: 'git-scm-notice git-scm-notice--error', role: 'alert' },
          t(
            generation.error.code === 'git-scm/ai-unavailable'
              ? 'error.aiUnavailable'
              : generation.error.code === 'git-scm/no-changes'
                ? 'error.noChanges'
                : generation.error.code === 'git-scm/timeout'
                  ? 'error.timeout'
                  : 'error.aiFailed',
          ),
        )
      : null,
    generation?.phase === 'confirm' && generation.value
      ? dom(
          'section',
          {
            className: 'git-scm-commit-suggestion',
            role: 'region',
            'aria-label': t('commit.replace'),
            'aria-live': 'polite',
            onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                dismiss()
              }
            },
          },
          dom('p', {}, t('commit.replaceNotice')),
          dom('pre', { className: 'git-scm-pre' }, `${generation.value.title}\n\n${generation.value.body}`),
          dom(
            'div',
            { className: 'git-scm-commit-actions', style: { marginTop: '6px' } },
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-button git-scm-button--primary',
                onClick: () => {
                  props.store.acceptCommitGeneration(repoId)
                  generateButton.current?.focus()
                },
              },
              t('commit.replace'),
            ),
            dom('button', { type: 'button', className: 'git-scm-button', onClick: dismiss }, t('action.cancel')),
          ),
        )
      : null,
    slice.privacyError
      ? dom(
          'section',
          {
            className: 'git-scm-commit-suggestion git-scm-commit-privacy',
            role: 'alert',
            'aria-label': t('commit.privacyTitle'),
          },
          dom('p', { className: 'git-scm-commit-privacy-title' }, t('commit.privacyTitle')),
          dom('p', {}, t('commit.privacyHint')),
          slice.privacyError.detail
            ? dom('pre', { className: 'git-scm-pre' }, slice.privacyError.detail)
            : null,
          dom(
            'div',
            { className: 'git-scm-commit-actions', style: { marginTop: '6px' } },
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-button git-scm-button--primary',
                disabled: busy || !draftReady,
                onClick: () => {
                  props.store.commit(repoId, { allowPrivacyBypass: true })
                },
              },
              t('commit.privacyCommitAnyway'),
            ),
            dom(
              'button',
              {
                type: 'button',
                className: 'git-scm-button',
                disabled: busy,
                onClick: () => {
                  props.store.dismissRepositoryError(repoId)
                },
              },
              t('action.cancel'),
            ),
          ),
        )
      : null,
    !snapshot.hasStagedChanges && !canStageAll && draft.trim() !== ''
      ? dom('span', { className: 'git-scm-commit-hint' }, t('state.noStaged'))
      : null,
    dom(
      'div',
      { className: 'git-scm-commit-actions' },
      dom(
        'button',
        {
          type: 'button',
          className: 'git-scm-button git-scm-button--primary git-scm-commit-submit',
          disabled: !(ready || readyStageAll),
          title: !snapshot.hasStagedChanges && !canStageAll ? t('state.noStaged') : undefined,
          onClick: submit,
        },
        t(canStageAll ? 'action.stageAllAndCommit' : 'action.commit'),
      ),
    ),
  )
}
