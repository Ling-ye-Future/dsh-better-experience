# Better Git (`@local/dsh-better-git`)

## 0.4.6 — display saved commit bodies in history

History now reads Git's actual `%b` body and shows it below the subject, retaining
paragraphs and newlines. Only a confirmed empty body shows the no-body notice;
older responses without the field no longer claim the commit has no body.
NUL-delimited records prevent multiline bodies and former separator characters
from corrupting adjacent commits. Existing commits are not rewritten, and the AI
and commit-writing logic are unchanged. Restart DSH and refresh the existing GUI
to load both the updated Host reader and client display.

## 0.4.5 — commit body and AI suggestions

The commit form now has a required title and an optional multiline body. A body is
separated from the title by one empty line; successful commits clear both fields,
while failures preserve them. Ctrl/Cmd+Enter works in either field.

**AI generate** below the fields reads all current changes (staged, unstaged and
untracked), sends bounded change context to the current Session model, and produces
an editable title and body in the UI language. Existing text is replaced only after
confirmation. Cancel, failure, or editing during confirmation preserves the user's
text. Generation never stages files or commits, and the commit action still uses
only the staged index. Review suggestions before committing: their scope may be wider.

Generation requires the Host LLM service and readable Session model history; a
missing capability does not disable manual commits. Limits: 60 seconds, 2048 output
tokens, 64 KiB total input, 100 paths, and 16 KiB per diff. Binary files contribute
metadata only, symlink paths are omitted, and truncated context is disclosed.

The desktop profile currently links this workspace. Rebuild and **restart DSH** to
load the new Host route and client bundle; a page refresh alone is insufficient.
No profile configuration or DSH installation files are edited by this release.


A Git source-control panel for the DSH web client: a right-Sidebar tab that
reads a repository's working tree and performs the everyday local operations —
stage, unstage, discard a tracked edit, and commit — plus a unified diff view,
a commit history with a lane graph, branch/tag/remote listings, and a
diagnostic view of the git commands the Host has run, network/branch/stash/clone
operations, in-place `git init`, platform-event-driven live refresh, and an
optional timed refresh.

Built for **DSH 0.2.0-rc.1**. The manifest declares `engines.dsh` accordingly, and
enforces it through a `@deepseek-ai/dsh` peer dependency — the field DSH's
`evaluatePluginCompatibility` actually checks. 0.4.3 was exercised against
**DSH 0.2.0-rc.2** (desktop), including the runtime-enable path that 0.4.2 failed;
0.4.4 adds its two features on top of that activation path and has not yet been
run on the desktop build.

**0.4.6 validation:** current-release automated checks are listed below. The user
confirmed AI generation after the 0.4.5 restart; GUI acceptance of this history-body
fix still requires a 0.4.6 Host restart and verification. Older independent
verification scripts remain available but are not claimed as rerun for this release.

| Check | Command | Result |
|---|---|---|
| Type check | `npm run typecheck` | pass |
| Build | `npm run build` (also runs before tests) | pass — 21 client modules, sole external: `react` |
| Tests | `npm test` | pass — 730/730 |
| Package contents | `npm run pack:check` | pass — 72 files, exports resolve, no source or tests shipped |

---

## Scope

In scope:

- Discover Git repositories inside the Session workspace, including nested ones.
- Read status (staged, unstaged, untracked, conflicted) and unified diffs.
- Stage, unstage, discard tracked working-tree edits, and commit.
- **Commit identity:** Confirm or edit the Git name and email when initializing
  a repository. This saves only that repository's Git default. In the commit
  form, open *Commit identity* → *Manage identities* to save names and emails
  shared within the current DSH profile. A selection applies to one successful
  commit (both author and committer) and does not change defaults, remote
  credentials, or previous commits. People who can read a commit can see its
  author name and email.
- **Stage 2 — browsing and diagnostics:** commit history with a lane graph,
  sorting/filtering, branch/remote/tag listings, and bounded git output. Expanding
  a commit lists the files it touched — as a tree or a flat list, with the section
  and every folder in the tree collapsible — and any of them opens its diff against
  the commit's first parent in the same panel, coloured line by line with a file
  selector to step between the commit's changed files. Each file carries its own
  added/removed line counts, taken from git's `--numstat`; a binary body has none
  rather than a misleading `+0 −0`.
- **Stage 3 — repository operations:** fetch, fast-forward-only pull, push,
  pull-and-push sync, checkout, branch create/rename/delete, stash/pop, and clone
  inside the Session workspace; destructive actions require confirmation.
  **Pull from remote…** in the same toolbar pulls a named remote branch into the
  current branch in one step, which is how an empty repository gets its history:
  add the remote first, then pull. It is a fast-forward-only merge and never
  creates a merge commit; turn on *Record this branch as the upstream* to make
  later pulls follow it without asking again.
  In **Branches**, use **Add remote** to save a name and fetch URL. Use **Edit
  address** next to a remote to change its fetch URL, set a separate push URL,
  or clear that override and let Git choose its default push address. Saving
  never connects or changes branch tracking. The settings live in the repository
  and are shared by its worktrees. For multi-valued or inherited addresses, edit
  the relevant Git configuration in the terminal.
- **Stage 4 — live refresh:** the Client platform's workspace change stream
  watches each repository's `.git` directory and root. Event bursts are
  debounced; every data set is refreshed, and a missing watch service degrades
  to the manual refresh button. An optional **timed refresh** covers what the
  watch cannot see, polling on the user's own choice of interval (off, 30s, 1m,
  5m); the choice is remembered across reloads and the timer is suspended while
  the tab is hidden. The platform `remote` service is forwarded to the panel
  **untouched** and narrowed only when a panel mounts: the `workspaceFiles`
  namespace belongs to another client plugin and a Cordis service *throws* for a
  member it does not hold yet, so probing it during `apply()` can only fail the
  plugin's activation.
- **Stage 5 — rollback:** `revert` (appends the inverse commit; a conflict is a
  reported success, never auto-aborted) and `reset` (soft/mixed/hard; refused
  for a commit not reachable from the current branch).
- **Initialize a repository in place**, at the Session workspace root. The panel
  offers the button whenever no repository was found; the Host refuses it when the
  workspace already belongs to a repository (including a subdirectory of an outer
  one), because `git init` there would create a nested repository nobody asked for.

Out of scope, deliberately absent rather than stubbed: merge/rebase, amend,
signed commits, hunk-level staging, deleting untracked files, and managing
directories outside the Session workspace.

## Commands

| Command | What it does |
|---|---|
| `npm run typecheck` | Type-check `src/` with no emit. |
| `npm run build` | Clean, compile `src/` to `lib/`, then build the browser bundle `lib/client.js`. |
| `npm test` | Build, compile the suites to `.test-build/`, then run them under `node --test`. |
| `npm run pack:check` | Run the real `npm pack --dry-run` and assert the published file set. `--json` for machine-readable output. |
| `npm run clean` | Remove `lib/` and `.test-build/`. |
| `node verify-independent.mjs` | Adversarial acceptance check against the built `lib/` (not part of the package). |

The only devDependencies are `typescript`, `@types/node`, and `@types/react`.
`react` is a peer, not a dependency — the client module loader supplies it. Tests
use Node's built-in `node:test` and `node:assert`, so no test framework is
installed.

## Architecture

```
src/
  shared/index.ts     wire contract: route table, envelopes, every request/result type, scan limits
  index.ts            Host entry: object plugin exporting apply + inject + Config
  service.ts          re-export of the live Host implementation (one entry, one implementation)
  host/
    service.ts        GitScmHost (28 routes), MutationChains, route registration
    git.ts            argv-only git spawning, merged deadline, bounded output, classification
    discover.ts       bounded repository discovery under the Session workspace
    status.ts         `git status --porcelain=v2 -z` parsing and snapshot reading
    paths.ts          repository-relative path validation (fail-closed)
    errors.ts         GitScmError and the failure-envelope mapping
    services.ts       structural declarations of the DSH surfaces the Host reads
  client-entry.ts     Client entry: tab type, body seat, chip seat, apply()
  client/
    store.ts          panel state, request generations, single-flight mutations
    interval.ts       the timed-refresh vocabulary, its stored preference, and its timer
    http.ts           same-origin fetch client for the route table
    changes.ts        change grouping, branch label, counting
    diff.ts           unified-diff parsing into numbered, classified rows
 diff-view.ts      diff rendering data: rewrite pairing, inline marks, gaps, tokens
 better-sidebar.ts structural narrowing of the optional dsh-better-sidebar service
    commit-files.ts   commit file list: path-to-tree building, row identity, counts
    errors.ts         failure classification and localization keys
    components.ts     the panel, groups, file rows, diff view, discard dialog
    locales.ts        en/zh dictionaries with identical key sets
    styles.ts         theme-token CSS (no literal colors)
    generation.ts     request-ordering guards
    icons.ts          inline currentColor artwork
  dsh-ambient.d.ts    structural declarations for the client services consumed
cordis.patch.yml      bundle patch: inserts the git-scm Host row
icon.svg              currentColor artwork, referenced by package.json
locale/{en,zh}.json   Plugin Manager display text
test/                 contract, client, and Host suites (host/ runs real git)
scripts/              build-client, clean, pack-check
```

### How it plugs into DSH

Everything below follows the patterns shipped with DSH 0.2.2-rc.1; sources are
listed in [Research basis](#research-basis) so they can be re-checked against a
future release. The Host-side service shapes in particular were verified against
that installed payload rather than inferred, after an earlier revision of this
plugin got them wrong and its sidebar failed on every request.

- **Manifest.** `package.json` declares `dsh.bundle.patch`, `dsh.manifestVersion`,
  and a `dsh.client` block (`platform: "web"`, `immediately: true`, and the
  sidebar package among its `inject` list). React stays external to the bundle
  but is **not** listed in `dsh.client.external`, because `react` and
  `react/jsx-runtime` are both part of DSH's implicit Client platform baseline
  (the shell's `staticModules` seed). The browser artifact is located through the
  package's `./client` export; `dsh.client` has no `entry` field.
- **Host.** An **object plugin**: `apply(ctx, config)` plus `inject` and `Config`
  exported from the same module. `inject` lists `connection`, `subprocess`, and
  `sessions`. The Host reads each of those off the live Cordis Context
  (`ctx.get(...)`), so the built artifact imports no `@deepseek-ai/*` package by
  value — a rule the test suite enforces. `sessionPersistence` is deliberately
  **not** injected: a Cordis `inject` entry is a hard activation dependency, so
  requiring persistence would stop the plugin from loading at all on a deployment
  with no persistence backend. It is read leniently instead and used only as the
  cold-Session fallback, so such a Host still resolves live Sessions and simply
  degrades to "live sessions only".
- **Transport: exact Fetch routes, not a Typert Remote namespace.** The browser
  reaches the Host through `ctx.connection.fetch.register({ path, methods, requestBody, fetch })`
  on Connection's shared `/api` channel, and calls it with a same-origin `fetch`.
  This choice is not stylistic — see [Why HTTP routes](#why-http-routes-and-not-a-remote-namespace).
- **Client.** The browser half ships as a bundle, `lib/client.js`, because every
  DSH browser module must register itself through
  `window.__ModuleLoader__.load({ id, factory })`. The tab registers in the two
  stages the shipped sidebar packages use: a static declaration into
  `ctx.sidebarRightTabs`, then the keyed seats `sidebar.right.pane.tab` and
  `sidebar.right.pane.tab.title`, both keyed by the type's `id`.
- **Copy.** `ctx.locale.register(ns, { en, zh })` registers both dictionaries for
  the `gitScm` namespace; `ctx.locale.bind(ns)` yields the translate function the
  components use. Visible text goes through it, and the two dictionaries carry
  identical key sets (asserted by a test).
- **Icon.** `package.json`'s `icon` points at `icon.svg`, which draws with
  `stroke="currentColor"` and hardcodes no theme colour.

### Why HTTP routes, and not a Remote namespace

The first design used a Typert Remote namespace (`ctx.remote.gitScm.*`). Reading
the installed runtime showed that route could not work for a third-party plugin:

- The browser-side `ctx.remote.<ns>` service is created only by
  `ctx.remote.$mount(contribution)`, and the official assembly mounts a
  **hard-coded list of generated contributions** — a plugin outside that list is
  not discovered at runtime.
- That contribution must carry **`strict` codecs with schema factories**: the
  client rejects `src-json` outright, and the Host's `src-json` fallback only
  covers the Host side.
- The generator that produces those artifacts (`@deepseek-ai/dsh-typert-generator`)
  is **not part of the installed DSH runtime**, and the published version does not
  match this runtime. Producing the contribution by hand means inlining zod into
  the browser bundle.

The route path avoids all of that, and is what DSH itself uses for payloads of
exactly this shape (the changes diff). It also inherits Connection's trust
policy: the `/api` prefix route runs `connection.admit(req)` — the Host/Origin
fence plus browser-cookie authentication — **before** dispatching to a registered
Fetch route, so a handler only ever sees an authenticated request. The browser
needs no credential code; its same-origin cookie is sent automatically.

### The Session boundary

The browser **never** names a filesystem path or a working directory. Every
request carries a `sessionId`, and the Host resolves that Session's working
directory itself, in two steps: the live store's
`ctx.sessions.get(sessionId).header.cwd` first, falling back to
`ctx.get('sessionPersistence').stat(sessionId).header.cwd` for a cold Session
(one not currently attached — the ordinary case after a Host restart). Reading
the live header resumes no Agent turn. The `sessionController` service does exist
— it is the Session business API — but the shipped class has **no `inspect()`
method** among its members. An earlier revision of this plugin resolved
`inspection.meta.cwd` through exactly that non-existent call, so its "does this
method exist" guard tripped on every single request.

`repoId` is an opaque identity — the repository root relative to the workspace —
that the Host **looks up** in the repository set it just discovered. It is never
joined to a path. A client-supplied `repoId` that is not in that set is refused.

Path arguments are validated separately, fail-closed: no empty string, no NUL, no
backslash, no absolute or drive-letter path, and a `..` that would climb above the
repository root refuses the whole path rather than being clamped. Validated paths
are always passed to git after `--`, so a path beginning with `-` cannot become an
option.

### Safety of the destructive operation

`discardTracked` is the one operation git cannot undo. It is gated twice: against
the status snapshot the client's own list came from, **and** against
`git ls-files --error-unmatch`, which is the authority on what the index holds.
An untracked path is refused with a specific message — `git restore --worktree`
would delete it, and a deleted untracked file is not recoverable from git. The
client does not offer the action for untracked files at all, and the Host refuses
it regardless.

Commit never stages implicitly: an empty message is refused before git runs, and
so is an empty index.

### Concurrency

The Host serializes writes to the same canonical worktree even across Sessions.
Different worktrees can proceed independently, and each queued write revalidates
its Session before running. Reads are concurrent and use `GIT_OPTIONAL_LOCKS=0`.

### Building the browser bundle

`tsc` cannot emit the `window.__ModuleLoader__.load` shape, so
`scripts/build-client.mjs` produces `lib/client.js` using only the installed
TypeScript compiler:

1. `ts.transpileModule` each client module to CommonJS.
2. Rewrite each sibling `require('./x.js')` into a `__load(key)` lookup through a
   real AST transform over the emitted JavaScript — never a string substitution.
3. Wrap the module bodies in a `window.__ModuleLoader__.load({ id, factory })`
   registration whose factory declares the table, requires only the baseline
   externals, runs the modules, and returns the entry's exports.

The script fails the build on any request that is not a baseline module and on
any relative require outside its module list, so the bundle cannot silently
depend on a module the client table does not have. A hygiene test greps the
artifact for both properties.

### DSH types without a DSH dependency

DSH ships as an installed runtime payload, not as npm packages a plugin resolves
from its own tree. Rather than depend on that path, this project declares the
surfaces it touches:

- `src/host/services.ts` declares the Host-side surfaces (`subprocess`,
  `connection.fetch`, the live `sessions` store, and `sessionPersistence`)
  structurally, because the Host reads them off the live Context.
- `src/dsh-ambient.d.ts` declares the client-side surfaces (`ctx.effect`,
  `ctx.slots`, `ctx.sidebarRightTabs`, `ctx.locale`).

Those declarations are **shapes only**: they install nothing, provide no runtime,
and are erased by the compiler, so the emitted JavaScript contains no DSH import.
If DSH later publishes these packages to npm, the ambient files can be deleted and
the imports pointed at the real packages; no other file changes.

## Testing

`test/host/` drives **real git** in real temporary repositories through the
plugin's own code path — the only substituted piece is the transport to the
process, which cannot exist outside the DSH runtime. It covers discovery
(including nested repositories and scan limits), porcelain v2 parsing (renames,
copies, conflicts, unborn and detached HEADs, spaces and non-ASCII paths),
staging, unstaging on an unborn branch, discard refusing untracked paths, commit
discipline, diff for tracked, staged, untracked and binary content, and output
clipping.

`test/client/` covers the pure client logic: envelope reading, failure
classification and localization, change grouping, branch labels, request
generation and write guards.

`verify-independent.mjs` is a separate, adversarial check written **after** the
implementation, against the built `lib/`. It re-tests the security-critical claims
from outside: path escape attempts, an untracked file surviving a discard, an
inert `repoId`, a dash-leading path not being read as an option, commit refusals,
the Session boundary, and that every route answers with an envelope rather than a
throw.

`verify-stage2.mjs` does the same for the browsing half, against a real
repository built to exercise every parse branch: a merge commit with two
parents, a tag landing on the commit it points at, a Unicode author and subject,
a `branch` filter refused when it names a non-ref and accepted when it names a
real one, paging with `truncated`, and the diagnostics ring recording the
invocations the requests themselves made.

## Install

If the desktop profile already links this workspace, run `npm run build`,
**restart DSH**, then refresh the existing GUI to load the new Host routes and
client bundle. No replacement server or profile edit is needed for a linked
installation.

For another profile or a standalone package, use Plugin Manager:

- Install the package into a DSH profile with `plugin_manager`
  (`action: install_bundle`, absolute package directory as `target`). That tool
  performs package installation and bundle selection; do not reproduce those
  steps with shell commands.
- Enable the `git-scm` bundle in Plugin Manager.
- Replacing an already-installed package requires a restart to load a fresh
  JavaScript module generation. Do not infer updated browser code from an
  unchanged tab id.
- After a refresh of the page, the **Source Control** tab appears in the right
  Sidebar's guide.

Prerequisites: `git` must be resolvable in the Session's execution environment,
and the Session must have a working directory.

## Research basis

Patterns were taken from the pinned DSH 0.2.2-rc.1 payload (read-only) rather
than from memory. References are paths relative to the DSH installation root
`…/resources/runtime/host/node_modules`.

| Pattern | Source |
|---|---|
| Version `0.2.2-rc.1` | `@deepseek-ai/dsh/package.json`; `…/runtime/primary-runtime/runtime.json` (`desktopVersion`) |
| `engines.dsh` is declarative; `peerDependencies` on `@deepseek-ai/dsh` is what the launcher enforces | `@deepseek-ai/dsh-package-manifest/lib/types/types.d.ts`; `@deepseek-ai/dsh-app-boot/lib/index.js` (`evaluatePluginCompatibility`) |
| Bundle patch dialect, `dsh.bundle.patch`, `icon`/`meta`/locale display text | `@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/references/host-plugin.md` |
| `dsh.client` fields and `./client` export lookup | `@deepseek-ai/dsh-package-manifest/lib/types/types.d.ts`; `@deepseek-ai/dsh-client-modules/lib/index.js` |
| Client platform baseline (`react`, `react/jsx-runtime`, …) | the shell bundle's `staticModules` seed in `@deepseek-ai/dsh-web-frontend/dist/assets/` |
| `window.__ModuleLoader__.load({ id, factory })` bundle format | `@deepseek-ai/dsh-client-modules/lib/types/client/manifest.d.ts`; `@deepseek-ai/dsh-api-terminal-controller/lib/client.js` |
| Two-stage tab registration and the keyed seats | `@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js`, `README.md`, `lib/types/client/contract/slots.d.ts` |
| `slots.inject` / `slots.register`, and `inject` carrying the Session id | `@deepseek-ai/dsh-client-ui-sidebar-terminal/lib/client.js`; `@deepseek-ai/dsh-client-ui-renderer/lib/types/client/registry.d.ts` |
| `ctx.locale.register(ns, { en, zh })` / `ctx.locale.bind(ns)` | `@deepseek-ai/dsh-client-locale/lib/types/client/index.d.ts` |
| `ctx.connection.fetch.register(route)` and the `/api` admission fence | `@deepseek-ai/dsh-client-connection/lib/index.js`, `lib/types/rpc.d.ts` |
| Same-origin `fetch` with document-relative routes and cookie auth | `@deepseek-ai/dsh-client-ui-open-in-app/lib/client.js`; `@deepseek-ai/dsh-client-ui-deliverables/lib/client.js` |
| `ctx.subprocess.resolveExecutable` / `spawn` and collected output | `@deepseek-ai/dsh-subprocess/lib/types/index.d.ts`, `lib/types/types.d.ts` |
| Session working directory via the live `sessions` store's `header.cwd`, falling back to `sessionPersistence.stat()` for a cold Session | `@deepseek-ai/dsh-session/lib/types/index.d.ts` (the `sessions` store); `@deepseek-ai/dsh-session-persistence-jsonl/lib/types/index.d.ts` (persistence) |
| `@Remote` marker descriptors and the `src-json` fallback (why the Remote path was rejected) | `@deepseek-ai/dsh-typert-protocol/lib/index.js`; `@deepseek-ai/dsh-api-gateway/lib/index.js`, `lib/client.js`; `@deepseek-ai/dsh-typert-loader/README.md` |

## Known limitations

- **Not installed, and not visually verified.** Nothing has been loaded into a
  running DSH, so the panel's appearance in the real Sidebar — light/dark
  theming, spacing beside comparable host pages — is unverified. The styling uses
  only `--dsw-alias-*` theme tokens and no literal colours, but that is a
  property of the source, not an observation of the rendered result.
- **Discovery is bounded.** Depth, directory count, and repository count are
  capped (`GIT_SCM_SCAN_LIMITS`), and a few directory names are pruned. A
  repository nested deeper than the cap, or inside a pruned directory, is not
  reported; the snapshot says `scanTruncated` when a limit was hit rather than
  implying completeness.
- **Diff is line-structured, coloured, and clipped.** The body is parsed into rows
  and drawn with per-line backgrounds, an old/new line-number gutter, and a marker
  column, using DSH's own `--dsw-alias-file-diff-*` tokens, so it follows the active
  light or dark theme. A body larger than `GIT_SCM_MAX_DIFF_BYTES` comes back as a
  prefix with `truncated: true`, and that prefix is rendered as-is rather than
  re-flowed. Binary content is reported as binary rather than rendered. A commit's
  diff carries a file selector in its header, so its changed files can be stepped
  through without returning to the list. That selector is a drawn listbox rather
  than a native `<select>`, because a native option can hold text only and its popup
  ignores `text-align`: drawing it is the only way each file's counts can sit in a
  right-aligned column and carry the added/deleted colours. It is keyboard operable
  (arrows, Enter, Escape) and closes on an outside press.
- **The diff body borrows four renderings from better-sidebar, self-contained.**
  Adjacent delete/add runs pair into rewrite rows whose changed substring is
  marked inline; lines past a length threshold fold to one ellipsised row; the
  stretch between two hunks draws as a chip that expands in place from the two
  revisions (`git show` through the show-file route, the old side read at the
  commit's first parent); and common code gets light syntax colouring. All of it
  is implemented in this plugin over theme tokens (`color-mix` over the alias
  palette), with no dependency on better-sidebar's own modules.
- **When `dsh-better-sidebar` is installed, the panel registers with it too.**
  Its built-in changes tab claims the `git` kind at `extension` priority, which
  would otherwise shadow this plugin's `builtin` registration, so the panel also
  registers through `ctx.betterSidebar.registerTab` under its own id
  (`dsh-git-scm`) and appears in that plugin's tab menu, governed by its
  lifecycle. The service is narrowed structurally — the plugin never imports
  better-sidebar — and a missing or malformed service changes nothing: the
  native registration stands alone.
- **Timed refresh is client-side polling, and its preference is browser-wide.**
  The interval drives a `setTimeout` chain in the panel, not a watch: each tick
  re-reads whatever view is on screen. It is suspended while the tab is hidden,
  so a background tab issues no requests, and it is not a substitute for the
  live watch. The chosen interval is stored under one `localStorage` key
  (`dsh-git-scm.refreshIntervalMs`), so it is **global to the browser origin**
  rather than per Session or per repository — every DSH Session in that origin
  shares the one setting, and a storage area that cannot be written (private
  mode, a full quota) degrades to remembering the choice for that mount only.
- **`git init` initializes the workspace root, and only there.** The route runs
  `git init` at the Session's own working directory, and the Host refuses it
  when that directory already belongs to a repository — including when it is a
  subdirectory of an outer repository, where git would otherwise create a
  nested repository the discovery scan never intended to produce. There is no
  way to initialize a subdirectory or an arbitrary path from the panel.
- **Live refresh is event-driven and non-recursive.** The platform watches each
  repository's `.git` directory and root. Git state changes and root-level file
  changes refresh automatically; an ordinary edit inside a nested working-tree
  directory does not trigger this non-recursive watch and still needs the manual
  refresh button, or a timed refresh with a short interval.
- **The graph is drawn only for orders that can carry one.** `date` descending
  and `topological` place every commit before its parents, so edges are drawn;
  `author`, `message`, or an ascending order lay the rows out as a plain list
  instead, and the view says so rather than drawing a misleading graph.
- **History is bounded and paged.** The Host searches the branch's most recent
  2,000 commits in the selected Git traversal order. It filters and applies the
  requested direction before paging and loads bodies only for the returned page.
  Older commits are reported as outside the window. Paging is still by position:
  Git changes between reads can shift the boundary; the client de-duplicates overlaps.
- **An unborn branch has no refs, so the branch filter cannot name one.** `git
  init` leaves HEAD pointing at a branch name, but `for-each-ref` is empty until
  the first commit, so that name is not a ref the Host will accept. The unfiltered
  history read is what reports the empty repository; the client has no ref to
  offer in the filter either, so it never sends the request.
- **The git output view is a diagnostic, not an audit log.** It holds the last
  `GIT_SCM_OUTPUT_LIMITS.entries` invocations in the Host process, clips each
  stream, is never persisted, and records no credential material.
- **Ambient types can drift.** They transcribe one DSH version and are not
  checked against the real packages at build time.
- **The empty-state button is unverified in a browser.** The initialize control
  renders in the empty notice and is asserted at the component level, but no test
  clicks it against a real Host, so its focus and hover behaviour in the real
  Sidebar is unobserved.
