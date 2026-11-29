import {
  annotationNodeProps as docAnnotationProps,
  extractLanguageFromClassName,
  extractTocItems,
  isCarouselLanguage,
  isFlowDiagramLanguage,
  isMermaidLanguage as isBaseMermaidLanguage,
  rehypeMathAnchors as rehypeDocMathAnchors,
  remarkActionAndTurboBadges as remarkDocBadges,
  remarkCalloutAlerts as remarkDocAlerts,
  remarkHeadingSlugs,
  slugifyHeading,
} from '@local/dsh-better-shared/markdown';

export {
  docAnnotationProps,
  extractLanguageFromClassName,
  extractTocItems,
  isCarouselLanguage,
  isFlowDiagramLanguage,
  rehypeDocMathAnchors,
  remarkDocAlerts,
  remarkDocBadges,
  slugifyHeading,
};

export function isMermaidLanguage(language) {
  if (typeof language !== 'string') return false;
  const word = language.trim().toLowerCase();
  return isBaseMermaidLanguage(word) || word === 'mermaidjs' || word === 'mmd';
}

export function remarkDocHeadingSlugs({ prefix = '' } = {}) {
  return remarkHeadingSlugs({ prefix, alwaysAssignId: true });
}
