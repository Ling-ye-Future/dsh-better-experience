import { annotationNodeProps } from '@local/dsh-better-shared/markdown';
import {
  TARGET_SELECTOR as annotationTargetSelector,
  annotationButtonPosition,
  annotationCodeRange,
  findLocatedAnnotationBlock,
  normalizeSelectionRange as normalizePlanRange,
  readDocumentSelection,
  selectionPopupPosition,
  wholeBlockAnchor,
} from '@local/dsh-better-shared/annotations-core';
import { fileSession } from './plan-data.js';

export {
  annotationButtonPosition,
  annotationCodeRange,
  annotationTargetSelector,
  normalizePlanRange,
  selectionPopupPosition,
};

export const annotationLimits = { count: 10, quote: 400, comment: 800 };

const overLimit = (text, max) => text.length > max && (text.length > max * 2 || [...text].length > max);

function hasPendingMethods(pending) {
  return typeof pending?.snapshot === 'function'
    && typeof pending.subscribe === 'function'
    && typeof pending.answer === 'function';
}

function isValidPendingCarrier(pending, sessionId) {
  return Boolean(
    sessionId
    && pending?.sessionId === sessionId
    && pending.kind === 'plan-review'
    && typeof pending.key === 'string' && pending.key
    && hasPendingMethods(pending)
    && Array.isArray(pending.questions) && pending.questions.length === 1,
  );
}

function isMatchingPlanQuestion(question, callId, markdown) {
  if (typeof callId !== 'string' || !callId || typeof markdown !== 'string' || !markdown.trim()) return false;
  const intent = question?.intent;
  return intent?.kind === 'plan-review'
    && intent.callId === callId
    && question.detail === markdown
    && typeof question.id === 'string' && Boolean(question.id)
    && question.multiSelect !== true;
}

function extractUniqueOptionLabels(options) {
  if (!Array.isArray(options) || options.length < 2) return undefined;
  const labels = options.map(option => option?.label);
  if (labels.some(label => typeof label !== 'string' || !label)) return undefined;
  return new Set(labels).size === labels.length ? labels : undefined;
}

function resolveReviseLabel(question) {
  const approve = question.intent.approve;
  if (typeof approve !== 'string' || !approve) return undefined;
  const labels = extractUniqueOptionLabels(question.options);
  if (!labels || !labels.includes(approve)) return undefined;
  const nonApprove = labels.filter(label => label !== approve);
  if (nonApprove.length === 1) return nonApprove[0];
  const explicitRevise = question.intent.revise ?? question.intent.reject;
  return typeof explicitRevise === 'string' && nonApprove.includes(explicitRevise) ? explicitRevise : undefined;
}

export function matchPlanReview(pending, target, seatSessionId, markdown) {
  const sessionId = fileSession(target, seatSessionId);
  if (!isValidPendingCarrier(pending, sessionId)) return undefined;
  const question = pending.questions[0];
  if (!isMatchingPlanQuestion(question, target.callId, markdown)) return undefined;
  const label = resolveReviseLabel(question);
  return label ? { pending, key: pending.key, id: question.id, label } : undefined;
}

export function canAnswerPlanReview(snapshot) {
  return snapshot?.closed === false && snapshot.channel === 'waterfall';
}

export function annotationBlockProps(node, kind) {
  return annotationNodeProps(node, kind === 'carousel' ? undefined : kind);
}

export function wholeAnnotationAnchor(block, markdown) {
  return wholeBlockAnchor(block, markdown, annotationLimits.quote);
}

export function findAnnotationBlock(article, anchor) {
  return anchor ? findLocatedAnnotationBlock(article, anchor) : undefined;
}

export function readPlanSelection(article, selection) {
  const result = readDocumentSelection(article, selection, {
    maxQuote: annotationLimits.quote,
    omitParagraphTarget: true,
  });
  if (!result) return undefined;
  return result.clear ? {} : result;
}

function isMatchingCurrentReview(current, expected, owner) {
  return Boolean(
    current
    && current.pending === owner && expected.pending === owner
    && current.key === expected.key && current.id === expected.id
    && current.label === expected.label
    && canAnswerPlanReview(owner.snapshot()),
  );
}

function formatAnnotationSubmission(entries) {
  const comments = entries.map(({ lineStart, lineEnd, quote, comment, target }) => ({ lineStart, lineEnd, quote, comment, target }));
  return 'Please revise the plan using the comments below. Line numbers refer to the submitted plan Markdown. Each quote is only a location reference; the comment field is the user feedback. When present, target identifies the element by type and zero-based UTF-16 source offsets (exclusive end); codeRange is relative to the code content, and table row and column are one-based.\n\n'
    + JSON.stringify(comments, null, 2);
}

function validateDraftSave(editable, text, previous, entries) {
  if (!editable) return { error: 'annotationReviewUnavailable' };
  const comment = text.trim();
  if (!comment) return { error: 'annotationCommentEmpty' };
  if (overLimit(comment, annotationLimits.comment)) return { error: 'annotationCommentLimit' };
  const index = previous === undefined ? -1 : entries.indexOf(previous);
  if (previous !== undefined && index < 0) return { error: 'annotationEditChanged' };
  if (index < 0 && entries.length >= annotationLimits.count) return { error: 'annotationCountLimit' };
  return { comment, index };
}

function createDraft(owner) {
  let snapshot = { entries: [], phase: 'idle' };
  let nextId = 0;
  const listeners = new Set();
  const update = (phase, entries = snapshot.entries) => {
    snapshot = { phase, entries };
    for (const listener of listeners) listener();
  };
  const editable = () => snapshot.phase !== 'sending' && snapshot.phase !== 'sent';

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    save(anchor, text, previous) {
      const check = validateDraftSave(editable(), text, previous, snapshot.entries);
      if (check.error) return check.error;
      const entries = snapshot.entries.slice();
      const entry = { ...anchor, comment: check.comment, id: previous?.id ?? ++nextId };
      if (check.index < 0) entries.push(entry);
      else entries[check.index] = entry;
      update('idle', entries);
      return undefined;
    },
    remove(entry) {
      if (editable() && snapshot.entries.includes(entry)) {
        update('idle', snapshot.entries.filter(item => item !== entry));
      }
    },
    async submit(expected, readCurrent) {
      if (!editable() || snapshot.entries.length === 0) return 'ignored';
      const current = readCurrent();
      if (!isMatchingCurrentReview(current, expected, owner)) return 'unavailable';
      const custom = formatAnnotationSubmission(snapshot.entries);
      update('sending');
      try {
        await owner.answer({ answers: [{ id: current.id, selected: [current.label], custom }] });
      } catch {
        update('failed');
        return 'failed';
      }
      update('sent');
      return 'sent';
    },
  };
}

export function createAnnotationDrafts() {
  const drafts = new WeakMap();
  return (pending) => {
    let draft = drafts.get(pending);
    if (!draft) {
      draft = createDraft(pending);
      drafts.set(pending, draft);
    }
    return draft;
  };
}
