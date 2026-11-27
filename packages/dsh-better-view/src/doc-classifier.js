const FRONTMATTER_RE = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const WORKFLOW_PATH_RE = /(?:^|\/)(?:\.?_?agents?|global_workflows|\.windsurf)\/workflows\/([^/]+)\.(?:md|markdown|mdx)$/i;
const SKILL_PATH_RE = /(?:^|\/)([^/]+)\/SKILL\.(?:md|markdown|mdx)$/i;
const ROOT_RULE_RE = /(?:^|\/)(AGENTS|GEMINI|CLAUDE)\.(?:md|markdown|mdx)$/i;
const SUB_RULE_RE = /(?:^|\/)\.?_?agents?\/rules\/([^/]+)\.(?:md|markdown|mdx)$/i;
const SLIDE_DIVIDER_RE = /^[ \t]*<!--\s*slide(?:\s*:\s*|\s+)?([^\n]*?)\s*-->[ \t]*$/gim;

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map(item => unquoteYamlScalar(item)).filter(v => v !== '');
}

/**
 * Lightweight, zero-dependency YAML frontmatter key-value parser supporting
 * scalars, inline arrays `[a, b]`, multi-line `- item` lists, and folded/literal blocks (`>-`, `|-`, `>`, `|`).
 */
export function parseSimpleYaml(yamlText) {
  const result = {};
  const lines = String(yamlText ?? '').split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) {
      i += 1;
      continue;
    }
    const key = kv[1];
    const rest = kv[2].trim();
    i += 1;

    if (/^[>|][-+]?$/.test(rest)) {
      const folded = rest.startsWith('>');
      const blockLines = [];
      while (i < lines.length && (/^\s+\S/.test(lines[i]) || !lines[i].trim())) {
        blockLines.push(lines[i].replace(/^\s{2}/, '').trimEnd());
        i += 1;
      }
      const joined = folded
        ? blockLines.join('\n').replace(/([^\n])\n([^\n])/g, '$1 $2').trim()
        : blockLines.join('\n').trim();
      result[key] = joined;
      continue;
    }

    if (rest === '') {
      const listItems = [];
      while (i < lines.length) {
        const itemMatch = /^\s*-\s+(.+)$/.exec(lines[i]);
        if (!itemMatch) break;
        listItems.push(unquoteYamlScalar(itemMatch[1]));
        i += 1;
      }
      result[key] = listItems.length > 0 ? listItems : '';
      continue;
    }

    if (rest.startsWith('[') && rest.endsWith(']')) {
      result[key] = parseInlineArray(rest);
      continue;
    }

    result[key] = unquoteYamlScalar(rest);
  }
  return result;
}

function countNewlines(str) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export function parseFrontmatter(rawMarkdown) {
  const source = typeof rawMarkdown === 'string' ? rawMarkdown : '';
  const match = FRONTMATTER_RE.exec(source);
  if (!match) {
    return {
      hasFrontmatter: false,
      frontmatter: {},
      frontmatterEntries: [],
      body: source,
      bodyLineOffset: 0,
      bodyCharOffset: 0,
    };
  }
  const prefix = match[0];
  const yamlBody = match[1];
  const parsed = parseSimpleYaml(yamlBody);
  const entries = Object.entries(parsed).filter(([, v]) => v !== '' && v !== null && v !== undefined);
  return {
    hasFrontmatter: true,
    frontmatter: parsed,
    frontmatterEntries: entries,
    body: source.slice(prefix.length),
    bodyLineOffset: countNewlines(prefix),
    bodyCharOffset: prefix.length,
  };
}

function firstMarkdownHeading(markdown) {
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    const match = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (match) return match[1];
  }
  return '';
}

function countOrderedSteps(body) {
  let count = 0;
  let inFence = false;
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^(?:\d+\.\s+|#{2,3}\s+Step\s+\d+)/i.test(line)) {
      count += 1;
    }
  }
  return count;
}

function normalizeGlobs(raw) {
  if (Array.isArray(raw)) return raw.map(String).map(s => s.trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [];
}

export function classifyDocument(filePath, rawMarkdown) {
  const normalizedPath = String(filePath ?? '').replaceAll('\\', '/');
  const fm = parseFrontmatter(rawMarkdown);
  const { frontmatter, body } = fm;
  const headingTitle = firstMarkdownHeading(body);

  const workflowMatch = WORKFLOW_PATH_RE.exec(normalizedPath);
  if (workflowMatch || frontmatter.kind === 'workflow') {
    const slug = String(frontmatter.name || workflowMatch?.[1] || 'workflow').trim();
    const turboAll = /^[ \t]*\/\/\s*turbo-all[ \t]*$/m.test(body);
    const turboSteps = (body.match(/^[ \t]*\/\/\s*turbo[ \t]*$/gm) ?? []).length;
    return {
      ...fm,
      kind: 'workflow',
      name: slug,
      title: headingTitle || slug,
      description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
      slashCommand: `/${slug.replace(/^\/+/, '')}`,
      turboAll,
      turboSteps,
      stepCount: countOrderedSteps(body),
    };
  }

  const skillMatch = SKILL_PATH_RE.exec(normalizedPath);
  if (skillMatch) {
    const folderSlug = skillMatch[1];
    const name = String(frontmatter.name || folderSlug).trim();
    return {
      ...fm,
      kind: 'skill',
      name,
      title: headingTitle || name,
      description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
      slashCommand: `/${name.replace(/^\/+/, '')}`,
    };
  }

  const rootRuleMatch = ROOT_RULE_RE.exec(normalizedPath);
  const subRuleMatch = SUB_RULE_RE.exec(normalizedPath);
  if (rootRuleMatch || subRuleMatch) {
    const name = String(frontmatter.name || rootRuleMatch?.[1] || subRuleMatch?.[1] || 'rule').trim();
    const globs = normalizeGlobs(frontmatter.globs ?? frontmatter.glob);
    const rawTrigger = typeof frontmatter.trigger === 'string' ? frontmatter.trigger.trim() : '';
    const trigger = rawTrigger || (rootRuleMatch ? 'always_on' : globs.length > 0 ? 'glob' : 'model_decision');
    return {
      ...fm,
      kind: 'rule',
      name,
      title: headingTitle || name,
      description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
      trigger,
      globs,
    };
  }

  const baseName = normalizedPath.split('/').pop() || 'Document';
  return {
    ...fm,
    kind: 'markdown',
    name: typeof frontmatter.title === 'string' ? frontmatter.title : baseName,
    title: headingTitle || (typeof frontmatter.title === 'string' ? frontmatter.title : baseName),
    description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
  };
}

export function splitCarouselSlides(rawCarouselSource) {
  const source = String(rawCarouselSource ?? '');
  const slides = [];
  let lastIndex = 0;
  let currentTitle = '';
  SLIDE_DIVIDER_RE.lastIndex = 0;

  let match = SLIDE_DIVIDER_RE.exec(source);
  while (match !== null) {
    const chunk = source.slice(lastIndex, match.index).trim();
    if (chunk || slides.length > 0) {
      slides.push({ title: currentTitle, markdown: chunk });
    }
    currentTitle = (match[1] ?? '').trim();
    lastIndex = match.index + match[0].length;
    match = SLIDE_DIVIDER_RE.exec(source);
  }

  const tail = source.slice(lastIndex).trim();
  if (tail || slides.length === 0) {
    slides.push({ title: currentTitle, markdown: tail });
  }
  return slides.filter(slide => slide.markdown.length > 0 || slides.length === 1);
}
