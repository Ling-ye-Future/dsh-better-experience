import Markdown, { defaultUrlTransform } from 'react-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-math';
import { createLowlight } from 'lowlight';

// Parse-only remark plugins: omits unused toMarkdown serializers (trees-shakes mdast-util-to-markdown).
function remarkGfm(options) {
  const data = this.data();
  (data.micromarkExtensions || (data.micromarkExtensions = [])).push(gfm(options || {}));
  (data.fromMarkdownExtensions || (data.fromMarkdownExtensions = [])).push(gfmFromMarkdown());
}

function remarkMath(options) {
  const data = this.data();
  (data.micromarkExtensions || (data.micromarkExtensions = [])).push(math(options || {}));
  (data.fromMarkdownExtensions || (data.fromMarkdownExtensions = [])).push(mathFromMarkdown());
}
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import latex from 'highlight.js/lib/languages/latex';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

// Module-level singleton lowlight instance with 18 core dev languages + aliases.
// Eliminates rehype-highlight re-registering 37 grammars on every <Markdown> render.
const CORE_LANGUAGES = {
  bash,
  c,
  cpp,
  css,
  diff,
  dockerfile,
  go,
  java,
  javascript,
  json,
  latex,
  markdown,
  powershell,
  python,
  rust,
  shell,
  sql,
  typescript,
  xml,
  yaml,
};

const sharedLowlight = createLowlight(CORE_LANGUAGES);
sharedLowlight.registerAlias({
  bash: ['sh', 'zsh'],
  cpp: ['cc', 'cxx', 'hpp', 'hh'],
  c: ['h'],
  dockerfile: ['docker'],
  javascript: ['js', 'jsx', 'mjs', 'cjs'],
  latex: ['tex'],
  markdown: ['md'],
  powershell: ['ps1', 'pwsh'],
  python: ['py'],
  rust: ['rs'],
  shell: ['console'],
  typescript: ['ts', 'tsx', 'mts', 'cts'],
  xml: ['html', 'htm', 'svg'],
  yaml: ['yml'],
});

const HIGHLIGHT_CACHE_MAX = 256;
/** @type {Map<string, any[]>} */
const highlightCache = new Map();

function readCachedChildren(key) {
  if (!highlightCache.has(key)) return undefined;
  const val = highlightCache.get(key);
  highlightCache.delete(key);
  highlightCache.set(key, val);
  return val;
}

function writeCachedChildren(key, val) {
  if (highlightCache.has(key)) highlightCache.delete(key);
  highlightCache.set(key, val);
  if (highlightCache.size > HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
}

function extractText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  if (!Array.isArray(node.children)) return '';
  let out = '';
  for (let i = 0; i < node.children.length; i += 1) {
    out += extractText(node.children[i]);
  }
  return out;
}

function extractLang(classes) {
  if (!Array.isArray(classes)) return '';
  for (let i = 0; i < classes.length; i += 1) {
    const cls = String(classes[i]);
    if (cls.startsWith('language-')) return cls.slice(9).toLowerCase();
    if (cls.startsWith('lang-')) return cls.slice(5).toLowerCase();
  }
  return '';
}

export function highlightCodeBlock(lang, code) {
  const normalized = String(lang ?? '').toLowerCase();
  if (!normalized || !sharedLowlight.registered(normalized)) return null;
  const key = `${normalized}\0${code}`;
  const cached = readCachedChildren(key);
  if (cached) return cached;
  try {
    const tree = sharedLowlight.highlight(normalized, code);
    const children = tree?.children ?? [];
    writeCachedChildren(key, children);
    return children;
  } catch {
    return null;
  }
}

const DEFAULT_PLAIN = new Set(['mermaid', 'mermaidjs', 'mmd', 'flow-diagram', 'agy-flow', 'math', 'carousel', 'ui-preview']);

export function createSharedRehypeHighlight(options = {}) {
  const plainText = options.plainText ? new Set(options.plainText) : DEFAULT_PLAIN;
  return function rehypeSharedHighlight() {
    return function transform(tree) {
      function visit(node, parent) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'element' && node.tagName === 'code' && parent?.type === 'element' && parent.tagName === 'pre') {
          const props = node.properties ?? (node.properties = {});
          const classes = Array.isArray(props.className) ? props.className : [];
          const lang = extractLang(classes);
          if (lang && !plainText.has(lang) && sharedLowlight.registered(lang)) {
            const raw = extractText(node);
            if (raw.length <= 120_000) {
              const highlighted = highlightCodeBlock(lang, raw);
              if (highlighted) {
                if (!classes.includes('hljs')) props.className = [...classes, 'hljs'];
                node.children = highlighted;
              }
            }
          }
          return;
        }
        const children = node.children;
        if (Array.isArray(children)) {
          for (let i = 0; i < children.length; i += 1) {
            visit(children[i], node);
          }
        }
      }
      visit(tree, null);
    };
  };
}

export { Markdown, defaultUrlTransform, remarkGfm, remarkMath };
