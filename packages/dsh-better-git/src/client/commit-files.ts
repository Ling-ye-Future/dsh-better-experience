/**
 * The commit-files and repository-changes tree listing: the directory tree
 * changed paths form, and the keys its rows are drawn under.
 *
 * Changed paths arrive from the Host as a flat, path-sorted list. Both the
 * history view and the changes view offer two presentations of a path list — a
 * directory tree and a flat list — and the tree is a *derived* structure rather
 * than a second read: building it here, outside every component, is what lets
 * the merge and ordering rules be tested without a DOM, and what keeps both
 * presentations from disagreeing about what changed.
 * @module @local/dsh-git-scm/client/commit-files
 */

import type { GitCommitFileEntry } from '../shared/index.js'
import { compareNames } from './history.js'

/** The two presentations a changed-file list can be shown in. */
export type GitCommitFileListing = 'list' | 'tree'

/**
 * One node of a path tree: a directory, or one changed path entry.
 *
 * Directories carry no entry of their own — Git tracks paths, not directories —
 * so {@link GitPathTreeNode.entry} is present on exactly the file nodes.
 */
export interface GitPathTreeNode<Entry = GitCommitFileEntry> {
  readonly kind: 'dir' | 'file'
  /** The display name: a file's last segment, or a directory's own name. */
  readonly name: string
  /**
   * The repository-relative full path: a file's own path, or a directory's prefix
   * with no trailing slash — the form the next level's paths are built from.
   */
  readonly path: string
  readonly children: readonly GitPathTreeNode<Entry>[]
  /** Carried by file nodes only; a directory is a grouping, not a change. */
  readonly entry?: Entry
}

/** Backwards-compatible alias for commit-file tree nodes. */
export type GitCommitFileNode = GitPathTreeNode<GitCommitFileEntry>

/** A directory under construction, before its children are sorted and frozen. */
interface PendingDirectory<Entry> {
  readonly name: string
  readonly path: string
  readonly directories: Map<string, PendingDirectory<Entry>>
  readonly files: GitPathTreeNode<Entry>[]
}

/**
 * Split a path into its non-empty segments.
 * @param path - a repository-relative path.
 * @returns the segments, in order; empty when the path has no content.
 */
function segmentsOf(path: string): readonly string[] {
  return path.split('/').filter((segment) => segment !== '')
}

/**
 * Freeze one directory: sort its children, then build its sub-directories.
 * @param directory - the directory being finished.
 * @returns its children, ordered.
 */
function finishDirectory<Entry>(directory: PendingDirectory<Entry>): readonly GitPathTreeNode<Entry>[] {
  const directories = [...directory.directories.values()].sort((left, right) =>
    compareNames(left.name, right.name),
  )
  const files = directory.files.slice().sort((left, right) => compareNames(left.name, right.name))
  const nodes: GitPathTreeNode<Entry>[] = []
  for (const child of directories) {
    nodes.push({
      kind: 'dir',
      name: child.name,
      path: child.path,
      children: finishDirectory(child),
    })
  }
  for (const file of files) nodes.push(file)
  return nodes
}

/**
 * Build a directory tree out of any flat path-bearing entry list.
 * @param files - the entries, in any order.
 * @returns the tree's roots: top-level directories first, then files, ordered.
 */
export function buildPathTree<Entry extends { readonly path: string }>(
  files: readonly Entry[],
): readonly GitPathTreeNode<Entry>[] {
  const root: PendingDirectory<Entry> = { name: '', path: '', directories: new Map(), files: [] }
  for (const entry of files) {
    const segments = segmentsOf(entry.path)
    if (segments.length === 0) continue
    let directory = root
    let prefix = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index]
      if (segment === undefined || segment === '') continue
      prefix = prefix === '' ? segment : `${prefix}/${segment}`
      const held = directory.directories.get(segment)
      if (held !== undefined) {
        directory = held
        continue
      }
      const created: PendingDirectory<Entry> = {
        name: segment,
        path: prefix,
        directories: new Map(),
        files: [],
      }
      directory.directories.set(segment, created)
      directory = created
    }
    const name = segments[segments.length - 1]
    if (name === undefined || name === '') continue
    directory.files.push({ kind: 'file', name, path: entry.path, children: [], entry })
  }
  return finishDirectory(root)
}

/**
 * Build a directory tree out of the flat commit changed-file list.
 * @param files - the commit's changed files, in any order.
 * @returns the tree's roots: the top-level directories and files, ordered.
 */
export function buildCommitFileTree(
  files: readonly GitCommitFileEntry[],
): readonly GitCommitFileNode[] {
  return buildPathTree(files)
}

/** One drawn row of a path tree. */
export interface GitPathTreeRow<Entry = GitCommitFileEntry> {
  readonly node: GitPathTreeNode<Entry>
  /** Depth from the tree's root, counted in levels. */
  readonly depth: number
  /** True when this is a directory whose children are hidden. */
  readonly collapsed: boolean
}

/** Backwards-compatible alias for commit-file tree rows. */
export type GitCommitFileRow = GitPathTreeRow<GitCommitFileEntry>

/**
 * Flatten a path tree into the rows that should be drawn, honouring collapsed folders.
 * @param nodes - the tree's roots, or any subtree of it.
 * @param collapsed - the full paths of the directories whose children are hidden.
 * @returns the rows to draw, in draw order.
 */
export function visiblePathTreeRows<Entry>(
  nodes: readonly GitPathTreeNode<Entry>[],
  collapsed: ReadonlySet<string>,
): readonly GitPathTreeRow<Entry>[] {
  const rows: GitPathTreeRow<Entry>[] = []
  for (const node of nodes) {
    const isCollapsed = node.kind === 'dir' && collapsed.has(node.path)
    rows.push({ node, depth: 0, collapsed: isCollapsed })
    if (node.kind === 'dir' && !isCollapsed) {
      for (const child of visiblePathTreeRows(node.children, collapsed)) {
        rows.push({ node: child.node, depth: child.depth + 1, collapsed: child.collapsed })
      }
    }
  }
  return rows
}

/**
 * Flatten a commit file tree into the rows that should be drawn, honouring collapsed folders.
 * @param nodes - the tree's roots, or any subtree of it.
 * @param collapsed - the full paths of the directories whose children are hidden.
 * @returns the rows to draw, in draw order.
 */
export function visibleCommitFileRows(
  nodes: readonly GitCommitFileNode[],
  collapsed: ReadonlySet<string>,
): readonly GitCommitFileRow[] {
  return visiblePathTreeRows(nodes, collapsed)
}

/**
 * The line counts to show for one changed file, or `null` when none are known.
 * @param entry - one changed file from a commit's listing.
 * @returns the additions and deletions, or `null` when either is absent.
 */
export function fileCounts(
  entry: GitCommitFileEntry,
): { readonly additions: number; readonly deletions: number } | null {
  const { additions, deletions } = entry
  if (additions === undefined || deletions === undefined) return null
  return { additions, deletions }
}

/**
 * A stable React key for one file row.
 * @param entry - one changed file.
 * @returns a key unique within one commit's file list.
 */
export function commitFileKey(entry: GitCommitFileEntry): string {
  return `${entry.path}\u0000${entry.from ?? ''}`
}
