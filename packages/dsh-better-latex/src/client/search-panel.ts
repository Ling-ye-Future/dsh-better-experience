import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  setSearchQuery,
} from '@codemirror/search';
import { StateEffect } from '@codemirror/state';
import type { EditorView, Panel, ViewUpdate } from '@codemirror/view';

const MAX_MATCH_COUNT = 999;

export const toggleReplaceRowEffect = StateEffect.define<boolean>();

function countQueryMatches(view: EditorView, query: SearchQuery): { active: number; total: number; capped: boolean } {
  if (!query.search || !query.valid) {
    return { active: 0, total: 0, capped: false };
  }
  const sel = view.state.selection.main;
  let total = 0;
  let active = 0;
  let capped = false;
  try {
    const cursor = query.getCursor(view.state);
    while (true) {
      const next = cursor.next();
      if (next.done) break;
      total += 1;
      const { from, to } = next.value;
      if (active === 0 && from === sel.from && to === sel.to) {
        active = total;
      }
      if (total > MAX_MATCH_COUNT) {
        capped = true;
        break;
      }
    }
  } catch {
    return { active: 0, total: 0, capped: false };
  }
  return { active, total: capped ? MAX_MATCH_COUNT : total, capped };
}

function createSvgIcon(paths: string, size = 13): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = paths;
  return svg;
}

export function createLatexSearchPanel(t: (key: string) => string): (view: EditorView) => Panel {
  return (view: EditorView): Panel => {
    const dom = document.createElement('div');
    dom.className = 'dbl-cm-search';
    dom.setAttribute('role', 'region');
    dom.setAttribute('aria-label', t('searchPanelLabel'));

    let replaceOpen = false;
    let query = getSearchQuery(view.state);
    let countTimer: number | null = null;

    // Left collapse toggle for Replace row
    const expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.className = 'dbl-cm-search-expand';
    expandBtn.title = t('searchToggleReplace');
    expandBtn.setAttribute('aria-label', t('searchToggleReplace'));
    expandBtn.setAttribute('aria-expanded', 'false');
    expandBtn.appendChild(createSvgIcon('<path d="M6 3.5 10.5 8 6 12.5" />', 12));

    const body = document.createElement('div');
    body.className = 'dbl-cm-search-rows';

    // Row 1: Find
    const findRow = document.createElement('div');
    findRow.className = 'dbl-cm-search-row';

    const findBox = document.createElement('div');
    findBox.className = 'dbl-cm-search-input-wrap';

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'dbl-cm-search-input';
    searchInput.setAttribute('main-field', 'true');
    searchInput.placeholder = t('searchPlaceholder');
    searchInput.setAttribute('aria-label', t('searchPlaceholder'));
    searchInput.value = query.search;

    const makeFlagBtn = (label: string, titleKey: string, initial: boolean) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dbl-cm-search-flag${initial ? ' is-active' : ''}`;
      btn.textContent = label;
      btn.title = t(titleKey);
      btn.setAttribute('aria-label', t(titleKey));
      btn.setAttribute('aria-pressed', String(initial));
      return btn;
    };

    const caseBtn = makeFlagBtn('Aa', 'searchMatchCase', query.caseSensitive);
    const wordBtn = makeFlagBtn('ab', 'searchWholeWord', query.wholeWord);
    const regexBtn = makeFlagBtn('.*', 'searchRegexp', query.regexp);

    const flagsWrap = document.createElement('div');
    flagsWrap.className = 'dbl-cm-search-flags';
    flagsWrap.append(caseBtn, wordBtn, regexBtn);

    findBox.append(searchInput, flagsWrap);

    const countEl = document.createElement('span');
    countEl.className = 'dbl-cm-search-count';
    countEl.setAttribute('aria-live', 'polite');

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'dbl-cm-search-icon-btn';
    prevBtn.title = t('searchPrev');
    prevBtn.setAttribute('aria-label', t('searchPrev'));
    prevBtn.appendChild(createSvgIcon('<path d="M4 10 8 6l4 4" />', 13));

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'dbl-cm-search-icon-btn';
    nextBtn.title = t('searchNext');
    nextBtn.setAttribute('aria-label', t('searchNext'));
    nextBtn.appendChild(createSvgIcon('<path d="M4 6 8 10l4-4" />', 13));

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dbl-cm-search-icon-btn';
    closeBtn.title = t('searchClose');
    closeBtn.setAttribute('aria-label', t('searchClose'));
    closeBtn.appendChild(createSvgIcon('<path d="M4 4l8 8M12 4l-8 8" />', 12));

    findRow.append(findBox, countEl, prevBtn, nextBtn, closeBtn);

    // Row 2: Collapsible Replace
    const replaceRow = document.createElement('div');
    replaceRow.className = 'dbl-cm-search-row dbl-cm-replace-row';
    replaceRow.hidden = true;

    const replaceInput = document.createElement('input');
    replaceInput.type = 'text';
    replaceInput.className = 'dbl-cm-search-input dbl-cm-replace-input';
    replaceInput.placeholder = t('searchReplacePlaceholder');
    replaceInput.setAttribute('aria-label', t('searchReplacePlaceholder'));
    replaceInput.value = query.replace;

    const replaceOneBtn = document.createElement('button');
    replaceOneBtn.type = 'button';
    replaceOneBtn.className = 'dbl-cm-search-text-btn';
    replaceOneBtn.textContent = t('searchReplaceBtn');
    replaceOneBtn.title = t('searchReplaceBtn');

    const replaceAllBtn = document.createElement('button');
    replaceAllBtn.type = 'button';
    replaceAllBtn.className = 'dbl-cm-search-text-btn';
    replaceAllBtn.textContent = t('searchReplaceAllBtn');
    replaceAllBtn.title = t('searchReplaceAllBtn');

    replaceRow.append(replaceInput, replaceOneBtn, replaceAllBtn);

    body.append(findRow, replaceRow);
    dom.append(expandBtn, body);

    const setReplaceOpen = (open: boolean, focusReplace = false) => {
      replaceOpen = open;
      replaceRow.hidden = !open;
      expandBtn.classList.toggle('is-open', open);
      expandBtn.setAttribute('aria-expanded', String(open));
      if (open && focusReplace) {
        replaceInput.focus();
        replaceInput.select();
      }
    };

    const syncButtonsAndCount = () => {
      caseBtn.classList.toggle('is-active', query.caseSensitive);
      caseBtn.setAttribute('aria-pressed', String(query.caseSensitive));
      wordBtn.classList.toggle('is-active', query.wholeWord);
      wordBtn.setAttribute('aria-pressed', String(query.wholeWord));
      regexBtn.classList.toggle('is-active', query.regexp);
      regexBtn.setAttribute('aria-pressed', String(query.regexp));

      findBox.classList.toggle('is-invalid', Boolean(query.search) && !query.valid);
      if (!query.search) {
        countEl.textContent = '';
        countEl.classList.remove('is-empty');
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        replaceOneBtn.disabled = true;
        replaceAllBtn.disabled = true;
        return;
      }
      if (!query.valid) {
        countEl.textContent = t('searchInvalidRegex');
        countEl.classList.add('is-empty');
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        replaceOneBtn.disabled = true;
        replaceAllBtn.disabled = true;
        return;
      }
      const { active, total, capped } = countQueryMatches(view, query);
      if (total === 0) {
        countEl.textContent = t('searchNoResults');
        countEl.classList.add('is-empty');
      } else {
        const totalStr = capped ? `${MAX_MATCH_COUNT}+` : String(total);
        countEl.textContent = active > 0 ? `${active} / ${totalStr}` : totalStr;
        countEl.classList.remove('is-empty');
      }
      const hasMatches = total > 0;
      prevBtn.disabled = !hasMatches;
      nextBtn.disabled = !hasMatches;
      replaceOneBtn.disabled = !hasMatches;
      replaceAllBtn.disabled = !hasMatches;
    };

    const scheduleCount = () => {
      if (countTimer !== null) window.clearTimeout(countTimer);
      countTimer = window.setTimeout(() => {
        countTimer = null;
        syncButtonsAndCount();
      }, 50);
    };

    const flushCountNow = () => {
      if (countTimer !== null) {
        window.clearTimeout(countTimer);
        countTimer = null;
      }
      syncButtonsAndCount();
    };

    const commitQuery = (patch?: Partial<{
      search: string;
      replace: string;
      caseSensitive: boolean;
      wholeWord: boolean;
      regexp: boolean;
    }>) => {
      const next = new SearchQuery({
        search: patch?.search ?? searchInput.value,
        replace: patch?.replace ?? replaceInput.value,
        caseSensitive: patch?.caseSensitive ?? query.caseSensitive,
        wholeWord: patch?.wholeWord ?? query.wholeWord,
        regexp: patch?.regexp ?? query.regexp,
      });
      if (!next.eq(query)) {
        query = next;
        view.dispatch({ effects: setSearchQuery.of(next) });
      }
    };

    expandBtn.addEventListener('click', () => setReplaceOpen(!replaceOpen, !replaceOpen));
    searchInput.addEventListener('input', () => commitQuery());
    replaceInput.addEventListener('input', () => commitQuery());

    caseBtn.addEventListener('click', () => commitQuery({ caseSensitive: !query.caseSensitive }));
    wordBtn.addEventListener('click', () => commitQuery({ wholeWord: !query.wholeWord }));
    regexBtn.addEventListener('click', () => commitQuery({ regexp: !query.regexp }));

    prevBtn.addEventListener('click', () => {
      commitQuery();
      findPrevious(view);
      flushCountNow();
    });
    nextBtn.addEventListener('click', () => {
      commitQuery();
      findNext(view);
      flushCountNow();
    });
    replaceOneBtn.addEventListener('click', () => {
      commitQuery();
      replaceNext(view);
      flushCountNow();
    });
    replaceAllBtn.addEventListener('click', () => {
      commitQuery();
      replaceAll(view);
      flushCountNow();
    });
    closeBtn.addEventListener('click', () => {
      closeSearchPanel(view);
      view.focus();
    });

    dom.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeSearchPanel(view);
        view.focus();
        return;
      }
      if (event.key === 'Enter') {
        if (event.target === searchInput) {
          event.preventDefault();
          commitQuery();
          if (event.shiftKey) findPrevious(view);
          else findNext(view);
          flushCountNow();
        } else if (event.target === replaceInput) {
          event.preventDefault();
          commitQuery();
          if (event.metaKey || event.ctrlKey || event.altKey) replaceAll(view);
          else replaceNext(view);
          flushCountNow();
        }
      }
    });

    syncButtonsAndCount();

    return {
      dom,
      top: true,
      mount() {
        searchInput.select();
        flushCountNow();
      },
      update(update: ViewUpdate) {
        let queryChanged = false;
        for (const tr of update.transactions) {
          for (const effect of tr.effects) {
            if (effect.is(setSearchQuery)) {
              query = effect.value;
              if (searchInput.value !== query.search) searchInput.value = query.search;
              if (replaceInput.value !== query.replace) replaceInput.value = query.replace;
              queryChanged = true;
            } else if (effect.is(toggleReplaceRowEffect)) {
              setReplaceOpen(effect.value, effect.value);
            }
          }
        }
        if (queryChanged) {
          flushCountNow();
        } else if (update.docChanged || update.selectionSet) {
          scheduleCount();
        }
      },
      destroy() {
        if (countTimer !== null) window.clearTimeout(countTimer);
      },
    };
  };
}
