import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveRealWorkspacePath } from '@local/dsh-better-shared/host';

const PREFS_HEADING = '## Learned Preferences';
const INDEX_HEADING = '## Learned Rules Index';
const FRONTMATTER_RE = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const MAX_RULE_HEADER_BYTES = 8192;
const MAX_RULE_CACHE_ENTRIES = 256;
const workspaceQueues = new Map();
const ruleSummaryCache = new Map();

function ruleCacheKey(filePath) {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function setBoundedRuleCache(key, value) {
  if (ruleSummaryCache.has(key)) ruleSummaryCache.delete(key);
  ruleSummaryCache.set(key, value);
  while (ruleSummaryCache.size > MAX_RULE_CACHE_ENTRIES) {
    const oldest = ruleSummaryCache.keys().next().value;
    if (oldest === undefined) break;
    ruleSummaryCache.delete(oldest);
  }
}

async function readRuleHeader(filePath, byteLimit = MAX_RULE_HEADER_BYTES) {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(byteLimit);
    const { bytesRead } = await fh.read(buf, 0, byteLimit, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close().catch(() => {});
  }
}

function enqueueWorkspaceWrite(root, task) {
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const prev = workspaceQueues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(() => undefined, () => undefined);
  workspaceQueues.set(key, settled);
  settled.finally(() => {
    if (workspaceQueues.get(key) === settled) workspaceQueues.delete(key);
  });
  return next;
}

async function writeAtomicText(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const backoffs = [25, 60];
  try {
    await writeFile(tmpPath, content, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmpPath, filePath);
        break;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES');
        if (!retryable || attempt >= backoffs.length) throw err;
        await new Promise(resolve => setTimeout(resolve, backoffs[attempt]));
      }
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function resolveSafeWorkspaceRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  try {
    return await realpath(cwd);
  } catch {
    return null;
  }
}

function normalizeSingleLineRule(raw) {
  return String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*[-*+]\s+/, '')
    .trim()
    .slice(0, 600);
}

function findMarkdownSectionRange(lines, headingTitle) {
  const target = headingTitle.trim().toLowerCase();
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim().toLowerCase() === target) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j += 1) {
    if (/^#{1,2}\s+\S/.test(lines[j])) {
      end = j;
      break;
    }
  }
  return { start, end };
}

export function extractLearnedPreferences(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const range = findMarkdownSectionRange(lines, PREFS_HEADING);
  if (!range) return [];
  const items = [];
  for (let i = range.start + 1; i < range.end; i += 1) {
    const match = /^\s*[-*]\s+(.+?)\s*$/.exec(lines[i]);
    if (match) {
      items.push({ index: items.length, lineIndex: i, text: match[1] });
    }
  }
  return items;
}

function parseRuleSummary(fileName, content) {
  const fmMatch = FRONTMATTER_RE.exec(content);
  let name = fileName.replace(/\.(?:md|markdown)$/i, '');
  let description = '';
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!kv) continue;
      const val = kv[2].trim().replace(/^["']|["']$/g, '');
      if (kv[1] === 'name' && val) name = val;
      if (kv[1] === 'description' && val) description = val;
    }
  }
  if (!description) {
    const body = fmMatch ? content.slice(fmMatch[0].length) : content;
    const h = /^#{1,3}\s+(.+)$/m.exec(body);
    if (h) description = h[1].trim();
  }
  return {
    fileName,
    relPath: `.agents/rules/${fileName}`,
    name,
    description,
  };
}

export async function readMemoryOverview(cwd) {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };

  const agentsPath = path.join(root, 'AGENTS.md');
  const agentsExists = existsSync(agentsPath);
  const agentsContent = agentsExists ? await readFile(agentsPath, 'utf8').catch(() => '') : '';
  const preferences = extractLearnedPreferences(agentsContent).map(({ index, text }) => ({ index, text }));

  const rulesDir = path.join(root, '.agents', 'rules');
  let rules = [];
  if (existsSync(rulesDir)) {
    try {
      const rulesReal = await realpath(rulesDir);
      const rel = path.relative(root, rulesReal);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const entries = (await readdir(rulesReal, { withFileTypes: true }))
          .filter(entry => entry.isFile() && /\.(?:md|markdown)$/i.test(entry.name))
          .sort((a, b) => a.name.localeCompare(b.name));
        rules = await Promise.all(entries.map(async (entry) => {
          const fullPath = path.join(rulesReal, entry.name);
          const cacheKey = ruleCacheKey(fullPath);
          try {
            const info = await stat(fullPath);
            const cached = ruleSummaryCache.get(cacheKey);
            if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
              return cached.summary;
            }
            const raw = info.size === 0 ? '' : await readRuleHeader(fullPath, Math.min(info.size, MAX_RULE_HEADER_BYTES));
            const summary = parseRuleSummary(entry.name, raw);
            setBoundedRuleCache(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, summary });
            return summary;
          } catch {
            ruleSummaryCache.delete(cacheKey);
            return parseRuleSummary(entry.name, '');
          }
        }));
      }
    } catch {
      // Ignore unreadable rules directory.
    }
  }

  return {
    ok: true,
    agentsExists,
    preferences,
    rules,
  };
}

export async function addRememberedRule(cwd, rawText) {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };
  const rule = normalizeSingleLineRule(rawText);
  if (!rule) return { ok: false, error: 'empty-rule' };

  return enqueueWorkspaceWrite(root, async () => {
    const agentsPath = path.join(root, 'AGENTS.md');
    const existing = existsSync(agentsPath) ? await readFile(agentsPath, 'utf8') : '';
    const currentPrefs = extractLearnedPreferences(existing);
    if (currentPrefs.some(p => p.text.toLowerCase() === rule.toLowerCase())) {
      const overview = await readMemoryOverview(root);
      return { ok: true, duplicate: true, rule, ...overview };
    }

    let nextContent;
    if (!existing.trim()) {
      nextContent = `# Workspace Guidelines\n\n${PREFS_HEADING}\n\n- ${rule}\n`;
    } else {
      const lines = existing.replace(/\r\n/g, '\n').split('\n');
      const range = findMarkdownSectionRange(lines, PREFS_HEADING);
      if (!range) {
        const trimmedEnd = existing.replace(/\s+$/, '');
        nextContent = `${trimmedEnd}\n\n${PREFS_HEADING}\n\n- ${rule}\n`;
      } else {
        let insertAt = range.end;
        while (insertAt > range.start + 1 && lines[insertAt - 1].trim() === '') {
          insertAt -= 1;
        }
        lines.splice(insertAt, 0, `- ${rule}`);
        nextContent = lines.join('\n').replace(/\s*$/, '\n');
      }
    }

    await writeAtomicText(agentsPath, nextContent);
    const overview = await readMemoryOverview(root);
    return { ok: true, duplicate: false, rule, ...overview };
  });
}

function parseRemovalSpec(targetOrIndex, fallbackIndex) {
  if (typeof targetOrIndex === 'string') {
    return {
      text: normalizeSingleLineRule(targetOrIndex),
      index: fallbackIndex !== undefined && fallbackIndex !== null && fallbackIndex !== '' ? Number(fallbackIndex) : undefined,
    };
  }
  if (targetOrIndex && typeof targetOrIndex === 'object') {
    const rawText = typeof targetOrIndex.text === 'string' ? normalizeSingleLineRule(targetOrIndex.text) : '';
    const rawIdx = targetOrIndex.index !== undefined && targetOrIndex.index !== null && targetOrIndex.index !== ''
      ? Number(targetOrIndex.index)
      : undefined;
    return { text: rawText, index: rawIdx };
  }
  return {
    text: '',
    index: targetOrIndex !== undefined && targetOrIndex !== null && targetOrIndex !== '' ? Number(targetOrIndex) : undefined,
  };
}

export async function removeRememberedRule(cwd, targetOrIndex, fallbackIndex) {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };

  return enqueueWorkspaceWrite(root, async () => {
    const agentsPath = path.join(root, 'AGENTS.md');
    if (!existsSync(agentsPath)) return { ok: false, error: 'agents-not-found' };

    const raw = await readFile(agentsPath, 'utf8');
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const prefs = extractLearnedPreferences(lines.join('\n'));
    const spec = parseRemovalSpec(targetOrIndex, fallbackIndex);

    let target;
    if (spec.text) {
      target = prefs.find(item => item.text === spec.text);
    } else if (Number.isInteger(spec.index) && spec.index >= 0) {
      target = prefs.find(item => item.index === spec.index);
    }
    if (!target) return { ok: false, error: 'rule-not-found' };

    lines.splice(target.lineIndex, 1);
    await writeAtomicText(agentsPath, lines.join('\n').replace(/\s*$/, '\n'));
    const overview = await readMemoryOverview(root);
    return { ok: true, removed: target.text, ...overview };
  });
}

export async function buildInitPrompt(cwd, extraHint = '') {
  const root = await resolveSafeWorkspaceRoot(cwd);
  const topEntries = root
    ? (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter(e => !e.name.startsWith('.') || e.name === '.agents' || e.name === '.github')
      .slice(0, 40)
      .map(e => (e.isDirectory() ? `${e.name}/` : e.name))
    : [];

  let manifestSummary = '';
  if (root && existsSync(path.join(root, 'package.json'))) {
    try {
      const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      manifestSummary = `package.json: name=${pkg.name || ''}, workspaces=${JSON.stringify(pkg.workspaces || [])}, scripts=${JSON.stringify(Object.keys(pkg.scripts || {}))}`;
    } catch {
      // Ignore malformed package.json.
    }
  }

  const hintBlock = extraHint ? `\nUser focus: ${extraHint}\n` : '';
  return `<init_agents_md_request>
Initialize or refine the root \`AGENTS.md\` file for this workspace (inspired by Claude Code \`/init\`).

## Discovered Workspace Signals
- Top-level entries: ${topEntries.join(', ') || '(inspect workspace)'}
${manifestSummary ? `- ${manifestSummary}\n` : ''}${hintBlock}
## Instructions
1. Inspect key build/test configs, architecture entry points, and any existing \`AGENTS.md\`, \`CLAUDE.md\`, or \`README.md\` files.
2. Create or update root \`AGENTS.md\` concisely (keep under ~150 lines, high signal, zero filler):
   - **Build, Lint & Test Commands** (including how to run a single test file).
   - **Architecture & Module Boundaries** (key directories, data flow, runtime constraints).
   - **Codebase Conventions & Pitfalls** (non-obvious patterns specific to this repo).
3. If \`AGENTS.md\` already contains \`${PREFS_HEADING}\` or \`${INDEX_HEADING}\` sections, preserve all existing entries intact.
</init_agents_md_request>`;
}

export function buildLearnPrompt(topic = '') {
  const focusLine = topic
    ? `Focus specifically on: **${topic}**.`
    : 'Review the current conversation for non-obvious debugging root causes, user corrections, environment setups, or architectural pitfalls that were resolved.';

  return `<learn_experience_request>
Distill reusable project knowledge from this session into layered workspace rules (Antigravity \`/learn\` workflow).
${focusLine}

## Storage Convention
1. Create or update a focused rule file at \`.agents/rules/<kebab-topic>.md\` with YAML frontmatter:
   \`\`\`markdown
   ---
   name: <kebab-topic>
   description: <concise one-line trigger/purpose>
   trigger: always_on
   ---
   # <Title>
   <Actionable, concise rules, root-cause invariants, and verification checks>
   \`\`\`
2. In the workspace root \`AGENTS.md\`, ensure a \`${INDEX_HEADING}\` section exists and add or update a one-line pointer:
   \`- [<Title>](.agents/rules/<kebab-topic>.md): <concise summary>\`
3. Keep rules concrete, repo-specific, and free of generic boilerplate. Briefly report the created/updated rule file link when done.
</learn_experience_request>`;
}

function sanitizeRuleSlug(raw = '') {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || `lesson-${new Date().toISOString().slice(0, 10)}`;
}

export function extractSuggestedRuleMeta(markdown = '', fallbackTopic = '') {
  const text = String(markdown ?? '').trim();
  const fmMatch = FRONTMATTER_RE.exec(text);
  let name = '';
  let description = '';
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!kv) continue;
      const val = kv[2].trim().replace(/^["']|["']$/g, '');
      if (kv[1] === 'name' && val) name = val;
      if (kv[1] === 'description' && val) description = val;
    }
  }
  const body = fmMatch ? text.slice(fmMatch[0].length) : text;
  const headingMatch = /^#{1,3}\s+(.+)$/m.exec(body);
  const title = (headingMatch?.[1] || name || fallbackTopic || 'Session Lesson').trim();
  const slug = sanitizeRuleSlug(name || fallbackTopic || title);
  const summary = (description || title).slice(0, 160);
  return {
    fileName: `${slug}.md`,
    title,
    summary,
  };
}

function stripCodeFenceWrapper(raw = '') {
  const trimmed = String(raw ?? '').trim();
  const fence = /^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  return fence ? fence[1].trim() : trimmed;
}

export async function collectInitWorkspaceContext(cwd, extraHint = '') {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };

  const entries = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(e => !e.name.startsWith('.') || e.name === '.agents' || e.name === '.github')
    .slice(0, 50)
    .map(e => (e.isDirectory() ? `${e.name}/` : e.name));

  const readClip = async (rel, maxChars) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) return '';
    try {
      const text = await readFile(full, 'utf8');
      return text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text;
    } catch {
      return '';
    }
  };

  const [pkgRaw, readmeExcerpt, existingAgents] = await Promise.all([
    readClip('package.json', 4000),
    readClip('README.md', 4500),
    readClip('AGENTS.md', 6000),
  ]);

  let packagesList = [];
  if (existsSync(path.join(root, 'packages'))) {
    packagesList = (await readdir(path.join(root, 'packages'), { withFileTypes: true }).catch(() => []))
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .slice(0, 30);
  }

  return {
    ok: true,
    entries,
    packagesList,
    pkgRaw,
    readmeExcerpt,
    existingAgents,
    extraHint: String(extraHint ?? '').trim(),
  };
}

export function buildDirectInitMessages(wsCtx) {
  const system = [
    'You are a senior software architect creating or refining a concise, high-signal root `AGENTS.md` workspace guide.',
    'Output ONLY the final Markdown content for `AGENTS.md` (do NOT wrap the entire document in outer markdown code fences).',
    'Keep it concise (~80-150 lines, zero filler):',
    '1. Build, Lint & Test Commands (including single-test command).',
    '2. Architecture & Module Boundaries.',
    '3. Codebase Conventions & Pitfalls.',
    `4. CRITICAL: If the existing AGENTS.md contains \`${PREFS_HEADING}\` or \`${INDEX_HEADING}\` sections, preserve every existing bullet in those sections verbatim!`,
  ].join('\n');

  const sections = [
    '## Workspace Top-Level Entries',
    wsCtx.entries.join(', ') || '(empty)',
  ];
  if (wsCtx.packagesList?.length > 0) {
    sections.push('', '## Monorepo Packages (`packages/`)', wsCtx.packagesList.join(', '));
  }
  if (wsCtx.pkgRaw) {
    sections.push('', '## package.json', '```json', wsCtx.pkgRaw, '```');
  }
  if (wsCtx.readmeExcerpt) {
    sections.push('', '## README.md (excerpt)', wsCtx.readmeExcerpt);
  }
  if (wsCtx.existingAgents) {
    sections.push('', '## Existing AGENTS.md (preserve Learned Preferences & Learned Rules Index)', wsCtx.existingAgents);
  }
  if (wsCtx.extraHint) {
    sections.push('', '## Additional Focus', wsCtx.extraHint);
  }

  return { system, userText: sections.join('\n') };
}

export function collectLearnSessionContext(events = [], topic = '') {
  const lines = [];
  let charBudget = 8000;
  const recent = Array.isArray(events) ? events.slice(-80) : [];
  for (const ev of recent) {
    if (!ev || typeof ev !== 'object') continue;
    let entry = '';
    if (ev.type === 'message/user' || ev.type === 'user/message') {
      const text = typeof ev.data?.text === 'string'
        ? ev.data.text
        : (Array.isArray(ev.data?.content) ? ev.data.content.map(c => c?.text || '').join(' ') : '');
      if (text.trim()) entry = `[USER] ${text.trim().slice(0, 600)}`;
    } else if (ev.type === 'message/assistant' || ev.type === 'assistant/message' || ev.type === 'turn/end') {
      const text = typeof ev.data?.text === 'string'
        ? ev.data.text
        : (typeof ev.data?.summary === 'string' ? ev.data.summary : '');
      if (text.trim()) entry = `[ASSISTANT] ${text.trim().slice(0, 800)}`;
    } else if (ev.type === 'tool/call') {
      const name = String(ev.data?.name || ev.data?.toolName || '').trim();
      if (name) entry = `[TOOL] ${name}`;
    }
    if (!entry) continue;
    if (entry.length > charBudget) break;
    lines.push(entry);
    charBudget -= entry.length;
  }
  return {
    topic: String(topic ?? '').trim(),
    digest: lines.join('\n'),
  };
}

export function buildDirectLearnMessages(learnCtx) {
  const system = [
    'You are distilling reusable project knowledge from a coding session into a focused `.agents/rules/<kebab-topic>.md` rule document.',
    'Output ONLY the Markdown file content (no outer code fence), starting with valid YAML frontmatter:',
    '---',
    'name: <short-kebab-topic>',
    'description: <concise one-line trigger/purpose>',
    'trigger: always_on',
    '---',
    '# <Clear Title>',
    '<Actionable, repo-specific rules, root-cause invariants, and verification checks>',
    'Keep it concise, concrete, and free of generic boilerplate.',
  ].join('\n');

  const userParts = [];
  if (learnCtx.topic) {
    userParts.push(`## Target Topic\n${learnCtx.topic}`);
  }
  userParts.push(
    '## Recent Session Context',
    learnCtx.digest || '(No detailed transcript available; distill key conventions for the requested topic.)',
  );
  return { system, userText: userParts.join('\n\n') };
}

export async function applyAgentsDocument(cwd, rawMarkdown) {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };
  const cleaned = stripCodeFenceWrapper(rawMarkdown);
  if (!cleaned) return { ok: false, error: 'empty-content' };

  return enqueueWorkspaceWrite(root, async () => {
    const agentsPath = path.join(root, 'AGENTS.md');
    await writeAtomicText(agentsPath, `${cleaned}\n`);
    const overview = await readMemoryOverview(root);
    return { ok: true, relPath: 'AGENTS.md', ...overview };
  });
}

export async function applyLearnedRule(cwd, { fileName = '', content = '', title = '', summary = '' } = {}) {
  const root = await resolveSafeWorkspaceRoot(cwd);
  if (!root) return { ok: false, error: 'invalid-workspace' };
  const cleaned = stripCodeFenceWrapper(content);
  if (!cleaned) return { ok: false, error: 'empty-content' };

  const meta = extractSuggestedRuleMeta(cleaned, title || fileName);
  const safeSlug = sanitizeRuleSlug(fileName || meta.fileName);
  const finalFileName = `${safeSlug}.md`;
  const relPath = `.agents/rules/${finalFileName}`;
  const finalTitle = String(title || meta.title).trim();
  const finalSummary = String(summary || meta.summary).trim();

  return enqueueWorkspaceWrite(root, async () => {
    const checked = await resolveRealWorkspacePath(root, relPath, {
      rejectSensitive: false,
      allowMissingLeaf: true,
    });
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    const ruleAbs = checked.absPath;
    await writeAtomicText(ruleAbs, `${cleaned}\n`);
    ruleSummaryCache.delete(ruleCacheKey(ruleAbs));

    const agentsPath = path.join(root, 'AGENTS.md');
    const existing = existsSync(agentsPath) ? await readFile(agentsPath, 'utf8') : '';
    const pointerLine = `- [${finalTitle}](${relPath}): ${finalSummary}`;

    let nextAgents;
    if (!existing.trim()) {
      nextAgents = `# Workspace Guidelines\n\n${INDEX_HEADING}\n\n${pointerLine}\n`;
    } else {
      const lines = existing.replace(/\r\n/g, '\n').split('\n');
      const range = findMarkdownSectionRange(lines, INDEX_HEADING);
      if (!range) {
        const trimmedEnd = existing.replace(/\s+$/, '');
        nextAgents = `${trimmedEnd}\n\n${INDEX_HEADING}\n\n${pointerLine}\n`;
      } else {
        let replaced = false;
        for (let i = range.start + 1; i < range.end; i += 1) {
          if (lines[i].includes(`(${relPath})`)) {
            lines[i] = pointerLine;
            replaced = true;
            break;
          }
        }
        if (!replaced) {
          let insertAt = range.end;
          while (insertAt > range.start + 1 && lines[insertAt - 1].trim() === '') {
            insertAt -= 1;
          }
          lines.splice(insertAt, 0, pointerLine);
        }
        nextAgents = lines.join('\n').replace(/\s*$/, '\n');
      }
    }

    await writeAtomicText(agentsPath, nextAgents);
    const overview = await readMemoryOverview(root);
    return { ok: true, fileName: finalFileName, relPath, ...overview };
  });
}
