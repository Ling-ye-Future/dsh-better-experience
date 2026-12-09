// Browser-first + Node SSR-safe named character reference decoder.
// Avoids bundling the 35 KB Node `character-entities` table into browser chunks
// while staying crash-free when executed in headless Node unit tests.

const FALLBACK_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  times: '\u00d7',
  divide: '\u00f7',
  plusmn: '\u00b1',
  larr: '\u2190',
  uarr: '\u2191',
  rarr: '\u2192',
  darr: '\u2193',
  harr: '\u2194',
  le: '\u2264',
  ge: '\u2265',
  ne: '\u2260',
  laquo: '\u00ab',
  raquo: '\u00bb',
  bull: '\u2022',
  middot: '\u00b7',
  deg: '\u00b0',
  sect: '\u00a7',
  para: '\u00b6',
  semi: ';',
  colon: ':',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
});

/** @type {HTMLElement | null} */
let decoderEl = null;

/**
 * @param {string} value
 * @returns {string | false}
 */
export function decodeNamedCharacterReference(value) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    if (!decoderEl) decoderEl = document.createElement('i');
    const characterReference = '&' + value + ';';
    decoderEl.innerHTML = characterReference;
    const character = decoderEl.textContent ?? '';
    if (character.charCodeAt(character.length - 1) === 59 && value !== 'semi') {
      return false;
    }
    return character === characterReference ? false : character;
  }
  return Object.hasOwn(FALLBACK_ENTITIES, value) ? FALLBACK_ENTITIES[value] : false;
}
