const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i;
const ACTION_RE = /^\[(NEW|MODIFY|DELETE|RENAME|MOVE)\](?=\s|$)/i;
const TURBO_ALL_RE = /^\/\/\s*turbo-all\s*$/i;
const TURBO_STEP_RE = /^\/\/\s*turbo(?:\s+|$)/i;
const MERMAID_FENCE_RE = /(?:^|\n)[ \t]*`{3,}[ \t]*mermaid\b/i;
const FLOW_DIAGRAM_FENCE_RE = /(?:^|\n)[ \t]*`{3,}[ \t]*(?:flow-diagram|agy-flow)\b/i;
const MATH_SYNTAX_RE = /\$\$|(?:^|[^\\])\$(?!\s)[^$\n]+?(?<!\s)\$|(?:^|\n)[ \t]*`{3,}[ \t]*math\b/i;

export const ANNOTATABLE_KINDS = new Set([
  'paragraph', 'list-item', 'heading', 'mermaid', 'flow-diagram', 'code', 'table', 'cell', 'math', 'carousel',
]);

export const HOVERABLE_KINDS = new Set([
  'paragraph', 'list-item', 'heading', 'code', 'table', 'mermaid', 'flow-diagram', 'math', 'carousel',
]);

export const NON_SELECTABLE_KINDS = new Set(['mermaid', 'flow-diagram', 'math', 'table', 'carousel']);

function validLines(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start;
}

function validOffsets(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
}

export function extractLanguageFromClassName(className) {
  const raw = Array.isArray(className) ? className.join(' ') : String(className ?? '');
  const match = /(?:^|\s)language-([^\s]+)/.exec(raw);
  return match ? match[1].toLowerCase() : '';
}

export function isMermaidLanguage(lang) {
  return String(lang ?? '').trim().toLowerCase() === 'mermaid';
}

export function isCarouselLanguage(lang) {
  return String(lang ?? '').trim().toLowerCase() === 'carousel';
}

export function isFlowDiagramLanguage(lang) {
  const word = String(lang ?? '').trim().toLowerCase();
  return word === 'flow-diagram' || word === 'agy-flow';
}

export function hasMermaidFence(markdown) {
  return typeof markdown === 'string' && MERMAID_FENCE_RE.test(markdown);
}

export function hasFlowDiagramFence(markdown) {
  return typeof markdown === 'string' && FLOW_DIAGRAM_FENCE_RE.test(markdown);
}

export function hasMathSyntax(markdown) {
  return typeof markdown === 'string' && MATH_SYNTAX_RE.test(markdown);
}

export function annotationNodeProps(node, kind, { lineOffset = 0, charOffset = 0 } = {}) {
  const { start, end } = node?.position ?? {};
  if (!validLines(start?.line, end?.line)) return undefined;
  const startLine = start.line + lineOffset;
  const endLine = end.line + lineOffset;
  const lines = { 'data-dbp-plan-lines': `${startLine}:${endLine}` };
  if (!ANNOTATABLE_KINDS.has(kind) || !validOffsets(start.offset, end.offset)) return lines;
  return {
    ...lines,
    'data-dbp-annotation-kind': kind,
    'data-dbp-annotation-offsets': `${start.offset + charOffset}:${end.offset + charOffset}`,
  };
}

export function rehypeMathAnchors(options = {}) {
  return function visit(node) {
    if (!node?.children) return;
    node.children = node.children.map((child) => {
      const block = child.tagName === 'pre';
      const code = block ? child.children?.find(el => el.tagName === 'code') : child;
      const classes = code?.properties?.className;
      const isMath = code?.tagName === 'code'
        && Array.isArray(classes)
        && (block ? classes.includes('language-math') : classes.includes('math-inline'));
      if (isMath) {
        const properties = annotationNodeProps(child, 'math', options);
        if (properties?.['data-dbp-annotation-kind']) {
          return { type: 'element', tagName: block ? 'div' : 'span', properties, children: [child] };
        }
      }
      visit(child);
      return child;
    });
  };
}

export function extractMdastText(node) {
  if (!node) return '';
  if (typeof node.value === 'string') return node.value;
  if (Array.isArray(node.children)) return node.children.map(extractMdastText).join('');
  return '';
}

export function slugifyHeading(text, counts) {
  const base = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
    .replace(/\s+/g, '-');
  if (!base) return '';
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

function stripInlineHeadingMarkdown(raw) {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trim();
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const NON_SETEXT_LEADER_RE = /^ {0,3}(?:>|[-*+][ \t]+|\d{1,9}[.)][ \t]+|#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/;

/**
 * Extract TOC items using a single-pass CommonMark-compatible heading scanner
 * synchronized with `remarkHeadingSlugs` (skipping 3+/4+ backtick/tilde fences
 * including `carousel`, tracking `h5`/`h6` sequence numbers, and supporting Setext).
 */
export function extractTocItems(bodyMarkdown, prefix = '') {
  const source = String(bodyMarkdown ?? '');
  if (!source.trim()) return [];

  const lines = source.split(/\r?\n/);
  const items = [];
  const counts = new Map();
  let headingSeq = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let paragraphLines = [];

  const pushHeading = (depth, rawText) => {
    headingSeq += 1;
    const fullText = stripInlineHeadingMarkdown(rawText);
    const slug = slugifyHeading(fullText, counts);
    const cleanText = fullText.replace(/^\[(NEW|MODIFY|DELETE|RENAME|MOVE)\]\s*/i, '').trim();
    if (depth >= 1 && depth <= 4 && cleanText) {
      items.push({
        id: `${prefix}h-${headingSeq}`,
        slug,
        depth,
        text: cleanText,
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (fenceChar) {
      const trimmed = line.replace(/^ {0,3}/, '');
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count += 1;
      if (count >= fenceLen && /^[ \t]*$/.test(trimmed.slice(count))) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2] ?? '';
      if (marker[0] !== '`' || !info.includes('`')) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        paragraphLines = [];
        continue;
      }
    }

    if (/^[ \t]*$/.test(line)) {
      paragraphLines = [];
      continue;
    }

    if (paragraphLines.length > 0) {
      const setext = SETEXT_UNDERLINE_RE.exec(line);
      if (setext) {
        const depth = setext[1][0] === '=' ? 1 : 2;
        pushHeading(depth, paragraphLines.join(' ').trim());
        paragraphLines = [];
        continue;
      }
    }

    const atx = ATX_HEADING_RE.exec(line);
    if (atx) {
      paragraphLines = [];
      const depth = atx[1].length;
      const body = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '');
      pushHeading(depth, body);
      continue;
    }

    if (NON_SETEXT_LEADER_RE.test(line) || /^ {4,}/.test(line)) {
      paragraphLines = [];
    } else {
      paragraphLines.push(line.trim());
    }
  }

  return items;
}

export function remarkHeadingSlugs({ prefix = '', alwaysAssignId = true } = {}) {
  return function transform(tree) {
    if (!prefix || !tree) return;
    const headingsBySlug = new Map();
    const counts = new Map();
    const fragmentLinks = [];
    let headingSeq = 0;

    function scan(node) {
      if (!node) return;
      if (node.type === 'heading') {
        headingSeq += 1;
        const id = `${prefix}h-${headingSeq}`;
        if (alwaysAssignId) {
          const existingData = node.data ?? {};
          node.data = {
            ...existingData,
            hProperties: { ...existingData.hProperties, id },
          };
        }
        const slug = slugifyHeading(extractMdastText(node), counts);
        if (slug && !headingsBySlug.has(slug)) {
          headingsBySlug.set(slug, { node, id });
        }
        return;
      }
      if (node.type === 'link' && typeof node.url === 'string' && node.url.startsWith('#') && node.url.length > 1) {
        fragmentLinks.push(node);
      }
      node.children?.forEach(scan);
    }

    scan(tree);
    for (const link of fragmentLinks) {
      let rawSlug;
      try {
        rawSlug = decodeURIComponent(link.url.slice(1)).trim().toLowerCase();
      } catch {
        continue;
      }
      const target = headingsBySlug.get(rawSlug);
      if (!target) continue;
      if (!alwaysAssignId) {
        const existingData = target.node.data ?? {};
        target.node.data = {
          ...existingData,
          hProperties: { ...existingData.hProperties, id: target.id },
        };
      }
      link.url = `#${target.id}`;
    }
  };
}

export function remarkCalloutAlerts() {
  return function visit(node) {
    const paragraph = node.type === 'blockquote' ? node.children?.[0] : undefined;
    const lead = paragraph?.type === 'paragraph' ? paragraph.children?.[0] : undefined;
    const marker = lead?.type === 'text' && ALERT_RE.exec(lead.value);
    if (marker) {
      const label = marker[1].toUpperCase();
      lead.value = lead.value.slice(marker[0].length).trimStart();
      if (!lead.value) {
        paragraph.children.shift();
        if (paragraph.children[0]?.type === 'break') paragraph.children.shift();
      }
      node.data = { hProperties: { 'data-tone': label.toLowerCase() } };
      node.children.splice(0, paragraph.children.length ? 0 : 1, {
        type: 'paragraph',
        data: { hProperties: { className: ['dbp-callout-label'] } },
        children: [{ type: 'text', value: label }],
      });
    }
    node.children?.forEach(visit);
  };
}

function prependBadgeNode(node, lead, matchLength, badge) {
  const rest = lead.value.slice(matchLength).replace(/^[ \t]+/, '');
  if (rest) {
    lead.value = ' ' + rest;
    node.children.unshift(badge);
  } else if (node.children.length > 1) {
    lead.value = ' ';
    node.children.unshift(badge);
  } else {
    node.children[0] = badge;
  }
}

export function remarkActionAndTurboBadges({ isWorkflow = false, turboLabels = {} } = {}) {
  return function visit(node) {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if ((node.type === 'heading' || node.type === 'paragraph') && Array.isArray(node.children)) {
      const lead = node.children[0];
      if (lead?.type === 'text') {
        const actionMatch = ACTION_RE.exec(lead.value);
        if (actionMatch) {
          const action = actionMatch[1].toUpperCase();
          prependBadgeNode(node, lead, actionMatch[0].length, {
            type: 'docActionBadge',
            data: {
              hName: 'span',
              hProperties: { className: ['dbp-action-badge'], 'data-action': action.toLowerCase() },
            },
            children: [{ type: 'text', value: action }],
          });
        } else if (isWorkflow && TURBO_ALL_RE.test(lead.value.trim()) && node.children.length === 1) {
          node.children[0] = {
            type: 'docTurboBadge',
            data: {
              hName: 'span',
              hProperties: { className: ['dbv-turbo-badge'], 'data-turbo': 'all' },
            },
            children: [{ type: 'text', value: turboLabels.all || 'turbo-all' }],
          };
        } else if (isWorkflow && TURBO_STEP_RE.test(lead.value.trim())) {
          const lines = lead.value.trimStart().split(/\r?\n/);
          if (TURBO_STEP_RE.test(lines[0])) {
            const consumed = lead.value.indexOf(lines[0]) + lines[0].length;
            prependBadgeNode(node, lead, consumed, {
              type: 'docTurboBadge',
              data: {
                hName: 'span',
                hProperties: { className: ['dbv-turbo-badge'], 'data-turbo': 'step' },
              },
              children: [{ type: 'text', value: turboLabels.step || 'turbo' }],
            });
          }
        }
      }
    }
    node.children?.forEach(visit);
  };
}
