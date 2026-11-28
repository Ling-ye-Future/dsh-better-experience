/**
 * Unified native `<dialog>` modals for every confirmation and form in the panel.
 *
 * Earlier stages mixed three modal implementations: native `<dialog>`, an
 * in-panel mask `<div>`, and a static `<div>` missing its stylesheet rule. Every
 * dialog now mounts through {@link GitScmModal}, which uses the browser's native
 * top-layer `<dialog>` (`showModal()`), provides Escape and outside-backdrop
 * dismissal guarded by `busy`, and guarantees accessible `aria-labelledby` and
 * `aria-describedby` wiring.
 *
 * Uses `createElement` only — no JSX and no external runtime dependencies beyond
 * `react`.
 * @module @local/dsh-git-scm/client/dialogs
 */

import {
  createElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import {
  GIT_IDENTITY_EMAIL_LIMIT,
  GIT_IDENTITY_LIMIT,
  GIT_IDENTITY_NAME_LIMIT,
  type GitCommitIdentity,
  type GitIdentityEdit,
  type GitIdentityLibrary,
  type GitRemoteConfigChange,
  type GitRemoteInfo,
  type GitResetMode,
  type GitSavedIdentity,
} from '../shared/index.js'
import { GitScmClientError, describeError, type GitScmErrorDisplay } from './errors.js'
import { IconEdit, IconPlus, IconTrash } from './icons.js'
import type { GitScmLocaleKey } from './locales.js'
import type { GitIdentityLookup, GitScmStore } from './store.js'

/** Translate function bound to the `gitScm` locale namespace. */
export type GitScmDialogTranslate = (
  key: GitScmLocaleKey,
  params?: Readonly<Record<string, string | number>>,
) => string

const h = createElement

type DomProps = Readonly<Record<string, unknown>>

const createDomElement = createElement as unknown as (
  type: string,
  props?: DomProps | null,
  ...children: ReactNode[]
) => ReactNode

function dom(type: string, props?: DomProps | null, ...children: ReactNode[]): ReactNode {
  return createDomElement(type, props ?? null, ...children)
}

/** Props of a localized error notice. */
export interface ErrorNoticeProps {
  readonly display: GitScmErrorDisplay
  readonly t: GitScmDialogTranslate
  readonly onRetry?: () => void
}

/**
 * A localized failure banner with an optional raw stderr disclosure.
 */
export function ErrorNotice(props: ErrorNoticeProps): ReactNode {
  const { display, t } = props
  return dom(
    'div',
    { className: 'git-scm-notice git-scm-notice--error', role: 'alert' },
    dom('span', { className: 'git-scm-notice-title' }, t(display.key, display.params)),
    props.onRetry === undefined
      ? null
      : dom(
          'div',
          { className: 'git-scm-notice-actions' },
          dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onRetry }, t('action.retry')),
        ),
    display.detail === undefined
      ? null
      : dom(
          'details',
          { className: 'git-scm-details' },
          dom('summary', {}, t('action.details')),
          dom('pre', { className: 'git-scm-pre' }, display.detail),
        ),
  )
}

/** Props shared by the base `<dialog>` wrapper. */
export interface GitScmModalProps {
  readonly title: string
  /** Intro/body copy tied to `aria-describedby` when provided. */
  readonly description?: string
  /** Custom `aria-describedby` element id when the caller renders its own body node. */
  readonly describedById?: string
  readonly busy?: boolean
  /** Move initial focus onto the first button (Cancel) for destructive confirmations. */
  readonly initialFocusCancel?: boolean
  readonly onCancel: () => void
  readonly children?: ReactNode
}

/**
 * Shared native `<dialog>` container.
 *
 * Calls `showModal()` when mounted in a real browser DOM and degrades cleanly
 * under `react-dom/server` (`renderToString`), where effects do not run.
 */
export function GitScmModal(props: GitScmModalProps): ReactNode {
  const node = useRef<HTMLDialogElement | null>(null)
  const titleId = useId()
  const generatedDescId = useId()
  const descId = props.describedById ?? (props.description !== undefined ? generatedDescId : undefined)
  const busy = props.busy === true

  useEffect(() => {
    const dialog = node.current
    if (dialog === null) return
    if (typeof dialog.showModal === 'function' && !dialog.open) {
      dialog.showModal()
    }
    if (props.initialFocusCancel === true) {
      const cancelBtn = dialog.querySelector<HTMLButtonElement>('button:not([disabled])')
      cancelBtn?.focus()
    }
    return () => {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close()
      }
    }
  }, [props.initialFocusCancel])

  const attributes: Record<string, unknown> = {
    ref: node,
    className: 'git-scm-modal git-scm-remote-dialog',
    'aria-labelledby': titleId,
    ...(descId === undefined ? {} : { 'aria-describedby': descId }),
    onClick: (event: ReactMouseEvent<HTMLDialogElement>) => {
      if (busy || event.target !== event.currentTarget) return
      const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect()
      if (
        event.clientX < left ||
        event.clientX > right ||
        event.clientY < top ||
        event.clientY > bottom
      ) {
        props.onCancel()
      }
    },
    onCancel: (event: { preventDefault(): void }) => {
      event.preventDefault()
      if (!busy) props.onCancel()
    },
  }

  return dom(
    'dialog',
    attributes,
    dom('h3', { id: titleId, className: 'git-scm-modal-title' }, props.title),
    props.description !== undefined
      ? dom('p', { id: generatedDescId, className: 'git-scm-modal-body' }, props.description)
      : null,
    props.children,
  )
}

// ── Identity dialogs ─────────────────────────────────────────────────────────

export const identityText = ({ name, email }: GitCommitIdentity): string => `${name} <${email}>`

export function identityLookupNotice(
  t: GitScmDialogTranslate,
  lookup: GitIdentityLookup | undefined,
  load: () => void,
): ReactNode {
  if (lookup?.phase === 'ready') return null
  if (lookup?.phase === 'unsupported') return dom('p', { className: 'git-scm-commit-hint' }, t('identity.unsupported'))
  if (lookup?.phase === 'loading') return dom('span', { role: 'status', className: 'git-scm-commit-hint' }, t('identity.loading'))
  if (lookup?.phase === 'failed') return h(ErrorNotice, { t, display: describeError(lookup.error), onRetry: load })
  return dom('button', { type: 'button', className: 'git-scm-button', onClick: load }, t('identity.load'))
}

function IdentityFields({
  t,
  value,
  disabled,
  onChange,
}: {
  readonly t: GitScmDialogTranslate
  readonly value: GitCommitIdentity
  readonly disabled: boolean
  readonly onChange: (identity: GitCommitIdentity) => void
}): ReactNode {
  return (['name', 'email'] as const).map((key) =>
    dom(
      'label',
      { key, className: 'git-scm-remote-field' },
      dom('span', { className: 'git-scm-field-label' }, t(key === 'name' ? 'identity.name' : 'identity.email')),
      dom('input', {
        className: 'git-scm-input',
        type: 'text',
        value: value[key],
        disabled,
        required: true,
        spellCheck: false,
        inputMode: key === 'email' ? 'email' : 'text',
        autoComplete: 'off',
        maxLength: key === 'email' ? GIT_IDENTITY_EMAIL_LIMIT : GIT_IDENTITY_NAME_LIMIT,
        onChange: (event: ChangeEvent<HTMLInputElement>) => onChange({ ...value, [key]: event.target.value }),
      }),
    ),
  )
}

export function InitIdentityDialog({
  t,
  store,
  onCancel,
}: {
  readonly t: GitScmDialogTranslate
  readonly store: GitScmStore
  readonly onCancel: () => void
}): ReactNode {
  const state = store.getSnapshot()
  const lookup: GitIdentityLookup | undefined = state.identityLookups['']
  const [edited, setEdited] = useState<GitCommitIdentity | null>(null)
  const [source, setSource] = useState('')
  useEffect(() => {
    store.loadIdentities()
  }, [store])
  const enabled = lookup?.phase === 'ready' && !state.initializing
  const identity = edited ?? (lookup?.phase === 'ready' ? lookup.defaultIdentity : null) ?? { name: '', email: '' }
  const profiles = state.identityLibrary?.profiles ?? []
  const submit = enabled && identity.name.trim() !== '' && identity.email.trim() !== ''
  return h(
    GitScmModal,
    { title: t('identity.initTitle'), description: t('identity.initHint'), busy: state.initializing, onCancel },
    dom(
      'form',
      {
        className: 'git-scm-remote-form',
        'aria-busy': state.initializing,
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (submit) store.initRepository(identity)
        },
      },
      identityLookupNotice(t, lookup, () => store.loadIdentities()),
      profiles.length === 0 || lookup?.phase !== 'ready'
        ? null
        : dom(
            'label',
            { className: 'git-scm-remote-field' },
            dom('span', { className: 'git-scm-field-label' }, t('identity.saved')),
            dom(
              'select',
              {
                className: 'git-scm-select',
                value: source,
                disabled: !enabled,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => {
                  const profile = profiles.find(({ id }) => id === event.target.value)
                  setSource(profile?.id ?? '')
                  setEdited(profile === undefined ? null : { name: profile.name, email: profile.email })
                },
              },
              dom('option', { value: '' }, t('identity.default')),
              profiles.map((profile) => dom('option', { key: profile.id, value: profile.id }, identityText(profile))),
            ),
          ),
      lookup?.phase === 'ready' ? h(IdentityFields, { t, value: identity, disabled: !enabled, onChange: setEdited }) : null,
      state.error === null ? null : h(ErrorNotice, { t, display: describeError(state.error), onRetry: () => store.refresh() }),
      dom(
        'div',
        { className: 'git-scm-modal-actions git-scm-identity-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', disabled: state.initializing, onClick: onCancel }, t('action.cancel')),
        dom('button', { type: 'button', className: 'git-scm-button', disabled: state.initializing, onClick: () => store.initRepository() }, t('identity.initSkip')),
        lookup?.phase === 'ready'
          ? dom(
              'button',
              { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !submit },
              t(state.initializing ? 'state.initializing' : 'identity.initConfirm'),
            )
          : null,
      ),
    ),
  )
}

export function ManageIdentitiesDialog({
  t,
  store,
  repoId,
  library,
  defaultIdentity,
  busy,
  onCancel,
}: {
  readonly t: GitScmDialogTranslate
  readonly store: GitScmStore
  readonly repoId: string
  readonly library: GitIdentityLibrary
  readonly defaultIdentity?: GitCommitIdentity | null
  readonly busy: boolean
  readonly onCancel: () => void
}): ReactNode {
  const [draft, setDraft] = useState({ id: '', name: '', email: '', revision: library.revision })
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [error, setError] = useState<GitScmClientError | null>(null)
  const repoBusy = repoId !== '' && store.isBusy(repoId)
  const anyBusy = busy || repoBusy
  const editingExisting = draft.id !== ''
  const outdated = editingExisting && draft.revision !== library.revision
  const atLimit = !editingExisting && library.profiles.length >= GIT_IDENTITY_LIMIT
  const canSave =
    !anyBusy &&
    !outdated &&
    !atLimit &&
    draft.name.trim() !== '' &&
    draft.email.trim() !== ''

  const resetToNew = (): void => {
    setDraft({ id: '', name: '', email: '', revision: library.revision })
    setRemovingId(null)
    setError(null)
  }

  const selectForEdit = (profile: GitSavedIdentity): void => {
    setDraft({
      id: profile.id,
      name: profile.name,
      email: profile.email,
      revision: library.revision,
    })
    setRemovingId(null)
    setError(null)
  }

  const save = async (edit: GitIdentityEdit, revision: string): Promise<void> => {
    setError(null)
    try {
      const ok = await store.editIdentityLibrary(edit, revision, repoId)
      if (ok) {
        const nextRevision = store.getSnapshot().identityLibrary?.revision ?? revision
        setDraft({ id: '', name: '', email: '', revision: nextRevision })
        setRemovingId(null)
      }
    } catch (reason) {
      if (reason instanceof GitScmClientError) setError(reason)
    }
  }

  const editingProfile = editingExisting
    ? library.profiles.find((profile) => profile.id === draft.id)
    : undefined

  return h(
    GitScmModal,
    { title: t('identity.manage'), description: t('identity.managerHint'), busy: anyBusy, onCancel },
    dom(
      'div',
      { className: 'git-scm-identity-manager' },
      dom(
        'div',
        { className: 'git-scm-identity-list-section' },
        dom(
          'div',
          { className: 'git-scm-identity-section-head' },
          dom('span', { className: 'git-scm-field-label' }, t('identity.saved')),
          dom(
            'span',
            { className: 'git-scm-count' },
            `${String(library.profiles.length)}/${String(GIT_IDENTITY_LIMIT)}`,
          ),
        ),
        library.profiles.length === 0
          ? dom('p', { className: 'git-scm-identity-empty' }, t('identity.emptyLibrary'))
          : dom(
              'ul',
              { className: 'git-scm-identity-list', 'aria-label': t('identity.saved') },
              library.profiles.map((profile) => {
                const isDefault =
                  defaultIdentity !== undefined &&
                  defaultIdentity !== null &&
                  defaultIdentity.name === profile.name &&
                  defaultIdentity.email === profile.email
                const isEditing = draft.id === profile.id
                const confirmingDelete = removingId === profile.id
                const cardClass = isEditing
                  ? 'git-scm-identity-card git-scm-identity-card--editing'
                  : 'git-scm-identity-card'
                return dom(
                  'li',
                  { key: profile.id, className: cardClass },
                  dom(
                    'div',
                    { className: 'git-scm-identity-card-main' },
                    dom(
                      'div',
                      { className: 'git-scm-identity-card-info' },
                      dom(
                        'div',
                        { className: 'git-scm-identity-card-title' },
                        dom('span', { className: 'git-scm-identity-card-name' }, profile.name),
                        isDefault
                          ? dom('span', { className: 'git-scm-identity-badge' }, t('identity.isRepoDefault'))
                          : null,
                      ),
                      dom('span', { className: 'git-scm-identity-card-email' }, `<${profile.email}>`),
                    ),
                    dom(
                      'div',
                      { className: 'git-scm-identity-card-actions' },
                      repoId !== '' && !isDefault
                        ? dom(
                            'button',
                            {
                              type: 'button',
                              className: 'git-scm-button git-scm-button--small',
                              disabled: anyBusy,
                              title: t('identity.setRepoDefaultHint'),
                              onClick: () => {
                                store.setDefaultIdentity(repoId, { name: profile.name, email: profile.email })
                              },
                            },
                            t('identity.setRepoDefault'),
                          )
                        : null,
                      dom(
                        'button',
                        {
                          type: 'button',
                          className: isEditing
                            ? 'git-scm-iconbutton git-scm-iconbutton--active'
                            : 'git-scm-iconbutton',
                          disabled: anyBusy,
                          'aria-label': `${t('identity.edit')}: ${identityText(profile)}`,
                          title: t('identity.edit'),
                          onClick: () => selectForEdit(profile),
                        },
                        h(IconEdit, { size: 13 }),
                      ),
                      dom(
                        'button',
                        {
                          type: 'button',
                          className: 'git-scm-iconbutton git-scm-iconbutton--danger',
                          disabled: anyBusy,
                          'aria-label': `${t('identity.remove')}: ${identityText(profile)}`,
                          title: t('identity.remove'),
                          onClick: () => {
                            setRemovingId(confirmingDelete ? null : profile.id)
                            setError(null)
                          },
                        },
                        h(IconTrash, { size: 13 }),
                      ),
                    ),
                  ),
                  confirmingDelete
                    ? dom(
                        'div',
                        { className: 'git-scm-modal-warning git-scm-identity-delete-confirm', role: 'status' },
                        dom('p', {}, t('identity.deleteConfirm', { identity: identityText(profile) })),
                        dom(
                          'div',
                          { className: 'git-scm-identity-actions' },
                          dom(
                            'button',
                            {
                              type: 'button',
                              className: 'git-scm-button git-scm-button--small',
                              disabled: anyBusy,
                              onClick: () => setRemovingId(null),
                            },
                            t('action.cancel'),
                          ),
                          dom(
                            'button',
                            {
                              type: 'button',
                              className: 'git-scm-button git-scm-button--small git-scm-button--danger',
                              disabled: anyBusy,
                              onClick: () => {
                                void save({ action: 'delete', id: profile.id }, library.revision)
                              },
                            },
                            t('identity.remove'),
                          ),
                        ),
                      )
                    : null,
                )
              }),
            ),
      ),
      dom(
        'form',
        {
          className: 'git-scm-remote-form git-scm-identity-editor',
          'aria-busy': anyBusy,
          onSubmit: (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault()
            if (!canSave) return
            const identity = { name: draft.name, email: draft.email }
            if (editingExisting) {
              void save({ action: 'update', id: draft.id, identity }, draft.revision)
            } else {
              void save({ action: 'add', identity }, library.revision)
            }
          },
        },
        dom(
          'div',
          { className: 'git-scm-identity-section-head' },
          dom(
            'span',
            { className: 'git-scm-identity-editor-title' },
            editingExisting
              ? t('identity.editingNamed', { name: editingProfile?.name ?? draft.name })
              : t('identity.add'),
          ),
          editingExisting
            ? dom(
                'button',
                {
                  type: 'button',
                  className: 'git-scm-button git-scm-button--ghost',
                  disabled: anyBusy,
                  onClick: resetToNew,
                },
                h(IconPlus, { size: 11 }),
                t('identity.add'),
              )
            : null,
        ),
        h(IdentityFields, {
          t,
          value: draft,
          disabled: anyBusy,
          onChange: (identity) => setDraft((previous) => ({ ...previous, ...identity })),
        }),
        error === null ? null : h(ErrorNotice, { t, display: describeError(error) }),
        outdated
          ? dom(
              'p',
              { className: 'git-scm-commit-hint', role: 'status' },
              t('identity.reselect'),
              ' ',
              dom(
                'button',
                {
                  type: 'button',
                  className: 'git-scm-button git-scm-button--small',
                  disabled: anyBusy,
                  onClick: () => {
                    const latest = library.profiles.find((item) => item.id === draft.id)
                    if (latest !== undefined) selectForEdit(latest)
                    else resetToNew()
                  },
                },
                t('identity.refresh'),
              ),
            )
          : null,
        dom(
          'div',
          { className: 'git-scm-modal-actions git-scm-identity-actions' },
          dom(
            'button',
            { type: 'button', className: 'git-scm-button', disabled: anyBusy, onClick: onCancel },
            t('identity.done'),
          ),
          dom(
            'button',
            { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canSave },
            t('identity.save'),
          ),
        ),
      ),
    ),
  )
}

// ── Remote & Pull dialogs ────────────────────────────────────────────────────

export interface PullTargetDialogProps {
  readonly t: GitScmDialogTranslate
  readonly remotes: readonly GitRemoteInfo[]
  readonly initialBranch: string
  readonly noUpstream: boolean
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: (remote: string, branch: string, setUpstream: boolean) => void
}

export function PullTargetDialog(props: PullTargetDialogProps): ReactNode {
  const { t, remotes, initialBranch, noUpstream, busy } = props
  const [remote, setRemote] = useState(remotes[0]?.name ?? '')
  const [branch, setBranch] = useState(initialBranch)
  const [setUpstream, setSetUpstream] = useState(noUpstream)
  const canConfirm = !busy && remote !== '' && branch.trim() !== ''

  return h(
    GitScmModal,
    {
      title: t('pullFrom.title'),
      description: noUpstream ? t('pullFrom.noUpstream') : t('pullFrom.hint'),
      busy,
      onCancel: props.onCancel,
    },
    dom(
      'form',
      {
        className: 'git-scm-remote-form',
        'aria-busy': busy,
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (!canConfirm) return
          props.onConfirm(remote, branch.trim(), setUpstream)
        },
      },
      remotes.length === 0
        ? dom('p', { className: 'git-scm-modal-body' }, t('pullFrom.noRemote'))
        : dom(
            'label',
            { className: 'git-scm-remote-field' },
            dom('span', { className: 'git-scm-field-label' }, t('pullFrom.remote')),
            dom(
              'select',
              {
                className: 'git-scm-select',
                value: remote,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => setRemote(event.target.value),
              },
              remotes.map((entry) => dom('option', { key: entry.name, value: entry.name }, entry.name)),
            ),
          ),
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('pullFrom.branch')),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: branch,
          maxLength: 200,
          required: true,
          disabled: busy,
          spellCheck: false,
          autoComplete: 'off',
          onChange: (event: ChangeEvent<HTMLInputElement>) => setBranch(event.target.value),
        }),
      ),
      dom(
        'label',
        { className: 'git-scm-checkbox-field' },
        dom('input', {
          type: 'checkbox',
          checked: setUpstream,
          disabled: busy,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setSetUpstream(event.target.checked),
        }),
        dom('span', { className: 'git-scm-field-label' }, t('pullFrom.setUpstream')),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', disabled: busy, onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canConfirm },
          t(busy ? 'pullFrom.pulling' : 'pullFrom.confirm'),
        ),
      ),
    ),
  )
}

export interface RemoteConfigDialogProps {
  readonly t: GitScmDialogTranslate
  readonly name: string | undefined
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onSave: (name: string, change: GitRemoteConfigChange, onFailed: (error: GitScmClientError) => void) => void
}

type RemoteEdit = 'set-fetch-url' | 'set-push-url' | 'clear-push-url'

export function RemoteConfigDialog({ t, name, busy, onCancel, onSave }: RemoteConfigDialogProps): ReactNode {
  const [newName, setNewName] = useState('')
  const [edit, setEdit] = useState<RemoteEdit>('set-fetch-url')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<GitScmClientError | null>(null)
  const adding = name === undefined
  const clearing = !adding && edit === 'clear-push-url'
  const remoteName = name ?? newName.trim()
  const canSave = !busy && remoteName !== '' && (clearing || url.trim() !== '')

  return h(
    GitScmModal,
    {
      title: adding ? t('remote.add') : t('remote.editNamed', { name }),
      description: t('remote.scope'),
      busy,
      onCancel,
    },
    dom(
      'form',
      {
        className: 'git-scm-remote-form',
        'aria-busy': busy,
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (!canSave) return
          setError(null)
          onSave(
            remoteName,
            adding
              ? { action: 'add', url }
              : edit === 'set-fetch-url'
                ? { action: 'set-fetch-url', url }
                : { action: 'set-push-url', url: clearing ? null : url },
            setError,
          )
        },
      },
      adding
        ? dom(
            'label',
            { className: 'git-scm-remote-field' },
            dom('span', { className: 'git-scm-field-label' }, t('remote.name')),
            dom('input', {
              className: 'git-scm-input',
              type: 'text',
              value: newName,
              placeholder: 'origin',
              maxLength: 200,
              required: true,
              disabled: busy,
              spellCheck: false,
              autoComplete: 'off',
              onChange: (event: ChangeEvent<HTMLInputElement>) => setNewName(event.target.value),
            }),
          )
        : dom(
            'label',
            { className: 'git-scm-remote-field' },
            dom('span', { className: 'git-scm-field-label' }, t('remote.setting')),
            dom(
              'select',
              {
                className: 'git-scm-select',
                value: edit,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => {
                  const value = event.target.value
                  if (value !== 'set-fetch-url' && value !== 'set-push-url' && value !== 'clear-push-url') return
                  setEdit(value)
                  setUrl('')
                  setError(null)
                },
              },
              dom('option', { value: 'set-fetch-url' }, t('remote.fetchUrl')),
              dom('option', { value: 'set-push-url' }, t('remote.pushUrl')),
              dom('option', { value: 'clear-push-url' }, t('remote.clearPushUrl')),
            ),
          ),
      clearing
        ? dom('p', { className: 'git-scm-modal-body' }, t('remote.pushFallback'))
        : dom(
            'label',
            { className: 'git-scm-remote-field' },
            dom('span', { className: 'git-scm-field-label' }, t(adding || edit === 'set-fetch-url' ? 'remote.fetchUrl' : 'remote.pushUrl')),
            dom('input', {
              className: 'git-scm-input',
              type: 'text',
              value: url,
              maxLength: 2000,
              required: true,
              disabled: busy,
              spellCheck: false,
              autoComplete: 'off',
              onChange: (event: ChangeEvent<HTMLInputElement>) => setUrl(event.target.value),
            }),
          ),
      !adding && edit === 'set-fetch-url'
        ? dom('p', { className: 'git-scm-modal-body' }, t('remote.fetchAffectsPush'))
        : null,
      error === null ? null : h(ErrorNotice, { t, display: describeError(error) }),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', disabled: busy, onClick: onCancel }, t('action.cancel')),
        dom(
          'button',
          { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canSave },
          t(busy ? 'remote.saving' : 'remote.save'),
        ),
      ),
    ),
  )
}

// ── Branch, Clone, Stash, Discard & Rollback dialogs ─────────────────────────

/** One pending discard confirmation. */
export interface GitScmDiscardRequest {
  readonly repoId: string
  readonly paths: readonly string[]
}

export interface DiscardDialogProps {
  readonly t: GitScmDialogTranslate
  readonly request: GitScmDiscardRequest
  readonly onCancel: () => void
  readonly onConfirm: () => void
}

export function DiscardDialog(props: DiscardDialogProps): ReactNode {
  const { t, request, onCancel } = props
  const body =
    request.paths.length === 1
      ? t('discard.body', { path: request.paths[0] ?? '' })
      : t('discard.bodyMultiple', { count: request.paths.length })

  return h(
    GitScmModal,
    { title: t('discard.title'), description: body, initialFocusCancel: true, onCancel },
    dom('div', { className: 'git-scm-modal-warning' }, t('discard.warning')),
    dom(
      'div',
      { className: 'git-scm-modal-actions' },
      dom('button', { type: 'button', className: 'git-scm-button', onClick: onCancel }, t('action.cancel')),
      dom(
        'button',
        { type: 'button', className: 'git-scm-button git-scm-button--danger', onClick: props.onConfirm },
        t('action.confirmDiscard'),
      ),
    ),
  )
}

export interface NewBranchDialogProps {
  readonly t: GitScmDialogTranslate
  readonly startOptions: readonly string[]
  readonly onCancel: () => void
  readonly onConfirm: (name: string, start: string | undefined, checkout: boolean) => void
}

export function NewBranchDialog(props: NewBranchDialogProps): ReactNode {
  const { t } = props
  const [name, setName] = useState('')
  const [start, setStart] = useState('')
  const [checkout, setCheckout] = useState(true)
  const descId = useId()
  const canConfirm = name.trim() !== ''

  return h(
    GitScmModal,
    { title: t('dialog.newBranch.title'), describedById: descId, onCancel: props.onCancel },
    dom(
      'form',
      {
        id: descId,
        className: 'git-scm-remote-form',
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (canConfirm) props.onConfirm(name.trim(), start === '' ? undefined : start, checkout)
        },
      },
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.branchName')),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: name,
          required: true,
          spellCheck: false,
          autoFocus: true,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
        }),
      ),
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.branchStart')),
        dom(
          'select',
          {
            className: 'git-scm-select',
            value: start,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => setStart(event.target.value),
          },
          dom('option', { key: '', value: '' }, t('dialog.branchStartHead')),
          props.startOptions.map((option) => dom('option', { key: option, value: option }, option)),
        ),
      ),
      dom(
        'label',
        { className: 'git-scm-checkbox-field' },
        dom('input', {
          type: 'checkbox',
          checked: checkout,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setCheckout(event.target.checked),
        }),
        dom('span', { className: 'git-scm-field-label' }, t('dialog.branchCheckout')),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canConfirm },
          t('dialog.confirm'),
        ),
      ),
    ),
  )
}

export interface BranchFormDialogProps {
  readonly t: GitScmDialogTranslate
  readonly title: string
  readonly nameField: string
  readonly initialName: string
  readonly confirmLabel: string
  readonly extraField?: ReactNode
  readonly onCancel: () => void
  readonly onConfirm: (name: string) => void
}

export function BranchFormDialog(props: BranchFormDialogProps): ReactNode {
  const { t, title, nameField, initialName, confirmLabel } = props
  const [name, setName] = useState(initialName)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const descId = useId()
  const canConfirm = name.trim() !== ''

  useEffect(() => {
    inputRef.current?.select()
  }, [])

  return h(
    GitScmModal,
    { title, describedById: descId, onCancel: props.onCancel },
    dom(
      'form',
      {
        id: descId,
        className: 'git-scm-remote-form',
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (canConfirm) props.onConfirm(name.trim())
        },
      },
      props.extraField,
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, nameField),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: name,
          ref: inputRef,
          required: true,
          spellCheck: false,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
          onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              props.onCancel()
            }
          },
        }),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canConfirm },
          confirmLabel,
        ),
      ),
    ),
  )
}

export const RenameBranchDialog = BranchFormDialog

export interface DeleteBranchDialogProps {
  readonly t: GitScmDialogTranslate
  readonly name: string
  readonly onCancel: () => void
  readonly onConfirm: (force: boolean) => void
}

export function DeleteBranchDialog(props: DeleteBranchDialogProps): ReactNode {
  const { t, name } = props
  const [force, setForce] = useState(false)
  const descId = useId()

  return h(
    GitScmModal,
    {
      title: t('dialog.deleteBranch.title', { name }),
      describedById: descId,
      initialFocusCancel: true,
      onCancel: props.onCancel,
    },
    dom('div', { id: descId, className: 'git-scm-modal-warning' }, t('dialog.deleteBranch.warning')),
    dom(
      'div',
      { className: 'git-scm-remote-form' },
      dom(
        'label',
        { className: 'git-scm-checkbox-field' },
        dom('input', {
          type: 'checkbox',
          checked: force,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setForce(event.target.checked),
        }),
        dom('span', { className: 'git-scm-field-label' }, t('dialog.deleteBranch.force')),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          {
            type: 'button',
            className: force ? 'git-scm-button git-scm-button--danger' : 'git-scm-button git-scm-button--primary',
            onClick: () => props.onConfirm(force),
          },
          t('dialog.confirm'),
        ),
      ),
    ),
  )
}

export interface CloneDialogProps {
  readonly t: GitScmDialogTranslate
  readonly onCancel: () => void
  readonly onConfirm: (url: string, folder: string) => void
}

export function CloneDialog(props: CloneDialogProps): ReactNode {
  const { t } = props
  const [url, setUrl] = useState('')
  const [folder, setFolder] = useState('')
  const descId = useId()
  const canConfirm = url.trim() !== '' && folder.trim() !== ''

  return h(
    GitScmModal,
    { title: t('dialog.clone.title'), describedById: descId, onCancel: props.onCancel },
    dom(
      'form',
      {
        id: descId,
        className: 'git-scm-remote-form',
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          if (canConfirm) props.onConfirm(url.trim(), folder.trim())
        },
      },
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.cloneUrl')),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: url,
          required: true,
          spellCheck: false,
          autoFocus: true,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setUrl(event.target.value),
        }),
      ),
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.cloneFolder')),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: folder,
          required: true,
          spellCheck: false,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setFolder(event.target.value),
        }),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          { type: 'submit', className: 'git-scm-button git-scm-button--primary', disabled: !canConfirm },
          t('dialog.confirm'),
        ),
      ),
    ),
  )
}

export interface StashDialogProps {
  readonly t: GitScmDialogTranslate
  readonly hasUntracked: boolean
  readonly onCancel: () => void
  readonly onConfirm: (options: { message?: string; includeUntracked?: boolean }) => void
}

export function StashDialog(props: StashDialogProps): ReactNode {
  const { t } = props
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(false)

  return h(
    GitScmModal,
    { title: t('dialog.stash.title'), description: t('dialog.stash.warning'), onCancel: props.onCancel },
    dom(
      'form',
      {
        className: 'git-scm-remote-form',
        onSubmit: (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault()
          props.onConfirm({
            ...(message.trim() === '' ? {} : { message: message.trim() }),
            ...(includeUntracked ? { includeUntracked: true } : {}),
          })
        },
      },
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.stashMessage')),
        dom('input', {
          className: 'git-scm-input',
          type: 'text',
          value: message,
          spellCheck: false,
          autoFocus: true,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setMessage(event.target.value),
        }),
      ),
      dom(
        'label',
        { className: 'git-scm-checkbox-field' },
        dom('input', {
          type: 'checkbox',
          checked: includeUntracked,
          disabled: !props.hasUntracked,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setIncludeUntracked(event.target.checked),
        }),
        dom('span', { className: 'git-scm-field-label' }, t('dialog.stashUntracked')),
      ),
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom('button', { type: 'submit', className: 'git-scm-button git-scm-button--primary' }, t('dialog.confirm')),
      ),
    ),
  )
}

function dialogSubjectLine(hash: string, subject: string): ReactNode {
  return dom(
    'p',
    { className: 'git-scm-commit-meta' },
    dom('span', { className: 'git-scm-commit-hash' }, hash.slice(0, 8)),
    dom('span', { className: 'git-scm-commit-subject', title: subject }, subject),
  )
}

export interface RevertDialogProps {
  readonly t: GitScmDialogTranslate
  readonly hash: string
  readonly subject: string
  readonly merge: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}

export function RevertDialog(props: RevertDialogProps): ReactNode {
  const { t, hash, subject, merge } = props
  const descId = useId()
  return h(
    GitScmModal,
    { title: t('dialog.revert.title'), describedById: descId, onCancel: props.onCancel },
    dialogSubjectLine(hash, subject),
    dom('p', { id: descId, className: 'git-scm-modal-body' }, t('dialog.revert.body')),
    merge ? dom('p', { className: 'git-scm-modal-body' }, t('dialog.revert.mergeNote')) : null,
    dom(
      'div',
      { className: 'git-scm-modal-actions' },
      dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
      dom(
        'button',
        { type: 'button', className: 'git-scm-button git-scm-button--primary', onClick: props.onConfirm },
        t('dialog.confirm'),
      ),
    ),
  )
}

const RESET_MODES: readonly GitResetMode[] = ['soft', 'mixed', 'hard']

function resetModeKey(mode: GitResetMode): GitScmLocaleKey {
  switch (mode) {
    case 'soft':
      return 'dialog.reset.mode.soft'
    case 'mixed':
      return 'dialog.reset.mode.mixed'
    case 'hard':
      return 'dialog.reset.mode.hard'
  }
}

export interface ResetDialogProps {
  readonly t: GitScmDialogTranslate
  readonly hash: string
  readonly subject: string
  readonly initialMode: GitResetMode
  readonly onCancel: () => void
  readonly onConfirm: (mode: GitResetMode) => void
}

export function ResetDialog(props: ResetDialogProps): ReactNode {
  const { t, hash, subject } = props
  const [mode, setMode] = useState<GitResetMode>(props.initialMode)
  const [acknowledged, setAcknowledged] = useState(false)
  const descId = useId()
  const armed = mode !== 'hard' || acknowledged

  return h(
    GitScmModal,
    { title: t('dialog.reset.title'), describedById: descId, initialFocusCancel: true, onCancel: props.onCancel },
    dialogSubjectLine(hash, subject),
    dom('p', { id: descId, className: 'git-scm-modal-body' }, t('dialog.reset.body')),
    dom(
      'div',
      { className: 'git-scm-remote-form' },
      dom(
        'label',
        { className: 'git-scm-remote-field' },
        dom('span', { className: 'git-scm-field-label' }, t('dialog.reset.modeLabel')),
        dom(
          'select',
          {
            className: 'git-scm-select',
            value: mode,
            'aria-label': t('dialog.reset.modeLabel'),
            onChange: (event: ChangeEvent<HTMLSelectElement>) => {
              const value = event.target.value
              for (const option of RESET_MODES) {
                if (option === value) {
                  setMode(option)
                  setAcknowledged(false)
                }
              }
            },
          },
          RESET_MODES.map((option) => dom('option', { key: option, value: option }, t(resetModeKey(option)))),
        ),
      ),
      mode === 'hard'
        ? dom(
            'div',
            { className: 'git-scm-modal-warning' },
            dom('p', {}, t('dialog.reset.hardWarning')),
            dom(
              'label',
              { className: 'git-scm-checkbox-field' },
              dom('input', {
                type: 'checkbox',
                checked: acknowledged,
                onChange: (event: ChangeEvent<HTMLInputElement>) => setAcknowledged(event.target.checked),
              }),
              dom('span', { className: 'git-scm-field-label' }, t('dialog.reset.hardConfirm')),
            ),
          )
        : null,
      dom(
        'div',
        { className: 'git-scm-modal-actions' },
        dom('button', { type: 'button', className: 'git-scm-button', onClick: props.onCancel }, t('action.cancel')),
        dom(
          'button',
          {
            type: 'button',
            className: mode === 'hard' ? 'git-scm-button git-scm-button--danger' : 'git-scm-button git-scm-button--primary',
            disabled: !armed,
            onClick: () => props.onConfirm(mode),
          },
          t('dialog.confirm'),
        ),
      ),
    ),
  )
}
