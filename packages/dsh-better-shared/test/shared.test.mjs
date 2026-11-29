import assert from 'node:assert/strict';
import test from 'node:test';
import { fromMarkdown } from 'mdast-util-from-markdown';
import {
  createCommandToggleProjection,
  detectGateToolInEvent,
  effectiveProjectionActive,
  readVolatile,
} from '../src/host.js';
import { extractTocItems, remarkHeadingSlugs } from '../src/markdown.js';
import { resolveWorkspaceLink } from '../src/workspace-path.js';

test('extractTocItems stays 100% synchronized with remarkHeadingSlugs across 4-backtick carousel + inner fences + h5/h6', () => {
  const md = [
    '# [NEW] Intro Section',
    '',
    '````carousel',
    '### Slide One Heading (Inside Carousel)',
    '```js',
    'const x = 1;',
    '```',
    '<!-- slide -->',
    '## Slide Two Heading (Inside Carousel)',
    '````',
    '',
    '##### Deep H5 Heading (Skipped in TOC but increments AST seq)',
    '',
    '## Real Second Top Heading',
    '',
    'Setext Level Two',
    '----------------',
  ].join('\n');

  const toc = extractTocItems(md, 'doc-');
  const tree = fromMarkdown(md);
  remarkHeadingSlugs({ prefix: 'doc-', alwaysAssignId: true })(tree);

  const astHeadings = [];
  (function walk(node) {
    if (node.type === 'heading') {
      astHeadings.push({ depth: node.depth, id: node.data?.hProperties?.id });
    }
    node.children?.forEach(walk);
  })(tree);

  // AST has 4 real headings: h1 (doc-h-1), h5 (doc-h-2), h2 (doc-h-3), setext h2 (doc-h-4)
  assert.equal(astHeadings.length, 4);
  // TOC excludes carousel headings and h5, keeping exact matching IDs!
  assert.deepEqual(toc.map(i => ({ id: i.id, depth: i.depth, text: i.text })), [
    { id: 'doc-h-1', depth: 1, text: 'Intro Section' },
    { id: 'doc-h-3', depth: 2, text: 'Real Second Top Heading' },
    { id: 'doc-h-4', depth: 2, text: 'Setext Level Two' },
  ]);
});

test('resolveWorkspaceLink handles Windows extended-length prefixes, doc-relative ../, and blocks traversal', () => {
  assert.deepEqual(
    resolveWorkspaceLink('file:///D:/repo/packages/a/index.js#L10-L20', { cwd: '\\\\?\\D:\\repo' }),
    { kind: 'file', path: 'packages/a/index.js', line: 10, lineEnd: 20 },
  );
  assert.deepEqual(
    resolveWorkspaceLink('../shared/util.js#L5', { cwd: 'D:/repo', filePath: 'packages/app/README.md' }),
    { kind: 'file', path: 'packages/shared/util.js', line: 5 },
  );
  assert.equal(
    resolveWorkspaceLink('../../../etc/passwd', { cwd: 'D:/repo', filePath: 'packages/app/README.md' }),
    undefined,
  );
});

test('detectGateToolInEvent detects both direct tool calls and PTC run_code embedded calls', () => {
  assert.equal(detectGateToolInEvent({ type: 'tool/call', data: { name: 'ask_user_question' } }), 'ask_user_question');
  assert.equal(
    detectGateToolInEvent({
      type: 'tool/call',
      data: { name: 'run_code', args: { code: 'const ans = await tools.ask_user_question({ questions: [] });' } },
    }),
    'ask_user_question',
  );
  assert.equal(
    detectGateToolInEvent({
      type: 'tool/call',
      data: { name: 'run_code', args: { code: 'await tools.exit_plan_mode({ plan: "ok" });' } },
    }),
    'exit_plan_mode',
  );
  assert.equal(detectGateToolInEvent({ type: 'tool/call', data: { name: 'run_code', args: { code: 'console.log(1)' } } }), null);
});

test('createCommandToggleProjection aligns step/start, command/run, command/done and custom extraApply', () => {
  let autoExit = false;
  const proj = createCommandToggleProjection({
    key: 'grill',
    commandName: 'grill-me',
    extraApply(state, event) {
      if (event.type === 'plan/mode' && event.data?.active === false && readVolatile(autoExit, true)) {
        return { ...state, active: false, wanted: null };
      }
      return state;
    },
  });
  let s = proj.init();
  s = proj.apply(s, { type: 'command/run', data: { name: 'grill-me', commandId: 'c1', args: '' } });
  assert.equal(effectiveProjectionActive(proj.wire.view(s)), true);
  s = proj.apply(s, { type: 'command/done', data: { commandId: 'c1', kind: 'success' } });
  assert.equal(s.active, true);
  // With autoExit = false, plan/mode exit keeps grill active!
  s = proj.apply(s, { type: 'plan/mode', data: { active: false } });
  assert.equal(s.active, true);
  autoExit = true;
  s = proj.apply(s, { type: 'plan/mode', data: { active: false } });
  assert.equal(s.active, false);
});
