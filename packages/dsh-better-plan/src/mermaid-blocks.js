import { extractLanguageFromClassName, hasMermaidFence as hasBaseMermaidFence, isMermaidLanguage as isBaseMermaid } from '@local/dsh-better-shared/markdown';

export { extractLanguageFromClassName };

export function isMermaidLanguage(language) {
  if (typeof language !== 'string') return false;
  const word = language.trim().toLowerCase();
  return isBaseMermaid(word) || word === 'mermaidjs' || word === 'mmd';
}

export function hasMermaidFence(markdown) {
  return hasBaseMermaidFence(markdown)
    || (typeof markdown === 'string' && /^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:mermaidjs|mermaid|mmd)(?:[\s{]|$)/im.test(markdown));
}
