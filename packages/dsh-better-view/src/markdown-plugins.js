const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i;
const ACTION_RE = /^\[(NEW|MODIFY|DELETE|RENAME|MOVE)\](?=\s|$)/i;
const TURBO_ALL_RE = /^\/\/\s*turbo-all\s*$/i;
const TURBO_STEP_RE = /^\/\/\s*turbo(?:\s+|$)/i;

const ANNOTATABLE_KINDS = new Set([
  'paragraph', 'list-item', 'heading', 'mermaid', 'code', 'table', 'cell', 'math', 'carousel',
]);

function validLines(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start;
}

function validOffsets(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
}

export function docAnnotationProps(node, kind, { lineOffset = 0, charOffset = 0 } = {}) {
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

export function rehypeDocMathAnchors(options = {}) {
  return function visit(node) {
    if (!node?.children) return;
    node.children = node.children.map((child) => {
      const block = child.tagName === 'pre';
      const code = block ? child.children?.find(el => el.tagName === 'code') : child;
      const classes = code?.properties?.className;
      if (
        code?.tagName === 'code'
        && Array.isArray(classes)
        && (block ? classes.includes('language-math') : classes.includes('math-inline'))
      ) {
        const properties = docAnnotationProps(child, 'math', options);
        if (properties?.['data-dbp-annotation-kind']) {
          return { type: 'element', tagName: block ? 'div' : 'span', properties, children: [child] };
        }
      }
      visit(child);
      return child;
    });
  };
}

function extractMdastText(node) {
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

export function extractTocItems(bodyMarkdown, prefix = '') {
  const items = [];
  const counts = new Map();
  let seq = 0;
  let inFence = false;
  let fenceMarker = '';

  for (const line of String(bodyMarkdown ?? '').split(/\r?\n/)) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker && line.trim().length >= 3 && /^(`+|~+)\s*$/.test(line.trim())) {
        inFence = false;
        fenceMarker = '';
      }
      continue;
    }
    if (inFence) continue;
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (!headingMatch) continue;
    const depth = headingMatch[1].length;
    const rawText = headingMatch[2]
      .replace(/^\[(NEW|MODIFY|DELETE|RENAME|MOVE)\]\s*/i, '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .trim();
    if (!rawText) continue;
    seq += 1;
    const slug = slugifyHeading(headingMatch[2].replace(/`([^`]+)`/g, '$1'), counts);
    const id = `${prefix}h-${seq}`;
    items.push({ id, slug, depth, text: rawText });
  }
  return items;
}

export function remarkDocHeadingSlugs({ prefix = '' } = {}) {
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
        const existingData = node.data ?? {};
        node.data = {
          ...existingData,
          hProperties: { ...existingData.hProperties, id },
        };
        const slug = slugifyHeading(extractMdastText(node), counts);
        if (slug && !headingsBySlug.has(slug)) {
          headingsBySlug.set(slug, id);
        }
      } else if (node.type === 'link' && typeof node.url === 'string' && node.url.startsWith('#') && node.url.length > 1) {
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
      const targetId = headingsBySlug.get(rawSlug);
      if (targetId) link.url = `#${targetId}`;
    }
  };
}

export function remarkDocAlerts() {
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

export function remarkDocBadges({ isWorkflow = false, turboLabels = {} } = {}) {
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
            children: [{ type: 'text', value: `⚡ ${turboLabels.all || 'turbo-all'}` }],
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
              children: [{ type: 'text', value: `⚡ ${turboLabels.step || 'turbo'}` }],
            });
          }
        }
      }
    }
    node.children?.forEach(visit);
  };
}
