import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveRealWorkspacePath } from '@local/dsh-better-shared/host';
import { resolveGitRepoRoot, runGitRaw } from './checkpoints.js';

const MAX_REVIEW_DIFF_BYTES = 49_152;
const MAX_UNTRACKED_FILE_BYTES = 6_144;

async function gitRefExists(repoRoot, ref) {
  if (!ref || /[\s~^:?*[\\]/.test(ref) || ref.startsWith('-')) return false;
  try {
    await runGitRaw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoRoot });
    return true;
  } catch {
    return false;
  }
}

async function detectBaseBranch(repoRoot) {
  for (const candidate of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    if (await gitRefExists(repoRoot, candidate)) return candidate;
  }
  return null;
}

export async function parseReviewArgs(repoRoot, rawArgs = '') {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return { scope: 'uncommitted', target: '', focus: '' };

  const tokens = trimmed.split(/\s+/);
  const head = tokens[0].toLowerCase();

  if (head === 'uncommitted' || head === 'working' || head === 'dirty') {
    return { scope: 'uncommitted', target: '', focus: tokens.slice(1).join(' ') };
  }

  if (head === 'branch' || head === 'pr') {
    const maybeRef = tokens[1] ?? '';
    if (maybeRef && await gitRefExists(repoRoot, maybeRef)) {
      return { scope: 'branch', target: maybeRef, focus: tokens.slice(2).join(' ') };
    }
    const detected = await detectBaseBranch(repoRoot);
    return { scope: 'branch', target: detected || 'HEAD~1', focus: tokens.slice(1).join(' ') };
  }

  if (head === 'commit') {
    const maybeRef = tokens[1] ?? '';
    if (maybeRef && await gitRefExists(repoRoot, maybeRef)) {
      return { scope: 'commit', target: maybeRef, focus: tokens.slice(2).join(' ') };
    }
    return { scope: 'commit', target: 'HEAD', focus: tokens.slice(1).join(' ') };
  }

  return { scope: 'uncommitted', target: '', focus: trimmed };
}

function clipDiffBuffer(buf) {
  if (buf.byteLength <= MAX_REVIEW_DIFF_BYTES) {
    return { text: buf.toString('utf8'), truncated: false };
  }
  return {
    text: buf.subarray(0, MAX_REVIEW_DIFF_BYTES).toString('utf8'),
    truncated: true,
  };
}

export async function collectReviewContext(cwd, rawArgs = '') {
  const repoRoot = await resolveGitRepoRoot(cwd);
  if (!repoRoot) return { ok: false, error: 'not-git-repo' };

  const spec = await parseReviewArgs(repoRoot, rawArgs);
  let title = '';
  let statText = '';
  let commitsText = '';
  let diffText = '';
  let truncated = false;

  if (spec.scope === 'commit') {
    const ref = spec.target || 'HEAD';
    title = `Commit ${ref}`;
    const { stdout: statBuf } = await runGitRaw(['show', '--stat', '--oneline', ref, '--'], { cwd: repoRoot });
    const { stdout: patchBuf, truncated: rawTrunc } = await runGitRaw(['show', '--format=', '--patch', ref, '--'], { cwd: repoRoot });
    statText = statBuf.toString('utf8').trim();
    const clipped = clipDiffBuffer(patchBuf);
    diffText = clipped.text;
    truncated = clipped.truncated || Boolean(rawTrunc);
  } else if (spec.scope === 'branch') {
    const base = spec.target || (await detectBaseBranch(repoRoot)) || 'HEAD~1';
    title = `Branch diff against ${base}`;
    const { stdout: logBuf } = await runGitRaw(['log', '--oneline', '--max-count=30', `${base}..HEAD`], { cwd: repoRoot }).catch(() => ({ stdout: Buffer.alloc(0) }));
    const { stdout: statBuf } = await runGitRaw(['diff', '--stat', `${base}...HEAD`, '--'], { cwd: repoRoot });
    const { stdout: patchBuf, truncated: rawTrunc } = await runGitRaw(['diff', `${base}...HEAD`, '--'], { cwd: repoRoot });
    commitsText = logBuf.toString('utf8').trim();
    statText = statBuf.toString('utf8').trim();
    const clipped = clipDiffBuffer(patchBuf);
    diffText = clipped.text;
    truncated = clipped.truncated || Boolean(rawTrunc);
  } else {
    title = 'Uncommitted working-tree changes';
    const hasHead = await gitRefExists(repoRoot, 'HEAD');
    const diffArgs = hasHead ? ['diff', 'HEAD', '--'] : ['diff', '--cached', '--'];
    const statArgs = hasHead ? ['diff', '--stat', 'HEAD', '--'] : ['diff', '--stat', '--cached', '--'];
    const { stdout: statBuf } = await runGitRaw(statArgs, { cwd: repoRoot });
    const { stdout: patchBuf, truncated: rawTrunc } = await runGitRaw(diffArgs, { cwd: repoRoot });
    statText = statBuf.toString('utf8').trim();
    const clipped = clipDiffBuffer(patchBuf);
    diffText = clipped.text;
    truncated = clipped.truncated || Boolean(rawTrunc);

    const { stdout: untrackedBuf } = await runGitRaw(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: repoRoot });
    const untracked = untrackedBuf.toString('utf8').split('\0').filter(Boolean);
    if (untracked.length > 0) {
      const previews = [];
      let budget = 12_288;
      for (const rel of untracked.slice(0, 15)) {
        try {
          const abs = path.resolve(repoRoot, ...rel.split('/'));
          const linkInfo = await lstat(abs);
          if (linkInfo.isSymbolicLink()) continue;
          const checked = await resolveRealWorkspacePath(repoRoot, rel, { rejectSensitive: true });
          if (!checked.ok) continue;
          const info = await stat(checked.absPath);
          if (!info.isFile() || info.size > MAX_UNTRACKED_FILE_BYTES || budget <= 0) {
            previews.push(`### [UNTRACKED] ${rel} (${info.size} bytes)`);
            continue;
          }
          const content = await readFile(checked.absPath, 'utf8');
          if (content.includes('\0')) continue;
          budget -= content.length;
          previews.push(`### [UNTRACKED] ${rel}\n\`\`\`\n${content}\n\`\`\``);
        } catch {
          // Ignore unreadable untracked entries.
        }
      }
      statText = [statText, `Untracked files (${untracked.length}): ${untracked.slice(0, 20).join(', ')}`].filter(Boolean).join('\n');
      if (!truncated && previews.length > 0) {
        diffText = [diffText, ...previews].filter(Boolean).join('\n\n');
      }
    }
  }

  return {
    ok: true,
    scope: spec.scope,
    target: spec.target,
    focus: spec.focus,
    title,
    statText,
    commitsText,
    diffText: diffText.trim(),
    truncated,
    empty: !statText && !diffText.trim(),
  };
}

export function buildReviewPrompt(reviewCtx) {
  const focusBlock = reviewCtx.focus
    ? `\n## Additional Review Focus\n${reviewCtx.focus}\n`
    : '';
  const commitsBlock = reviewCtx.commitsText
    ? `\n## Commits in Range\n\`\`\`text\n${reviewCtx.commitsText}\n\`\`\`\n`
    : '';
  const truncNote = reviewCtx.truncated
    ? '\n> Note: The inline patch below was truncated at 48 KiB. Read full files in the workspace directly before flagging uncertain hunks.\n'
    : '';

  return `<code_review_request>
Perform a high-signal, **strictly read-only** code review for: **${reviewCtx.title}**.

## Review Rules
1. **Read-Only**: Do NOT modify, create, format, or stage any files. Inspect surrounding context in the workspace when needed to verify callers, types, and invariants.
2. **High Signal Only**: Focus on concrete bugs, logic/state regressions, race conditions, security/privacy/boundary flaws (including embedded credentials, private keys, tokens, or machine-specific local paths), and missing error or edge-case handling. Skip nitpick formatting noise.
3. **Severity & Clickable File Anchors**:
   - Order findings from highest to lowest severity: \`[P0]\` (blocking bug, security/privacy/credential or local-path leak, data loss), \`[P1]\` (likely defect or broken edge case), \`[P2]\` (maintainability/test gap, patch-style workarounds or duplicated blocks where existing shared helpers should be reused).
   - Reference exact workspace-relative file links with line numbers, e.g. \`[client.jsx](packages/foo/src/client.jsx#L42-L55)\`, so they open directly in the sidebar editor.
4. **Clean Verdict**: If no material defects exist, state clearly that the changes look clean and briefly note any residual verification or test coverage gaps.
${focusBlock}${commitsBlock}
## Change Summary
\`\`\`text
${reviewCtx.statText || '(no diff stat)'}
\`\`\`
${truncNote}
## Patch Preview
\`\`\`diff
${reviewCtx.diffText || '(no textual diff)'}
\`\`\`
</code_review_request>`;
}

export function buildDirectReviewMessages(reviewCtx) {
  const system = [
    'You are a senior principal engineer performing a high-signal, strictly read-only code review.',
    'Focus ONLY on concrete bugs, logic/state regressions, concurrency/race conditions, security/privacy/boundary flaws (embedded credentials, tokens, or machine-specific local paths), missing error/edge-case handling, and patch-style duplication where existing helpers should be reused. Skip formatting nitpicks.',
    'Order findings from highest to lowest severity using `[P0]` (blocking bug, security/privacy/local-path leak, data loss), `[P1]` (likely defect/edge case), `[P2]` (maintainability/reuse/test gap).',
    'Always cite exact workspace-relative file links with line numbers in Markdown format `[file.js](path/to/file.js#L12-L24)` or inline `path/to/file.js#L12` so users can jump directly to the source.',
    'If no material defects exist, explicitly state the changes look clean and briefly list any residual verification or test coverage gaps.',
    'Reply in the same language as the user focus/diff comments (default to Chinese if unclear).',
  ].join('\n');

  const parts = [
    `# Code Review Target: ${reviewCtx.title}`,
  ];
  if (reviewCtx.focus) {
    parts.push('', '## Additional Review Focus', reviewCtx.focus);
  }
  if (reviewCtx.commitsText) {
    parts.push('', '## Commits in Range', '```text', reviewCtx.commitsText, '```');
  }
  parts.push('', '## Change Summary', '```text', reviewCtx.statText || '(no diff stat)', '```');
  if (reviewCtx.truncated) {
    parts.push('', '> Note: The diff below was truncated at 48 KiB; flag uncertain areas carefully.');
  }
  parts.push('', '## Diff', '```diff', reviewCtx.diffText || '(no textual diff)', '```');

  return {
    system,
    userText: parts.join('\n'),
  };
}
