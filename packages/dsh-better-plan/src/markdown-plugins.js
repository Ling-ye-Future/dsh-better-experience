import { annotationBlockProps } from './plan-annotations.js';

// KaTeX replaces the code or its parent pre, so anchor the element outside that scope.
export function rehypePlanMathAnchors() {
  return function visit(node) {
    if (!node.children) return;
    node.children = node.children.map(child => {
      const block = child.tagName === 'pre';
      const code = block ? child.children?.find(element => element.tagName === 'code') : child;
      const classes = code?.properties?.className;
      if (code?.tagName === 'code' && Array.isArray(classes)
        && (block ? classes.includes('language-math') : classes.includes('math-inline'))) {
        const properties = annotationBlockProps(child, 'math');
        if (properties?.['data-dbp-annotation-kind']) {
          return { type: 'element', tagName: block ? 'div' : 'span', properties, children: [child] };
        }
      }
      visit(child);
      return child;
    });
  };
}

const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i;
const ACTION_RE = /^\[(NEW|MODIFY|DELETE|RENAME|MOVE)\](?=\s|$)/i;

function extractMdastText(node) {
  if (!node) return '';
  if (typeof node.value === 'string') return node.value;
  if (Array.isArray(node.children)) return node.children.map(extractMdastText).join('');
  return '';
}

function slugifyHeading(text, counts) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
    .replace(/ /g, '-');
  if (!base) return '';
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

export function remarkPlanHeadingSlugs({ prefix = '' } = {}) {
  return function transform(tree) {
    if (!prefix || !tree) return;
    const headings = new Map();
    const fragmentLinks = [];
    let headingSeq = 0;

    function scan(node) {
      if (!node) return;
      if (node.type === 'heading') {
        const slug = slugifyHeading(extractMdastText(node), headingsCounts);
        if (slug && !headings.has(slug)) {
          headings.set(slug, { node, index: ++headingSeq, id: undefined });
        }
      } else if (node.type === 'link' && typeof node.url === 'string' && node.url.startsWith('#') && node.url.length > 1) {
        fragmentLinks.push(node);
      }
      node.children?.forEach(scan);
    }

    const headingsCounts = new Map();
    scan(tree);
    if (fragmentLinks.length === 0 || headings.size === 0) return;

    for (const link of fragmentLinks) {
      let rawSlug;
      try { rawSlug = decodeURIComponent(link.url.slice(1)).trim().toLowerCase(); }
      catch { continue; }
      const target = headings.get(rawSlug);
      if (!target) continue;
      if (!target.id) {
        target.id = `${prefix}h-${target.index}`;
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

export function remarkPlanAlerts() {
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

export function remarkPlanBadges() {
  return function visit(node) {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if ((node.type === 'heading' || node.type === 'paragraph') && Array.isArray(node.children)) {
      const lead = node.children[0];
      const match = lead?.type === 'text' ? ACTION_RE.exec(lead.value) : null;
      if (match) {
        const action = match[1].toUpperCase();
        const rest = lead.value.slice(match[0].length).replace(/^[ \t]+/, '');
        const badge = {
          type: 'planActionBadge',
          data: {
            hName: 'span',
            hProperties: { className: ['dbp-action-badge'], 'data-action': action.toLowerCase() },
          },
          children: [{ type: 'text', value: action }],
        };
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
    }
    node.children?.forEach(visit);
  };
}
