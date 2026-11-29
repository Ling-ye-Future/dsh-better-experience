# Better Git · 源代码管理

在 DeepSeek Harness（DSH）的右侧栏查看 Git 差异和提交历史，自行暂存、提交及管理分支。它是操作真实 Git 仓库的面板，不是 Agent 的只读代码审查；后者用 [Better Toolkit（源码仓库）](../dsh-better-toolkit/README.md) 的 `/review`。

## 依赖与安装

需要可执行的 `git`、DSH 会话工作区及相应仓库权限。按[包清单](./package.json)版本安装 `dsh-better-git-<版本>.tgz`；清单的 DSH 版本下限为 `0.2.0-rc.1`，不是所有版本组合的验收记录。原生侧栏可独立使用；安装了 Better Sidebar 时也可从它的标签菜单打开。聚合套件已内嵌本包，通用步骤见[仓库安装指南（源码仓库）](../../README.md#安装)。

## 第一次使用

1. 用包含 Git 仓库的目录启动会话，从右侧栏标签菜单选「源代码管理」（Source Control）。有多个仓库时先选目标仓库；嵌套仓库的发现有扫描上限。空工作区也可以初始化根目录，或克隆到工作区内。
2. 点开改动看差异，核对目标后把要提交的文件加入暂存区。分开查看已暂存和未暂存的版本；还可查看未跟踪或冲突路径。
3. 填写提交标题和可选正文，确认提交身份后提交。历史里显示保存到 Git 的正文，可展开或折叠。提交只包含 Git 暂存区的内容。

| 面板入口 | 可执行的操作 |
| --- | --- |
| 改动 | 暂存、取消暂存、丢弃已跟踪文件的未暂存改动；查看统一差异。 |
| 历史 | 查看提交、图线、分支和标签；部分排序不显示图线，列表分页面。 |
| 分支与远端 | 切换、创建、改名或删除分支；添加或编辑远端；抓取、仅快进拉取、推送及同步。也可用「从远端拉取」选择远端分支，按需记录上游。 |
| 其他仓库操作 | 储藏与取回改动；显式合并、变基或回退提交时，先阅读确认提示和冲突信息。 |

## 写操作及 AI 建议的边界

- 确认仓库、分支和暂存区后再写入。丢弃不是恢复未跟踪文件的办法；插件拒绝用该操作处理未跟踪路径。合并、变基或逆向提交可能产生冲突，请先检查工作树和命令结果。
- 提交表单的「提交身份」可使用当前 Profile 保存的姓名和邮箱。临时选择只用于一次成功的提交，不改既有默认值、远端认证或历史；姓名和邮箱会进入可读取的提交元数据。初始化时编辑的 Git 身份默认值只写入该仓库。
- **AI 生成**会把受限的已暂存、未暂存和未跟踪改动上下文发送给当前会话模型，建议可能超出实际提交范围。替换已有草稿前会请求确认，取消或失败保留草稿；生成不会自动暂存或提交。缺少模型能力仍可手工提交。包含敏感内容时，先检查发送给模型的范围或不用此功能。
- 输出视图是有限的诊断记录，不是审计日志。差异和搜索历史也有上限；截断不表示没有更多改动。工作区事件不会递归覆盖全部路径，可手动刷新或按需配置轮询。

## 开发与验证

先从仓库根目录安装依赖。在本包目录运行 `npm run typecheck`、`npm run build`、`npm run pack:check`；要跑 Git Host 和 Client 测试，从仓库根目录运行 `npm run test:unit`（先构建），或 `npm test`（构建后测试）。根目录 `npm run test:fast` 跳过本包的 Host 集成测试，不用于验收 Git 写操作。真机验收应在临时仓库核对差异、确认弹窗、提交范围和失败提示。

## 维护参考（源码仓库）

以下保留 Host、Client、协议、测试与兼容性的技术说明；其中历史版本、文件数和运行记录不代表当前归档已逐项重新实测。

### Architecture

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

#### How it plugs into DSH

Everything below follows the patterns shipped with DSH 0.2.2-rc.1; sources are
listed in [Research basis](#research-basis-recorded-dsh-baseline) so they can be re-checked against a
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

#### Why HTTP routes, and not a Remote namespace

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

#### The Session boundary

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

#### Safety of the destructive operation

`discardTracked` is the one operation git cannot undo. It is gated twice: against
the status snapshot the client's own list came from, **and** against
`git ls-files --error-unmatch`, which is the authority on what the index holds.
An untracked path is refused with a specific message — `git restore --worktree`
would delete it, and a deleted untracked file is not recoverable from git. The
client does not offer the action for untracked files at all, and the Host refuses
it regardless.

Commit never stages implicitly: an empty message is refused before git runs, and
so is an empty index.

#### Concurrency

The Host serializes writes to the same canonical worktree even across Sessions.
Different worktrees can proceed independently, and each queued write revalidates
its Session before running. Reads are concurrent and use `GIT_OPTIONAL_LOCKS=0`.

#### Building the browser bundle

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

#### DSH types without a DSH dependency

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

### Testing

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

早期独立验收脚本补充核对过路径越界、未跟踪文件保护、提交约束、会话隔离、历史分页及诊断缓冲区。脚本未随当前仓库分发；维护时使用上面的测试入口，不把历史结果当作当前版本结果。

### Research basis (recorded DSH baseline)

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

### Operational limits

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
- **An unborn branch has no refs, so the branch filter cannot name one.** `git init` leaves HEAD pointing at a branch name, but `for-each-ref` is empty until
  the first commit, so that name is not a ref the Host will accept. The unfiltered
  history read is what reports the empty repository; the client has no ref to
  offer in the filter either, so it never sends the request.
- **The git output view is a diagnostic, not an audit log.** It holds the last
  `GIT_SCM_OUTPUT_LIMITS.entries` invocations in the Host process, clips each
  stream, is never persisted, and records no credential material.
- **Ambient types can drift.** They transcribe one DSH version and are not
  checked against the real packages at build time.
- **Browser verification is separate.** Component tests do not establish that
  empty-state focus, hover, or initialization works against a live DSH Host.

### 历史版本记录

以下是旧版本的功能与验证记录，不是当前安装步骤。

#### 0.4.6 — display saved commit bodies in history

History now reads Git's actual `%b` body and shows it below the subject, retaining
paragraphs and newlines. Only a confirmed empty body shows the no-body notice;
older responses without the field no longer claim the commit has no body.
NUL-delimited records prevent multiline bodies and former separator characters
from corrupting adjacent commits. Existing commits are not rewritten, and the AI
and commit-writing logic are unchanged. Restart DSH and refresh the existing GUI
to load both the updated Host reader and client display.

#### 0.4.5 — commit body and AI suggestions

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
metadata only; symlink paths are omitted, and truncated context is disclosed.

#### 早期兼容性与测试记录

Built for **DSH 0.2.0-rc.1**. The manifest declares `engines.dsh` accordingly, and
enforces it through a `@deepseek-ai/dsh` peer dependency — the field DSH's
`evaluatePluginCompatibility` actually checks. 0.4.3 was exercised against
**DSH 0.2.0-rc.2** (desktop), including the runtime-enable path that 0.4.2 failed;
0.4.4 adds its two features on top of that activation path and has not yet been
run on the desktop build.

**0.4.6 validation:** current-release automated checks are listed below. The user
confirmed AI generation after the 0.4.5 restart; GUI acceptance of this history-body
fix still requires a 0.4.6 Host restart and verification. This observation is historical rather than validation of the current workspace archive.

| Check | Command | Result |
|---|---|---|
| Type check | `npm run typecheck` | pass |
| Build | `npm run build` (also runs before tests) | pass — 21 client modules, sole external: `react` |
| Tests | `npm test` | pass — 730/730 |
| Package contents | `npm run pack:check` | pass — 72 files, exports resolve, no source or tests shipped |

## 许可证

[MIT](./LICENSE)。
