/**
 * Copy owned by this plugin, in both shipped locales.
 *
 * The `en` and `zh` dictionaries are both typed `Record<GitScmLocaleKey, string>`
 * over one key union, so a key added to one language and forgotten in the other
 * is a compile error rather than a blank label at run time. The locale registry
 * requires the same thing at run time, and the client contract test asserts it
 * against the built bundle as well.
 *
 * Keys are flat and values may use `{name}` placeholders. Error copy is keyed
 * per {@link GitScmErrorCode} plus the four transport-level outcomes the Host's
 * `/api` fence can produce before a route handler runs.
 * @module @local/dsh-git-scm/client/locales
 */

/** Dictionary key union for the `gitScm` namespace. */
export interface GitScmLocaleKeys {
  /** Sidebar tab chip and page title. */
  'title': string
  /** Guide entry label. */
  'guide.new': string
  /** Guide entry description. */
  'guide.description': string

  /** Heading of the panel's own title bar. */
  'panel.heading': string
  /** Refresh the repository list. */
  'action.refresh': string
  /** Open the panel's overflow menu. */
  'action.more': string
  /** Expand every repository section. */
  'action.expandAll': string
  /** Collapse every repository section. */
  'action.collapseAll': string
  /** Stage one path. */
  'action.stage': string
  /** Unstage one path. */
  'action.unstage': string
  /** Discard worktree edits to one path. */
  'action.discard': string
  /** Stage every path in a group. */
  'action.stageAll': string
  /** Unstage every path in a group. */
  'action.unstageAll': string
  /** Discard every tracked path in a group. */
  'action.discardAll': string
  /** Show repository changes as a flat list. */
  'changes.view.list': string
  /** Show repository changes as a directory tree. */
  'changes.view.tree': string
  /** Accessible name of a directory row in the changes tree, with {path}. */
  'changes.dir': string
  /** Commit the staged index. */
  'action.commit': string
  /** Stage all unstaged/untracked changes and commit in one click. */
  'action.stageAllAndCommit': string
  /** Leave the diff panel and return to the change list. */
  'action.back': string
  /** Cancel the dialog. */
  'action.cancel': string
  /** Confirm the discard. */
  'action.confirmDiscard': string
  /** Retry the failed request. */
  'action.retry': string
  /** Disclosure label for the raw failure detail. */
  'action.details': string

  // ── Stage 3: network sync, branch tree, stash, and clone ──────────────────

  /** Fetch from the remote. */
  'action.fetch': string
  /** Pull the current branch's upstream. */
  'action.pull': string
  /** Push the current branch to its upstream. */
  'action.push': string
  /** Push the current branch and record it as the upstream (`-u`). */
  'action.pushSetUpstream': string
  /** Pull an explicitly named remote branch. */
  'action.pullFrom': string
  /** Pull then push in one turn. */
  'action.sync': string
  /** Check out a branch. */
  'action.checkout': string
  /** Create a new branch. */
  'action.newBranch': string
  /** Rename a branch. */
  'action.rename': string
  /** Delete a branch. */
  'action.delete': string
  /** Stash the working tree. */
  'action.stash': string
  /** Clone a repository into the workspace. */
  'action.clone': string
  /** Initialize a repository in the Session workspace itself. */
  'action.initRepository': string
  'identity.label': string
  'identity.default': string
  'identity.defaultNamed': string
  'identity.loading': string
  'identity.load': string
  'identity.unsupported': string
  'identity.manageUnavailable': string
  'identity.manage': string
  'identity.managerHint': string
  'identity.add': string
  'identity.saved': string
  'identity.save': string
  'identity.deleteConfirm': string
  'identity.remove': string
  'identity.name': string
  'identity.email': string
  'identity.once': string
  'identity.reselect': string
  'identity.refresh': string
  'identity.initTitle': string
  'identity.initHint': string
  'identity.initConfirm': string
  'identity.initSkip': string
  'identity.initPartial': string
  'identity.retryDefault': string
  'identity.onceBadge': string
  'identity.defaultBadge': string
  'identity.unconfigured': string
  'identity.unconfiguredHint': string
  'identity.savedSectionHint': string
  'identity.setRepoDefault': string
  'identity.setRepoDefaultHint': string
  'identity.isRepoDefault': string
  'identity.emptyLibrary': string
  'identity.editingNamed': string
  'identity.edit': string
  'identity.done': string
  'error.identityInvalid': string
  'error.identityConflict': string
  'error.identityUnavailable': string
  'error.identitySaveFailed': string
  'error.identityDuplicate': string
  'error.identityLimit': string
  /** Revert one commit by adding a commit that undoes it. */
  'action.revert': string
  /** Move the current branch pointer to one commit. */
  'action.reset': string
  /** Toolbar label for the refs view's actions. */
  'refs.actionsLabel': string
  'refs.remoteProgress': string
  'refs.hint.fetch': string
  'refs.hint.pull': string
  'refs.hint.push': string
  'refs.hint.pushSetUpstream': string
  'refs.hint.sync': string
  'refs.hint.addRemote': string
  'refs.hint.pullFrom': string
  'refs.hint.newBranch': string
  'refs.hint.stash': string
  'refs.hint.clone': string
  /** The stash section's heading. */
  'stash.title': string
  /** Shown while the stash list is being read. */
  'stash.loading': string
  /** The repository has no stash entries. */
  'stash.empty': string
  /** The stash list could not be read. */
  'stash.listFailed': string
  /** A stash entry without a message. */
  'stash.unnamed': string
  /** Restore one stash entry. */
  'stash.pop': string
  /** Re-read the repository's stash list. */
  'stash.refresh': string
  /** The new-branch dialog's heading. */
  'dialog.newBranch.title': string
  /** The rename dialog's heading, with {name}. */
  'dialog.rename.title': string
  /** The name field's label. */
  'dialog.branchName': string
  /** The start-point field's label. */
  'dialog.branchStart': string
  /** The start point dropdown's "HEAD" option. */
  'dialog.branchStartHead': string
  /** Switch to the branch after creating it. */
  'dialog.branchCheckout': string
  /** The clone dialog's heading. */
  'dialog.clone.title': string
  /** The folder field's label. */
  'dialog.cloneFolder': string
  /** The URL field's label. */
  'dialog.cloneUrl': string
  /** The delete confirmation's heading, with {name}. */
  'dialog.deleteBranch.title': string
  /** The delete confirmation's warning. */
  'dialog.deleteBranch.warning': string
  /** Force-delete an unmerged branch. */
  'dialog.deleteBranch.force': string
  /** The stash confirmation's heading. */
  'dialog.stash.title': string
  /** The stash confirmation's warning about untracked files. */
  'dialog.stash.warning': string
  /** The stash message field's label. */
  'dialog.stashMessage': string
  /** Include untracked files in the stash. */
  'dialog.stashUntracked': string
  /** The revert confirmation's heading. */
  'dialog.revert.title': string
  /** The revert confirmation's body: it adds a commit and rewrites nothing. */
  'dialog.revert.body': string
  /** The revert confirmation's note about a merge commit's first parent. */
  'dialog.revert.mergeNote': string
  /** The reset confirmation's heading. */
  'dialog.reset.title': string
  /** The reset confirmation's body: it moves the branch pointer. */
  'dialog.reset.body': string
  /** The reset confirmation's warning, shown only for `hard`. */
  'dialog.reset.hardWarning': string
  /** The acknowledgement the user must tick before a hard reset. */
  'dialog.reset.hardConfirm': string
  /** The reset mode that keeps the index and the working tree. */
  'dialog.reset.mode.soft': string
  /** The reset mode that keeps the working tree and resets the index. */
  'dialog.reset.mode.mixed': string
  /** The reset mode that also discards the index and the working tree. */
  'dialog.reset.mode.hard': string
  /** Accessible name of the reset mode selector. */
  'dialog.reset.modeLabel': string
  /** The dialog's confirm button. */
  'dialog.confirm': string

  /** Shown while the first discovery pass is in flight. */
  'state.loading': string
  /** No repository was discovered. */
  'state.empty': string
  /** How to get a repository. */
  'state.emptyHint': string
  /** The repository has no changes. */
  'state.clean': string
  /** Discovery stopped at its own limits. */
  'state.scanTruncated': string
  /** The workspace the scan ran from. */
  'state.workspace': string
  /** The workspace watch is live, so the panel refreshes itself. */
  'state.live': string
  /** Nothing is staged, so there is nothing to commit. */
  'state.noStaged': string
  /** A repository mutation is in flight. */
  'state.busy': string
  /** A repository initialization is in flight. */
  'state.initializing': string
  /** The workspace refreshes itself on a timer, with {interval}. */
  'state.autoRefresh': string

  /** Accessible name of the auto-refresh interval selector. */
  'interval.label': string
  /** Auto refresh is disabled. */
  'interval.off': string
  /** Refresh every 30 seconds. */
  'interval.30s': string
  /** Refresh every minute. */
  'interval.1m': string
  /** Refresh every 5 minutes. */
  'interval.5m': string

  /** Current branch name. */
  'branch.name': string
  /** HEAD is detached. */
  'branch.detached': string
  /** The branch has no commits yet. */
  'branch.unborn': string

  /** Merge-conflict group. */
  'group.conflicted': string
  /** Staged-changes group. */
  'group.staged': string
  /** Unstaged worktree-changes group. */
  'group.worktree': string
  /** Untracked group. */
  'group.untracked': string

  /** Commit message placeholder, naming the submit chord. */
  'commit.placeholder': string
  /** Accessible name of the commit message field. */
  'commit.label': string
  /** The message is empty after trimming. */
  'commit.emptyMessage': string
  'commit.bodyLabel': string
  'commit.bodyPlaceholder': string
  'commit.addBody': string
  'commit.hideBody': string
  'commit.aiInfoLabel': string
  'commit.aiLanguage': string
  'commit.generate': string
  'commit.generating': string
  'commit.aiNotice': string
  'commit.replace': string
  'commit.replaceNotice': string
  'commit.truncated': string
  'commit.privacyTitle': string
  'commit.privacyHint': string
  'commit.privacyCommitAnyway': string
  'error.aiUnavailable': string
  'error.aiFailed': string
  'error.noChanges': string

  /** A path was added. */
  'status.added': string
  /** A path was modified. */
  'status.modified': string
  /** A path was deleted. */
  'status.deleted': string
  /** A path was renamed. */
  'status.renamed': string
  /** A path was copied. */
  'status.copied': string
  /** A path is untracked. */
  'status.untracked': string
  /** A path is in a merge conflict. */
  'status.conflicted': string
  /** A path changed in a way git did not classify. */
  'status.unknown': string
  /** Tooltip naming the previous path of a rename or copy. */
  'status.renamedFrom': string

  /** Accessible name of the diff panel. */
  'diff.heading': string
  /** The diff is the index against HEAD. */
  'diff.area.staged': string
  /** The diff is the working tree against the index. */
  'diff.area.worktree': string
  /** The diff is being read. */
  'diff.loading': string
  /** The Host clipped the diff at its size ceiling. */
  'diff.truncated': string
  /** The path is binary, so no textual diff is shown. */
  'diff.binary': string
  /** The Host reported no textual difference. */
  'diff.empty': string
  /** The diff is one path as of one commit, with {hash}. */
  'diff.commit': string
  /** Accessible name of the commit diff's changed-file selector. */
  'diff.fileSelect': string
  /** One changed-file row of that selector, with its counts. */
  'diff.fileOption': string
  /** One changed-file row of that selector whose counts git could not take. */
  'diff.fileOptionPlain': string
  /** A folded stretch of unchanged lines between two hunks, with {count}. */
  'diff.gap': string
  /** The folded stretch is being read from both revisions. */
  'diff.gapLoading': string
  /** The revision on one side of the gap has no such file. */
  'diff.gapMissing': string
  /** The folded stretch could not be read. */
  'diff.gapFailed': string
  /** Accessible name and tooltip of a folded long line. */
  'diff.foldLine': string
  /** Accessible name of a rewritten (mod) line. */
  'diff.mod': string
  /** Step to the previous changed file in the diff panel. */
  'diff.prevFile': string
  /** Step to the next changed file in the diff panel. */
  'diff.nextFile': string
  /** Position of the current file in the diff list, with {current} and {total}. */
  'diff.filePosition': string
  /** Toggle soft word wrapping in the diff panel. */
  'diff.wordWrap': string
  /** Summary label of the collapsed diff file header, with {count}. */
  'diff.metaSummary': string

  /** Discard dialog title. */
  'discard.title': string
  /** Discard dialog body for one path. */
  'discard.body': string
  /** Discard dialog body for several paths. */
  'discard.bodyMultiple': string
  /** Discard dialog's irreversibility warning. */
  'discard.warning': string

  /** The browser is not authorized for this route. */
  'error.unauthorized': string
  /** No route answered; the Host half is not loaded. */
  'error.routeMissing': string
  /** The request exceeded the Host's body ceiling. */
  'error.tooLarge': string
  /** The route answered below the envelope. */
  'error.transport': string
  /** The request never completed. */
  'error.network': string
  /** The route answered with something that is not an envelope. */
  'error.unrecognized': string

  /** `git-scm/git-unavailable`. */
  'error.gitUnavailable': string
  /** `git-scm/session-unavailable`. */
  'error.sessionUnavailable': string
  /** `git-scm/no-repository`. */
  'error.noRepository': string
  /** `git-scm/repository-unavailable`. */
  'error.repositoryUnavailable': string
  /** `git-scm/invalid-request`. */
  'error.invalidRequest': string
  /** `git-scm/path-outside-repository`. */
  'error.pathOutsideRepository': string
  /** `git-scm/nothing-staged`. */
  'error.nothingStaged': string
  /** `git-scm/empty-message`. */
  'error.emptyMessage': string
  /** `git-scm/privacy-findings`. */
  'error.privacyFindings': string
  /** `git-scm/git-failed`. */
  'error.gitFailed': string
  /** `git-scm/timeout`. */
  'error.timeout': string
  /** `git-scm/output-too-large`. */
  'error.outputTooLarge': string
  /** `git-scm/sync-conflict`. */
  'error.syncConflict': string
  /** `git-scm/no-upstream`. */
  'error.noUpstream': string
  /** `git-scm/checkout-conflict`. */
  'error.checkoutConflict': string
  /** `git-scm/branch-not-found`. */
  'error.branchNotFound': string
  'error.remoteAlreadyExists': string
  'error.remoteNotFound': string
  'error.remoteUrlInvalid': string
  'error.remoteConfigConflict': string
  'error.remoteConfigFailed': string
  /** `git-scm/clone-refused`. */
  'error.cloneRefused': string
  /** `git-scm/init-refused`. */
  'error.initRefused': string
  /** `git-scm/revert-conflict`. */
  'error.revertConflict': string
  /** `git-scm/commit-unreachable`. */
  'error.commitUnreachable': string
  /** `git-scm/commit-not-found`. */
  'error.commitNotFound': string
  /** `git-scm/internal`. */
  'error.internal': string

  // ── Stage 2: browsing and diagnostics ──────────────────────────────────────

  /** Title-bar segment switching to the change list. */
  'view.changes': string
  /** Title-bar segment switching to the commit history. */
  'view.history': string
  /** Title-bar segment switching to the branch, remote, and tag list. */
  'view.refs': string
  /** Title-bar segment switching to the recorded Git output. */
  'view.output': string
  /** Accessible name of the view switch. */
  'view.switch': string

  /** The commit history is being read. */
  'history.loading': string
  /** The repository has no commits on this filter. */
  'history.empty': string
  /** The repository has no commits at all. */
  'history.emptyHint': string
  /** A filter is hiding every commit in the page. */
  'history.filteredEmpty': string
  /** Load the next page of history. */
  'history.loadMore': string
  /** The pages loaded have reached the service's own ceiling. */
  'history.limitReached': string
  /** The Host stopped the history at its limit. */
  'history.truncated': string
  /** Accessible name of the history's sort control. */
  'history.sortLabel': string
  /** Sort by commit date. */
  'history.sort.date': string
  /** Sort by author name. */
  'history.sort.author': string
  /** Sort by subject line. */
  'history.sort.message': string
  /** Sort topologically, so a commit always precedes its parents. */
  'history.sort.topological': string
  /** Accessible name of the sort-direction control. */
  'history.directionLabel': string
  /** Newest first. */
  'history.direction.desc': string
  /** Oldest first. */
  'history.direction.asc': string
  /** Accessible name of the search field. */
  'history.searchLabel': string
  /** Search field placeholder. */
  'history.searchPlaceholder': string
  /** Accessible name of the author filter. */
  'history.authorLabel': string
  /** Author filter placeholder. */
  'history.authorPlaceholder': string
  /** Accessible name of the branch filter. */
  'history.branchLabel': string
  /** The branch filter's unfiltered option (all branches, remotes, and tags). */
  'history.branchAll': string
  /** The branch filter option restricting history to the current HEAD lineage. */
  'history.branchCurrent': string
  /** Clear every filter. */
  'history.clearFilters': string
  /** The graph cannot be drawn in this ordering. */
  'history.graphUnavailable': string
  /** Accessible name of one commit row. */
  'history.commitLabel': string
  /** The commit detail's parent list. */
  'history.parents': string
  /** A commit with no parents. */
  'history.noParents': string
  /** The commit detail's author line. */
  'history.author': string
  /** The commit detail's date line. */
  'history.date': string
  /** The commit detail's hash line. */
  'history.hash': string
  /** Copy the commit hash to the clipboard. */
  'history.copyHash': string
  /** Confirmation shown briefly after copying the commit hash. */
  'history.copiedHash': string
  /** The commit detail's ref list. */
  'history.refs': string
  /** The commit detail's full message. */
  'history.message': string
  /** The commit detail has no body beyond its subject. */
  'history.noMessageBody': string
  /** A commit hash the service sent twice; the repeat is dropped. */
  'history.duplicate': string
  /** Badge marking a commit with more than one parent. */
  'history.merge': string
  /** Notice after a revert that landed but left conflict markers. */
  'history.revertConflict': string
  /** Why Reset is refused for a commit that is not on the current branch. */
  'history.resetUnreachable': string
  /** Just now. */
  'history.time.now': string
  /** Minutes ago, `{count}`. */
  'history.time.minute': string
  /** Hours ago, `{count}`. */
  'history.time.hour': string
  /** Days ago, `{count}`. */
  'history.time.day': string
  /** Months ago, `{count}`. */
  'history.time.month': string
  /** Years ago, `{count}`. */
  'history.time.year': string
  /** The commit date is missing or unreadable. */
  'history.time.unknown': string

  /** Accessible name of one commit's changed-file section. */
  'history.files': string
  /** The changed-file section's heading, with {count}. */
  'history.files.count': string
  /** One commit's changed files are being read. */
  'history.files.loading': string
  /** The commit changes no files. */
  'history.files.empty': string
  /** Show the changed files as a flat list. */
  'history.files.list': string
  /** Show the changed files as a directory tree. */
  'history.files.tree': string
  /** Accessible name of one directory row's disclosure, with {path}. */
  'history.files.dir': string
  /** One file's added and removed line counts, with {additions} and {deletions}. */
  'history.files.counts': string

  /** Local branches. */
  'refs.group.branches': string
  /** Remote-tracking branches and their remotes. */
  'refs.group.remotes': string
  /** Tags. */
  'refs.group.tags': string
  /** A local branch. */
  'refs.kind.branch': string
  /** A remote-tracking branch. */
  'refs.kind.remote': string
  /** A tag. */
  'refs.kind.tag': string
  /** Badge marking the branch HEAD is on. */
  'refs.current': string
  /** Shown while the ref list is being read. */
  'refs.loading': string
  /** The repository has no refs of this kind. */
  'refs.empty': string
  /** One remote's fetch URL. */
  'refs.fetchUrl': string
  /** One remote's push URL. */
  'refs.pushUrl': string
  'remote.add': string
  'remote.edit': string
  'remote.editNamed': string
  'remote.name': string
  'remote.setting': string
  'remote.fetchUrl': string
  'remote.pushUrl': string
  'remote.clearPushUrl': string
  'remote.fetchAffectsPush': string
  'remote.pushFallback': string
  'remote.scope': string
  'remote.save': string
  'remote.saving': string
  /** Title of the pull-target dialog. */
  'pullFrom.title': string
  /** Explains what the pull-target dialog does. */
  'pullFrom.hint': string
  /** The remote field label. */
  'pullFrom.remote': string
  /** The remote branch field label. */
  'pullFrom.branch': string
  /** The record-upstream checkbox. */
  'pullFrom.setUpstream': string
  /** Shown when the repository has no remote to pull from. */
  'pullFrom.noRemote': string
  /** Shown when the open dialog inherited a no-upstream refusal. */
  'pullFrom.noUpstream': string
  /** The confirm button. */
  'pullFrom.confirm': string
  /** The confirm button while the pull runs. */
  'pullFrom.pulling': string
  /** The read-only notice the browsing views carry. */
  'refs.readOnly': string
  /** Accessible name of the history view's graph column. */
  'graph.label': string

  /** Shown while the recorded Git output is being read. */
  'output.loading': string
  /** No Git command has been recorded for this repository. */
  'output.empty': string
  /** Re-read the recorded Git output. */
  'output.refresh': string
  /** Summary of how many recorded commands failed. */
  'output.failureSummary': string
  /** One recorded command's exit code. */
  'output.exitCode': string
  /** One recorded command's duration. */
  'output.duration': string
  /** When one recorded command started. */
  'output.startedAt': string
  /** The command produced no output on either stream. */
  'output.noOutput': string
  /** The command's standard output. */
  'output.stdout': string
  /** The command's standard error. */
  'output.stderr': string
  /** The overview of every recorded command. */
  'output.listLabel': string
  /** A recorded command that succeeded. */
  'output.state.ok': string
  /** A recorded command that exited non-zero. */
  'output.state.failed': string
  /** A recorded command that ran past its deadline or was cancelled. */
  'output.state.timedOut': string
  /** Heading of the collapsible Git Output dock at the bottom of the sidebar. */
  'output.dockTitle': string
  /** Accessible label for the Git Output dock's resize handle. */
  'output.resize': string
}

/** Any key in the `gitScm` namespace. */
export type GitScmLocaleKey = keyof GitScmLocaleKeys

/** English dictionary. */
export const en: Record<GitScmLocaleKey, string> = {
  'title': 'Source Control',
  'guide.new': 'Source control',
  'guide.description': 'Review changes in the working tree and stage, unstage, or discard them.',
  'panel.heading': 'Source Control',
  'action.refresh': 'Refresh repositories',
  'action.more': 'More actions',
  'action.expandAll': 'Expand all repositories',
  'action.collapseAll': 'Collapse all repositories',
  'action.stage': 'Stage changes',
  'action.unstage': 'Unstage changes',
  'action.discard': 'Discard changes',
  'action.stageAll': 'Stage all changes in this group',
  'action.unstageAll': 'Unstage all changes in this group',
  'action.discardAll': 'Discard all changes in this group',
  'changes.view.list': 'View as list',
  'changes.view.tree': 'View as tree',
  'changes.dir': 'Folder {path}',
  'action.commit': 'Commit',
  'action.stageAllAndCommit': 'Stage All & Commit',
  'action.back': 'Back to the change list',
  'action.cancel': 'Cancel',
  'action.confirmDiscard': 'Discard',
  'action.retry': 'Retry',
  'action.details': 'Details',

  'action.fetch': 'Fetch',
  'action.pull': 'Pull',
  'action.push': 'Push',
  'action.pushSetUpstream': 'Push and set upstream',
  'action.pullFrom': 'Pull from remote…',
  'action.sync': 'Pull & Push',
  'action.checkout': 'Checkout',
  'action.newBranch': 'New Branch',
  'action.rename': 'Rename',
  'action.delete': 'Delete',
  'action.stash': 'Stash',
  'action.clone': 'Clone…',
  'action.initRepository': 'Initialize repository',
  'identity.label': "Commit identity",
  'identity.default': "Git default",
  'identity.defaultNamed': "Git default: {identity}",
  'identity.loading': "Loading commit identities…",
  'identity.load': "Load identities",
  'identity.unsupported': "This Host does not support choosing a commit identity.",
  'identity.manageUnavailable': "The identity library is read-only on this Host.",
  'identity.manage': "Manage identities",
  'identity.managerHint': "Saved identities are shared by repositories in this DSH profile. Changes here do not modify Git defaults or existing commits.",
  'identity.add': "New identity",
  'identity.saved': "Saved identities",
  'identity.save': "Save identity",
  'identity.deleteConfirm': "Remove {identity} from the library? Existing commits are unchanged.",
  'identity.remove': "Remove",
  'identity.name': "Git name",
  'identity.email': "Git email",
  'identity.once': "Applies to the next commit only. It does not change remote sign-in.",
  'identity.reselect': "The identity is no longer confirmed. Refresh and choose again.",
  'identity.refresh': "Refresh identities",
  'identity.initTitle': "Confirm Git identity",
  'identity.initHint': "These values become this repository’s Git defaults. Git environment settings may override them. The email is visible to anyone who can read your commits.",
  'identity.initConfirm': "Confirm and initialize",
  'identity.initSkip': "Initialize without setting identity",
  'identity.initPartial': "The repository was initialized, but its default Git identity may be incomplete. Check that Git’s local configuration is writable and retry.",
  'identity.retryDefault': "Retry saving repository default",
  'identity.onceBadge': 'Once',
  'identity.defaultBadge': 'Default',
  'identity.unconfigured': 'No identity set',
  'identity.unconfiguredHint': 'Choose a saved identity or set a repository default before committing.',
  'identity.savedSectionHint': 'Saved identities (click for next commit)',
  'identity.setRepoDefault': 'Set default',
  'identity.setRepoDefaultHint': 'Write user.name and user.email to this repository’s local Git config',
  'identity.isRepoDefault': 'Repo default',
  'identity.emptyLibrary': 'No saved identities yet. Add one below to switch authors quickly.',
  'identity.editingNamed': 'Edit identity: {name}',
  'identity.edit': 'Edit',
  'identity.done': 'Done',
  'error.identityInvalid': "Enter a valid Git name and email address.",
  'error.identityConflict': "The identity library changed. Refresh and select the identity again.",
  'error.identityUnavailable': "The identity library is unavailable in the current DSH profile.",
  'error.identitySaveFailed': "DSH could not save the identity library. Check the current profile settings.",
  'error.identityDuplicate': "This name and email are already saved.",
  'error.identityLimit': "You can save up to 20 identities.",
  'action.revert': 'Revert',
  'action.reset': 'Reset',
  'refs.actionsLabel': 'Repository actions',
  'refs.remoteProgress': 'Running a remote Git operation…',
  'refs.hint.fetch': 'Update remote-tracking information without merging into the current branch.',
  'refs.hint.pull': 'Fast-forward the current branch from its upstream.',
  'refs.hint.push': 'Publish local commits to the configured push destination.',
  'refs.hint.pushSetUpstream': 'Publish the branch and set its remote counterpart as the upstream.',
  'refs.hint.sync': 'Pull with fast-forward only, then push if the pull succeeds.',
  'refs.hint.addRemote': 'Save a remote name and address without connecting to it.',
  'refs.hint.pullFrom': 'Choose a remote and branch to fast-forward the current branch.',
  'refs.hint.newBranch': 'Create a local branch from the current commit or a chosen starting point.',
  'refs.hint.stash': 'Temporarily save uncommitted changes so you can restore them later.',
  'refs.hint.clone': 'Copy a Git repository into the current workspace.',
  'stash.title': 'Stash ({count})',
  'stash.loading': 'Reading the stash…',
  'stash.empty': 'No stash entries.',
  'stash.listFailed': 'The stash list could not be read.',
  'stash.unnamed': '(no message)',
  'stash.pop': 'Pop',
  'stash.refresh': 'Refresh stash list',
  'dialog.newBranch.title': 'Create a branch',
  'dialog.rename.title': 'Rename {name}',
  'dialog.branchName': 'Name',
  'dialog.branchStart': 'Start from',
  'dialog.branchStartHead': 'Current branch (HEAD)',
  'dialog.branchCheckout': 'Switch to the new branch',
  'dialog.clone.title': 'Clone a repository',
  'dialog.cloneFolder': 'Folder name (in the Session workspace)',
  'dialog.cloneUrl': 'Repository URL',
  'dialog.deleteBranch.title': 'Delete {name}?',
  'dialog.deleteBranch.warning': 'Git refuses to delete a branch whose commits are not merged. Force-deleting discards those commits from the branch name.',
  'dialog.deleteBranch.force': 'Force delete (discard unmerged commits)',
  'dialog.stash.title': 'Stash changes?',
  'dialog.stash.warning': 'Untracked files are not stashed unless this is checked; they stay in the working tree otherwise.',
  'dialog.stashMessage': 'Message (optional)',
  'dialog.stashUntracked': 'Include untracked files',
  'dialog.revert.title': 'Revert this commit?',
  'dialog.revert.body': 'This adds a new commit that undoes these changes. The existing history is not rewritten, so it is safe on a branch you have already pushed.',
  'dialog.revert.mergeNote': 'This is a merge commit: it will be reverted against its first parent, undoing the changes the merge brought in.',
  'dialog.reset.title': 'Reset the current branch to this commit?',
  'dialog.reset.body': 'This moves the current branch to this commit. Later commits are dropped from the branch, and pushing afterwards may be refused.',
  'dialog.reset.hardWarning': 'Hard reset also discards every local change in the working tree. Those changes cannot be recovered from git.',
  'dialog.reset.hardConfirm': 'I understand the discarded changes cannot be recovered',
  'dialog.reset.mode.soft': 'Soft — keep all changes staged',
  'dialog.reset.mode.mixed': 'Mixed — keep changes, unstaged',
  'dialog.reset.mode.hard': 'Hard — discard all changes',
  'dialog.reset.modeLabel': 'How far to reset',
  'dialog.confirm': 'Confirm',
  'state.loading': 'Loading repositories…',
  'state.empty': 'No Git repository found in this workspace.',
  'state.emptyHint': 'Initialize a repository with git init, or use the button below.',
  'state.clean': 'No changes in this repository.',
  'state.scanTruncated': 'Repository discovery stopped early; this list may be incomplete.',
  'state.workspace': 'Workspace: {path}',
  'state.live': 'Live',
  'state.noStaged': 'Stage changes before committing.',
  'state.busy': 'Working…',
  'state.initializing': 'Initializing…',
  'state.autoRefresh': 'Auto refresh: {interval}',
  'interval.label': 'Auto refresh',
  'interval.off': 'Off',
  'interval.30s': 'Every 30s',
  'interval.1m': 'Every minute',
  'interval.5m': 'Every 5 minutes',
  'branch.name': 'On {name}',
  'branch.detached': 'Detached HEAD',
  'branch.unborn': 'No commits yet',
  'group.conflicted': 'Merge conflicts',
  'group.staged': 'Staged changes',
  'group.worktree': 'Changes',
  'group.untracked': 'Untracked',
  'commit.placeholder': 'Title (Ctrl+Enter to commit)',
  'commit.label': 'Commit title',
  'commit.emptyMessage': 'Enter a commit title.',
  'commit.bodyLabel': 'Commit body (optional)',
  'commit.bodyPlaceholder': 'Description (optional, Ctrl+Enter to commit)',
  'commit.addBody': 'Add description',
  'commit.hideBody': 'Hide description',
  'commit.aiInfoLabel': 'About AI commit generation',
  'commit.aiLanguage': 'en',
  'commit.generate': 'AI generate',
  'commit.generating': 'Generating…',
  'commit.aiNotice': 'AI sends all current changes, including untracked files, to this session’s model. Only staged changes will be committed.',
  'commit.replace': 'Replace title and body',
  'commit.replaceNotice': 'Replace your current title and body with this suggestion? Editing either field cancels this suggestion.',
  'commit.truncated': 'Some change content was omitted or truncated. Review the suggestion.',
  'commit.privacyTitle': 'Potential sensitive info detected in staged changes',
  'commit.privacyHint': 'Review the flagged locations before committing, or confirm to commit anyway.',
  'commit.privacyCommitAnyway': 'Commit anyway',
  'error.aiUnavailable': 'The session model or AI service is unavailable.',
  'error.aiFailed': 'AI generation failed. Your message was kept. Try again.',
  'error.noChanges': 'There are no changes to describe.',
  'status.added': 'Added',
  'status.modified': 'Modified',
  'status.deleted': 'Deleted',
  'status.renamed': 'Renamed',
  'status.copied': 'Copied',
  'status.untracked': 'Untracked',
  'status.conflicted': 'Conflicted',
  'status.unknown': 'Changed',
  'status.renamedFrom': 'Renamed from {path}',
  'diff.heading': 'Diff',
  'diff.area.staged': 'Staged',
  'diff.area.worktree': 'Working tree',
  'diff.loading': 'Loading diff…',
  'diff.truncated': 'The diff was longer than the size limit and is shown truncated.',
  'diff.binary': 'Binary file; no textual diff is available.',
  'diff.empty': 'No textual difference.',
  'diff.commit': 'Commit {hash}',
  'diff.fileSelect': 'Changed file',
  'diff.fileOption': '{status} {path}, +{additions} −{deletions} lines',
  'diff.fileOptionPlain': '{status} {path}',
  'diff.gap': '{count} unchanged lines',
  'diff.gapLoading': 'Loading unchanged lines…',
  'diff.gapMissing': 'This side has no such file',
  'diff.gapFailed': 'Unchanged lines could not be loaded',
  'diff.foldLine': 'Folded long line',
  'diff.mod': 'Changed line',
  'diff.prevFile': 'Previous file',
  'diff.nextFile': 'Next file',
  'diff.filePosition': '{current} / {total}',
  'diff.wordWrap': 'Toggle word wrap',
  'diff.metaSummary': 'File header ({count} lines)',
  'discard.title': 'Discard changes?',
  'discard.body': 'Discard changes to {path}?',
  'discard.bodyMultiple': 'Discard changes to {count} files?',
  'discard.warning': 'Discarded edits are not recoverable from Git.',
  'error.unauthorized': 'Not authorized. Reload the page and sign in again.',
  'error.routeMissing': 'The Git service is not available in this build.',
  'error.tooLarge': 'The request was larger than the Git service accepts.',
  'error.transport': 'The Git service request failed (HTTP {status}).',
  'error.network': 'Could not reach the Git service.',
  'error.unrecognized': 'The Git service returned an unrecognized response.',
  'error.gitUnavailable': 'Git is not available in this session.',
  'error.sessionUnavailable': 'This session has no working directory to scan.',
  'error.noRepository': 'No repository was found for this session.',
  'error.repositoryUnavailable': 'That repository is no longer available. Refresh.',
  'error.invalidRequest': 'The request was rejected as malformed.',
  'error.pathOutsideRepository': 'That path is outside the repository.',
  'error.nothingStaged': 'Nothing is staged to commit.',
  'error.emptyMessage': 'Enter a commit message.',
  'error.privacyFindings': 'Commit paused: possible credentials or local machine paths were detected in staged additions.',
  'error.gitFailed': 'A Git command failed.',
  'error.timeout': 'The Git command timed out.',
  'error.outputTooLarge': 'The Git output was larger than the size limit.',
  'error.syncConflict': 'Sync was refused: the remote would not fast-forward, or no remote is configured. Fetch first, then decide how to reconcile.',
  'error.noUpstream': 'This branch tracks nothing, so there is nowhere to pull from. Use "Pull from remote…" to choose a remote branch, or "Push and set upstream" to create one.',
  'error.checkoutConflict': 'Checkout was refused: it would overwrite local changes. Stash or commit first.',
  'error.branchNotFound': 'That branch or remote does not exist in this repository.',
  'error.remoteAlreadyExists': 'A remote with that name already exists. Use its edit button or choose another name.',
  'error.remoteNotFound': 'That remote no longer exists. Cancel and refresh the branch list.',
  'error.remoteUrlInvalid': 'Enter an HTTP(S), SSH, Git, or file URL, or an absolute path. Do not include passwords, an HTTP username, a query, or a fragment.',
  'error.remoteConfigConflict': 'This address has multiple values or is set in another Git configuration file. Edit it with Git in the terminal.',
  'error.remoteConfigFailed': 'Could not read or save the remote. Check repository permissions and whether another Git operation holds the config lock, then refresh before retrying.',
  'error.cloneRefused': 'Clone was refused: the folder or URL is not acceptable.',
  'error.initRefused': 'The workspace already belongs to a Git repository.',
  'error.revertConflict': 'The revert was applied but left conflicts to resolve',
  'error.commitUnreachable': 'That commit is not on the current branch',
  'error.commitNotFound': 'That commit is not in this repository',
  'error.internal': 'Something went wrong inside the Git panel.',

  'view.changes': 'Changes',
  'view.history': 'History',
  'view.refs': 'Branches',
  'view.output': 'Output',
  'view.switch': 'Panel view',
  'history.loading': 'Loading history…',
  'history.empty': 'No commits yet.',
  'history.emptyHint': 'This repository has no commits yet. Make one in the terminal, then refresh.',
  'history.filteredEmpty': 'No loaded commits match these filters.',
  'history.loadMore': 'Load more',
  'history.limitReached': 'History and search cover the most recent {count} commits.',
  'history.truncated': 'The history continues past what is loaded.',
  'history.sortLabel': 'Order commits by',
  'history.sort.date': 'Date',
  'history.sort.author': 'Author',
  'history.sort.message': 'Message',
  'history.sort.topological': 'Topology',
  'history.directionLabel': 'Order direction',
  'history.direction.desc': 'Newest first',
  'history.direction.asc': 'Oldest first',
  'history.searchLabel': 'Search commits',
  'history.searchPlaceholder': 'Search author or subject',
  'history.authorLabel': 'Filter by author',
  'history.authorPlaceholder': 'Author name or e-mail',
  'history.branchLabel': 'Filter by branch',
  'history.branchAll': 'All branches',
  'history.branchCurrent': 'Current branch (HEAD)',
  'history.clearFilters': 'Clear filters',
  'history.graphUnavailable': 'The graph is drawn only when commits are ordered by date (newest first) or by topology.',
  'history.commitLabel': 'Commit {hash}: {subject}',
  'history.parents': 'Parents',
  'history.noParents': 'None (root commit)',
  'history.author': 'Author',
  'history.date': 'Date',
  'history.hash': 'Hash',
  'history.copyHash': 'Copy commit hash',
  'history.copiedHash': 'Copied',
  'history.refs': 'Refs',
  'history.message': 'Message',
  'history.noMessageBody': 'This commit has no message body beyond its subject.',
  'history.duplicate': 'The service repeated a commit that is already shown.',
  'history.merge': 'Merge',
  'history.revertConflict': 'The revert was applied, but it conflicted: resolve the conflicts in the change list, then commit.',
  'history.resetUnreachable': 'Reset is available only for commits on the current branch',
  'history.time.now': 'just now',
  'history.time.minute': '{count}m ago',
  'history.time.hour': '{count}h ago',
  'history.time.day': '{count}d ago',
  'history.time.month': '{count}mo ago',
  'history.time.year': '{count}y ago',
  'history.time.unknown': 'unknown date',
  'history.files': 'Files changed',
  'history.files.count': 'Files changed ({count})',
  'history.files.loading': 'Loading changed files…',
  'history.files.empty': 'This commit changes no files.',
  'history.files.list': 'List',
  'history.files.tree': 'Tree',
  'history.files.dir': 'Folder {path}',
  'history.files.counts': '+{additions} −{deletions} lines',
  'refs.group.branches': 'Local branches',
  'refs.group.remotes': 'Remotes and remote branches',
  'refs.group.tags': 'Tags',
  'refs.kind.branch': 'Branch',
  'refs.kind.remote': 'Remote-tracking branch',
  'refs.kind.tag': 'Tag',
  'refs.current': 'Current',
  'refs.loading': 'Loading branches…',
  'refs.empty': 'None yet.',
  'refs.fetchUrl': 'Fetch: {url}',
  'refs.pushUrl': 'Push: {url}',
  'remote.add': 'Add remote',
  'remote.edit': 'Edit address',
  'remote.editNamed': 'Edit addresses for {name}',
  'remote.name': 'Remote name',
  'remote.setting': 'Address to change',
  'remote.fetchUrl': 'Fetch / pull URL',
  'remote.pushUrl': 'Separate push URL',
  'remote.clearPushUrl': 'Clear separate push URL',
  'remote.fetchAffectsPush': 'If no separate push URL is set, this change may also affect where Git pushes.',
  'remote.pushFallback': 'Git will use its default push address for this remote.',
  'remote.scope': 'Saved to this repository without connecting. Branch tracking stays unchanged.',
  'remote.save': 'Save',
  'remote.saving': 'Saving…',
  'pullFrom.title': 'Pull from a remote',
  'pullFrom.hint': 'Merges the named remote branch with a fast-forward only. Nothing is committed or merged automatically.',
  'pullFrom.remote': 'Remote',
  'pullFrom.branch': 'Remote branch',
  'pullFrom.setUpstream': 'Record this branch as the upstream',
  'pullFrom.noRemote': 'This repository has no remote yet. Add one first.',
  'pullFrom.noUpstream': 'This branch tracks nothing, so there is nowhere to pull from. Choose a remote branch below.',
  'pullFrom.confirm': 'Pull',
  'pullFrom.pulling': 'Pulling…',
  'refs.readOnly': 'Browsing only. Checking out, creating branches, and pushing are not available yet.',
  'graph.label': 'Commit graph',
  'output.loading': 'Loading Git output…',
  'output.empty': 'No Git command has been recorded for this repository yet.',
  'output.refresh': 'Refresh Git output',
  'output.failureSummary': '{count} of {total} recent commands failed.',
  'output.exitCode': 'exit {code}',
  'output.duration': 'took {duration}',
  'output.startedAt': 'started {time}',
  'output.noOutput': 'The command produced no output.',
  'output.stdout': 'Standard output',
  'output.stderr': 'Standard error',
  'output.listLabel': 'Recent Git commands, most recent first',
  'output.state.ok': 'Succeeded',
  'output.state.failed': 'Failed',
  'output.state.timedOut': 'Timed out or cancelled',
  'output.dockTitle': 'Git Output',
  'output.resize': 'Resize Git output panel',
}

/** Chinese dictionary, key-identical to the English one. */
export const zh: Record<GitScmLocaleKey, string> = {
  'title': '源代码管理',
  'guide.new': '源代码管理',
  'guide.description': '查看工作区改动，并执行暂存、取消暂存或丢弃。',
  'panel.heading': '源代码管理',
  'action.refresh': '刷新仓库',
  'action.more': '更多操作',
  'action.expandAll': '展开全部仓库',
  'action.collapseAll': '折叠全部仓库',
  'action.stage': '暂存更改',
  'action.unstage': '取消暂存',
  'action.discard': '丢弃更改',
  'action.stageAll': '暂存该组全部更改',
  'action.unstageAll': '取消暂存该组全部更改',
  'action.discardAll': '丢弃该组全部更改',
  'changes.view.list': '列表视图',
  'changes.view.tree': '目录树视图',
  'changes.dir': '文件夹 {path}',
  'action.commit': '提交',
  'action.stageAllAndCommit': '全部暂存并提交',
  'action.back': '返回更改列表',
  'action.cancel': '取消',
  'action.confirmDiscard': '丢弃',
  'action.retry': '重试',
  'action.details': '详细信息',

  'action.fetch': '抓取',
  'action.pull': '拉取',
  'action.push': '推送',
  'action.pushSetUpstream': '推送并设置上游',
  'action.pullFrom': '从远端拉取…',
  'action.sync': '拉取并推送',
  'action.checkout': '签出',
  'action.newBranch': '新建分支',
  'action.rename': '重命名',
  'action.delete': '删除',
  'action.stash': '存储',
  'action.clone': '克隆…',
  'action.initRepository': '初始化仓库',
  'identity.label': "提交身份",
  'identity.default': "Git 默认身份",
  'identity.defaultNamed': "Git 默认身份：{identity}",
  'identity.loading': "正在读取提交身份…",
  'identity.load': "读取身份",
  'identity.unsupported': "当前 Host 不支持设置提交身份。",
  'identity.manageUnavailable': "当前 Host 的身份库为只读。",
  'identity.manage': "管理身份",
  'identity.managerHint': "已保存的身份在当前 DSH 配置的仓库间共用。修改身份库不会更改 Git 默认身份或已有提交。",
  'identity.add': "新建身份",
  'identity.saved': "已保存的身份",
  'identity.save': "保存身份",
  'identity.deleteConfirm': "从身份库移除 {identity}？已有提交不受影响。",
  'identity.remove': "移除",
  'identity.name': "Git 姓名",
  'identity.email': "Git 邮箱",
  'identity.once': "只用于当次提交，不改变远端登录账号。",
  'identity.reselect': "所选身份需要重新确认，请刷新并重新选择。",
  'identity.refresh': "刷新身份",
  'identity.initTitle': "确认 Git 身份",
  'identity.initHint': "姓名和邮箱将保存为此仓库的 Git 默认身份，仍可能被 Git 环境设置覆盖。能查看提交的人也能看到其中的邮箱。",
  'identity.initConfirm': "确认并初始化",
  'identity.initSkip': "暂不设置，直接初始化",
  'identity.initPartial': "仓库已初始化，但 Git 默认身份可能未完整保存。请确认本地 Git 配置可写后重试。",
  'identity.retryDefault': "重试保存仓库默认身份",
  'identity.onceBadge': '本次',
  'identity.defaultBadge': '默认',
  'identity.unconfigured': '未设置身份',
  'identity.unconfiguredHint': '提交前请选择备用身份，或将一个身份设为此仓库默认。',
  'identity.savedSectionHint': '已保存身份（点选用于当次提交）',
  'identity.setRepoDefault': '设为默认',
  'identity.setRepoDefaultHint': '将姓名和邮箱写入此仓库本地 .git/config 默认配置',
  'identity.isRepoDefault': '当前默认',
  'identity.emptyLibrary': '暂无已保存的身份，可在下方新建以便快速切换。',
  'identity.editingNamed': '编辑身份：{name}',
  'identity.edit': '编辑',
  'identity.done': '完成',
  'error.identityInvalid': "请输入有效的 Git 姓名和邮箱。",
  'error.identityConflict': "身份库有变更，请刷新后重新选择身份。",
  'error.identityUnavailable': "当前 DSH 配置的身份库不可用。",
  'error.identitySaveFailed': "DSH 未能保存身份库，请检查当前 DSH 配置。",
  'error.identityDuplicate': "该姓名和邮箱已保存。",
  'error.identityLimit': "最多可保存 20 个身份。",
  'action.revert': '回滚',
  'action.reset': '重置',
  'refs.actionsLabel': '仓库操作',
  'refs.remoteProgress': '正在执行远端 Git 操作…',
  'refs.hint.fetch': '更新远端跟踪信息，不合并到当前分支。',
  'refs.hint.pull': '从上游快进更新当前分支。',
  'refs.hint.push': '将本地提交发布到已配置的推送目标。',
  'refs.hint.pushSetUpstream': '推送分支，并将对应的远端分支设为上游。',
  'refs.hint.sync': '先快进拉取，成功后再推送。',
  'refs.hint.addRemote': '保存远端名称和地址，不连接远端。',
  'refs.hint.pullFrom': '指定远端和分支，快进更新当前分支。',
  'refs.hint.newBranch': '从当前提交或指定起点创建本地分支。',
  'refs.hint.stash': '临时保存未提交的改动，以便稍后恢复。',
  'refs.hint.clone': '将 Git 仓库克隆到当前工作区。',
  'stash.title': '存储（{count}）',
  'stash.loading': '正在读取存储…',
  'stash.empty': '没有存储条目。',
  'stash.listFailed': '存储列表读取失败。',
  'stash.unnamed': '（无消息）',
  'stash.pop': '恢复',
  'stash.refresh': '刷新存储列表',
  'dialog.newBranch.title': '新建分支',
  'dialog.rename.title': '重命名 {name}',
  'dialog.branchName': '名称',
  'dialog.branchStart': '起点',
  'dialog.branchStartHead': '当前分支（HEAD）',
  'dialog.branchCheckout': '创建后切换到该分支',
  'dialog.clone.title': '克隆仓库',
  'dialog.cloneFolder': '文件夹名（位于 Session 工作区内）',
  'dialog.cloneUrl': '仓库 URL',
  'dialog.deleteBranch.title': '删除 {name}？',
  'dialog.deleteBranch.warning': 'Git 会拒绝删除含未合并提交的分支。强制删除将把这些提交从分支名上丢弃。',
  'dialog.deleteBranch.force': '强制删除（丢弃未合并提交）',
  'dialog.stash.title': '存储改动？',
  'dialog.stash.warning': '未跟踪文件只有在勾选后才会一并存储，否则将保留在工作区。',
  'dialog.stashMessage': '消息（可选）',
  'dialog.stashUntracked': '包含未跟踪文件',
  'dialog.revert.title': '回滚该提交？',
  'dialog.revert.body': '这将新增一个提交来撤销这些更改，不会改写已有历史，因此对已推送的分支也是安全的。',
  'dialog.revert.mergeNote': '这是一个合并提交：将针对其第一父提交进行回滚，撤销该合并带入的更改。',
  'dialog.reset.title': '将当前分支重置到该提交？',
  'dialog.reset.body': '这将把当前分支移动到该提交，其后的提交会从分支上移除，之后推送可能被拒绝。',
  'dialog.reset.hardWarning': '硬重置还会丢弃工作区中的全部本地更改，这些更改无法从 git 恢复。',
  'dialog.reset.hardConfirm': '我明白被丢弃的更改无法恢复',
  'dialog.reset.mode.soft': '软重置——保留全部更改并处于暂存状态',
  'dialog.reset.mode.mixed': '混合重置——保留更改但取消暂存',
  'dialog.reset.mode.hard': '硬重置——丢弃全部更改',
  'dialog.reset.modeLabel': '重置方式',
  'dialog.confirm': '确认',
  'state.loading': '正在加载仓库…',
  'state.empty': '此工作区未发现 Git 仓库。',
  'state.emptyHint': '可用 git init 初始化仓库，或使用下方按钮。',
  'state.clean': '该仓库没有改动。',
  'state.scanTruncated': '仓库扫描提前结束，此列表可能不完整。',
  'state.workspace': '工作区：{path}',
  'state.live': '实时',
  'state.noStaged': '请先暂存更改再提交。',
  'state.busy': '处理中…',
  'state.initializing': '正在初始化…',
  'state.autoRefresh': '定时刷新：{interval}',
  'interval.label': '定时刷新',
  'interval.off': '关闭',
  'interval.30s': '每 30 秒',
  'interval.1m': '每分钟',
  'interval.5m': '每 5 分钟',
  'branch.name': '位于 {name}',
  'branch.detached': '分离头指针（detached HEAD）',
  'branch.unborn': '尚无提交',
  'group.conflicted': '合并冲突',
  'group.staged': '暂存的更改',
  'group.worktree': '更改',
  'group.untracked': '未跟踪',
  'commit.placeholder': '提交标题（Ctrl+Enter 提交）',
  'commit.label': '提交标题',
  'commit.emptyMessage': '请输入提交标题。',
  'commit.bodyLabel': '提交正文（选填）',
  'commit.bodyPlaceholder': '正文说明（选填，Ctrl+Enter 提交）',
  'commit.addBody': '添加正文',
  'commit.hideBody': '收起正文',
  'commit.aiInfoLabel': '关于 AI 生成提交说明',
  'commit.aiLanguage': 'zh',
  'commit.generate': 'AI 生成',
  'commit.generating': '正在生成…',
  'commit.aiNotice': 'AI 将全部当前变更（含未跟踪文件）发送至当前会话模型；实际提交仍仅包含已暂存内容。',
  'commit.replace': '替换标题和正文',
  'commit.replaceNotice': '是否用以下建议替换当前标题和正文？继续编辑任一输入框将取消此建议。',
  'commit.truncated': '部分变更内容已省略或截断，请核对生成结果。',
  'commit.privacyTitle': '暂存区检测到疑似敏感信息或本机路径',
  'commit.privacyHint': '请先核查以下命中位置，确认无泄漏后再决定是否继续提交。',
  'commit.privacyCommitAnyway': '确认无误，仍然提交',
  'error.aiUnavailable': '当前会话模型或 AI 服务不可用。',
  'error.aiFailed': 'AI 生成失败，已保留原内容，请重试。',
  'error.noChanges': '当前没有可供生成说明的变更。',
  'status.added': '新增',
  'status.modified': '已修改',
  'status.deleted': '已删除',
  'status.renamed': '已重命名',
  'status.copied': '已复制',
  'status.untracked': '未跟踪',
  'status.conflicted': '冲突',
  'status.unknown': '已更改',
  'status.renamedFrom': '由 {path} 重命名',
  'diff.heading': '差异',
  'diff.area.staged': '已暂存',
  'diff.area.worktree': '工作区',
  'diff.loading': '正在加载差异…',
  'diff.truncated': '差异超出大小上限，此处显示的是截断内容。',
  'diff.binary': '二进制文件，无法显示文本差异。',
  'diff.empty': '没有文本差异。',
  'diff.commit': '提交 {hash}',
  'diff.fileSelect': '变更文件',
  'diff.fileOption': '{status} {path}，新增 {additions} 行，删除 {deletions} 行',
  'diff.fileOptionPlain': '{status} {path}',
  'diff.gap': '{count} 行未变更',
  'diff.gapLoading': '正在加载未变更行…',
  'diff.gapMissing': '该侧无此文件',
  'diff.gapFailed': '无法加载未变更行',
  'diff.foldLine': '长行已折叠',
  'diff.mod': '修改行',
  'diff.prevFile': '上一个文件',
  'diff.nextFile': '下一个文件',
  'diff.filePosition': '{current} / {total}',
  'diff.wordWrap': '自动换行',
  'diff.metaSummary': '文件头元信息（{count} 行）',
  'discard.title': '丢弃更改？',
  'discard.body': '丢弃 {path} 的更改？',
  'discard.bodyMultiple': '丢弃 {count} 个文件的更改？',
  'discard.warning': '丢弃的改动无法从 Git 恢复。',
  'error.unauthorized': '未授权。请刷新页面后重新登录。',
  'error.routeMissing': '此构建未提供 Git 服务。',
  'error.tooLarge': '请求超出了 Git 服务接受的大小。',
  'error.transport': 'Git 服务请求失败（HTTP {status}）。',
  'error.network': '无法连接 Git 服务。',
  'error.unrecognized': 'Git 服务返回了无法识别的响应。',
  'error.gitUnavailable': '此会话中无法使用 git。',
  'error.sessionUnavailable': '此会话没有可扫描的工作目录。',
  'error.noRepository': '此会话未发现仓库。',
  'error.repositoryUnavailable': '该仓库已不可用，请刷新。',
  'error.invalidRequest': '请求格式不合法，已被拒绝。',
  'error.pathOutsideRepository': '该路径不在仓库内。',
  'error.nothingStaged': '没有已暂存的改动可提交。',
  'error.emptyMessage': '请输入提交信息。',
  'error.privacyFindings': '提交已暂停：暂存区新增行检测到疑似凭据或本机绝对路径。',
  'error.gitFailed': 'Git 命令执行失败。',
  'error.timeout': 'Git 命令超时。',
  'error.outputTooLarge': 'Git 输出超出大小上限。',
  'error.syncConflict': '同步被拒绝：远端无法快进合并，或未配置远端。请先抓取，再决定如何合并。',
  'error.noUpstream': '当前分支没有上游分支，无法拉取。请用「从远端拉取…」选择远端分支，或先点「推送并设置上游」建立跟踪关系。',
  'error.checkoutConflict': '签出被拒绝：会覆盖本地修改。请先存储或提交。',
  'error.branchNotFound': '该分支或远程在此仓库中不存在。',
  'error.remoteAlreadyExists': '已有同名远端，请编辑现有远端或换一个名称。',
  'error.remoteNotFound': '该远端已不存在，请取消并刷新分支列表。',
  'error.remoteUrlInvalid': '请输入 HTTP(S)、SSH、Git 或 file 地址，或绝对路径。不要包含密码、HTTP 用户名、查询参数或片段。',
  'error.remoteConfigConflict': '该地址有多个值，或来自其他 Git 配置文件。请在终端用 Git 修改。',
  'error.remoteConfigFailed': '无法读取或保存远端。请检查仓库权限及是否有其他 Git 操作持有配置锁，刷新后重试。',
  'error.cloneRefused': '克隆被拒绝：目标文件夹或 URL 不合要求。',
  'error.initRefused': '该工作区已属于一个 Git 仓库。',
  'error.revertConflict': '回滚已应用，但留下了待解决的冲突',
  'error.commitUnreachable': '该提交不在当前分支上',
  'error.commitNotFound': '该仓库中不存在该提交',
  'error.internal': 'Git 面板内部出现错误。',

  'view.changes': '更改',
  'view.history': '历史',
  'view.refs': '分支',
  'view.output': '输出',
  'view.switch': '面板视图',
  'history.loading': '正在加载历史…',
  'history.empty': '尚无提交。',
  'history.emptyHint': '该仓库尚无提交。请在终端中创建提交后刷新。',
  'history.filteredEmpty': '已加载的提交中没有符合筛选条件的记录。',
  'history.loadMore': '加载更多',
  'history.limitReached': '历史记录和搜索仅覆盖最近 {count} 条提交。',
  'history.truncated': '历史记录超出已加载的范围。',
  'history.sortLabel': '提交排序方式',
  'history.sort.date': '日期',
  'history.sort.author': '作者',
  'history.sort.message': '信息',
  'history.sort.topological': '拓扑',
  'history.directionLabel': '排序方向',
  'history.direction.desc': '最新在前',
  'history.direction.asc': '最早在前',
  'history.searchLabel': '搜索提交',
  'history.searchPlaceholder': '搜索作者或主题',
  'history.authorLabel': '按作者筛选',
  'history.authorPlaceholder': '作者名或邮箱',
  'history.branchLabel': '按分支筛选',
  'history.branchAll': '全部分支',
  'history.branchCurrent': '当前分支 (HEAD)',
  'history.clearFilters': '清除筛选',
  'history.graphUnavailable': '仅在按日期（最新在前）或按拓扑排序时才绘制图谱。',
  'history.commitLabel': '提交 {hash}：{subject}',
  'history.parents': '父提交',
  'history.noParents': '无（根提交）',
  'history.author': '作者',
  'history.date': '日期',
  'history.hash': '哈希',
  'history.copyHash': '复制提交哈希',
  'history.copiedHash': '已复制',
  'history.refs': '引用',
  'history.message': '提交信息',
  'history.noMessageBody': '该提交除主题外没有正文。',
  'history.duplicate': '服务重复返回了已显示的提交。',
  'history.merge': '合并提交',
  'history.revertConflict': '回滚已应用，但发生了冲突：请在更改列表中解决冲突后再提交。',
  'history.resetUnreachable': '仅当前分支上的提交可以重置',
  'history.time.now': '刚刚',
  'history.time.minute': '{count} 分钟前',
  'history.time.hour': '{count} 小时前',
  'history.time.day': '{count} 天前',
  'history.time.month': '{count} 个月前',
  'history.time.year': '{count} 年前',
  'history.time.unknown': '日期未知',
  'history.files': '变更文件',
  'history.files.count': '变更文件（{count}）',
  'history.files.loading': '正在加载变更文件…',
  'history.files.empty': '该提交没有修改任何文件。',
  'history.files.list': '列表',
  'history.files.tree': '树',
  'history.files.dir': '文件夹 {path}',
  'history.files.counts': '新增 {additions} 行，删除 {deletions} 行',
  'refs.group.branches': '本地分支',
  'refs.group.remotes': '远端与远端分支',
  'refs.group.tags': '标记',
  'refs.kind.branch': '分支',
  'refs.kind.remote': '远程跟踪分支',
  'refs.kind.tag': '标记',
  'refs.current': '当前',
  'refs.loading': '正在加载分支…',
  'refs.empty': '暂无。',
  'refs.fetchUrl': 'fetch：{url}',
  'refs.pushUrl': 'push：{url}',
  'remote.add': '添加远端',
  'remote.edit': '编辑地址',
  'remote.editNamed': '编辑 {name} 的地址',
  'remote.name': '远端名称',
  'remote.setting': '要修改的地址',
  'remote.fetchUrl': '获取 / 拉取地址',
  'remote.pushUrl': '独立推送地址',
  'remote.clearPushUrl': '清除独立推送地址',
  'remote.fetchAffectsPush': '未设置独立推送地址时，此修改也可能改变推送的目标地址。',
  'remote.pushFallback': '清除后，Git 将使用此远端的默认推送地址。',
  'remote.scope': '只保存到当前仓库，不连接远端，也不修改分支上游。',
  'remote.save': '保存',
  'remote.saving': '正在保存…',
  'pullFrom.title': '从远端拉取',
  'pullFrom.hint': '只做快进合并，不会自动提交或生成合并提交。',
  'pullFrom.remote': '远端',
  'pullFrom.branch': '远端分支',
  'pullFrom.setUpstream': '将此分支记录为上游',
  'pullFrom.noRemote': '此仓库还没有远端，请先添加一个。',
  'pullFrom.noUpstream': '该分支没有跟踪任何远端。请在下面选择一个远端分支。',
  'pullFrom.confirm': '拉取',
  'pullFrom.pulling': '正在拉取…',
  'refs.readOnly': '仅限浏览。本阶段尚不支持签出、创建分支与推送。',
  'graph.label': '提交图谱',
  'output.loading': '正在加载 Git 输出…',
  'output.empty': '该仓库尚无 Git 命令记录。',
  'output.refresh': '刷新 Git 输出',
  'output.failureSummary': '最近 {total} 条命令中有 {count} 条失败。',
  'output.exitCode': '退出码 {code}',
  'output.duration': '耗时 {duration}',
  'output.startedAt': '开始于 {time}',
  'output.noOutput': '该命令没有产生输出。',
  'output.stdout': '标准输出',
  'output.stderr': '标准错误',
  'output.listLabel': '最近的 Git 命令，最新的在前',
  'output.state.ok': '成功',
  'output.state.failed': '失败',
  'output.state.timedOut': '超时或被取消',
  'output.dockTitle': 'Git 输出',
  'output.resize': '调整 Git 输出面板高度',
}

/** Both shipped dictionaries, in the shape `ctx.locale.register` expects. */
export const dictionaries: Readonly<Record<'en' | 'zh', Record<string, string>>> = { en, zh }
