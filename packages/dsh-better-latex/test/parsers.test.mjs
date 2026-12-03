import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOutlineTree,
  countTexWordsFallback,
  findLatexHoverTarget,
  findTexParagraphRange,
  parseBibFile,
  parseBibtexLog,
  parseChktexOutput,
  parseLatexLog,
  parseMagicComments,
  scanTexDocument,
} from '../lib/index.js';

test('parseMagicComments extracts root, program, and bib directives', () => {
  const src = [
    '% !TEX root = ../main.tex',
    '% !TeX program = XeLaTeX',
    '% !BIB program = biber',
    '\\section{Intro}',
  ].join('\n');
  const magic = parseMagicComments(src);
  assert.equal(magic.root, '../main.tex');
  assert.equal(magic.program, 'xelatex');
  assert.equal(magic.bibProgram, 'biber');
});

test('scanTexDocument and buildOutlineTree extract multi-level headings, labels, math previews, and macros', () => {
  const tex = `
\\documentclass[11pt]{article}
\\usepackage{amsmath,graphicx}
\\newcommand{\\R}{\\mathbb{R}}
\\DeclareMathOperator{\\argmin}{arg\\,min}
\\begin{document}
\\section{Introduction}
% TODO: refine motivation paragraph
\\input{sections/method}
\\subsection{Problem Formulation}
\\begin{equation}
  \\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\| f_\\theta(x_i) - y_i \\|_2^2
  \\label{eq:loss}
\\end{equation}
\\begin{figure}[htbp]
  \\caption{Overall architecture of our method}
  \\label{fig:arch}
\\end{figure}
\\bibliography{refs}
\\end{document}
`;
  const scanned = scanTexDocument(tex, 'main.tex');
  assert.equal(scanned.hasDocumentClass, true);
  assert.deepEqual(scanned.packages, ['amsmath', 'graphicx']);
  assert.equal(scanned.includes.length, 1);
  assert.equal(scanned.includes[0].target, 'sections/method.tex');
  assert.deepEqual(scanned.bibFiles, ['refs.bib']);
  assert.equal(scanned.macros.length, 2);
  assert.equal(scanned.labels.length, 2);

  const eqLabel = scanned.labels.find(l => l.label === 'eq:loss');
  assert.ok(eqLabel?.mathPreview?.includes('\\mathcal{L}(\\theta)'));

  const tree = buildOutlineTree(scanned.sections);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].title, 'Introduction');
  assert.equal(tree[0].children.length, 2); // TODO + Subsection (which holds equation + figure)
  const subsec = tree[0].children[1];
  assert.equal(subsec.children.length, 2);
  assert.equal(subsec.children[0].kind, 'equation');
  assert.equal(subsec.children[0].label, 'eq:loss');
  assert.ok(subsec.children[0].title.includes('eq:loss'));
  assert.ok(subsec.children[0].mathLatex?.includes('\\mathcal{L}(\\theta)'));
  assert.equal(subsec.children[1].kind, 'figure');
});

test('scanTexDocument extracts all display math equations (env, \\[...\\], $$...$$) without false positives on inline math or \\\\[6pt]', () => {
  const tex = [
    '\\section{Math}',
    'Inline $a + b = c$ and line break\\\\[6pt] should be ignored.',
    '\\begin{equation} E = mc^2 \\label{eq:single} \\end{equation}',
    '\\begin{align*}',
    '  x &= y + z \\\\[4pt]',
    '  w &= u + v',
    '\\end{align*}',
    '\\[',
    '  \\int_0^1 f(x)\\,dx = F(1) - F(0)',
    '\\]',
    '$$ \\alpha^2 + \\beta^2 = \\gamma^2 $$',
    '% \\begin{equation} commented out \\end{equation}',
  ].join('\n');
  const scanned = scanTexDocument(tex, 'math.tex');
  const eqs = scanned.sections.filter(s => s.kind === 'equation');
  assert.equal(eqs.length, 4);
  assert.equal(eqs[0].label, 'eq:single');
  assert.equal(eqs[0].line, 3);
  assert.equal(eqs[0].mathLatex, 'E = mc^2');

  assert.equal(eqs[1].line, 4);
  assert.match(eqs[1].mathLatex ?? '', /^\\begin\{aligned\}/);

  assert.equal(eqs[2].line, 8);
  assert.ok(eqs[2].mathLatex?.includes('\\int_0^1'));

  assert.equal(eqs[3].line, 11);
  assert.ok(eqs[3].mathLatex?.includes('\\alpha^2'));
});

test('findTexParagraphRange identifies prose paragraphs, math environments, display blocks, and list items', () => {
  const tex = [
    '\\section{Intro}',        // 1
    'First line of para 1.',  // 2
    'Second line of para 1.', // 3
    'Third line of para 1.',  // 4
    '',                       // 5
    '\\begin{equation}',      // 6
    '  a = b + c',            // 7
    '\\end{equation}',        // 8
    '',                       // 9
    '\\begin{itemize}',       // 10
    '  \\item First bullet',  // 11
    '  continuation line',    // 12
    '  \\item Second bullet', // 13
    '\\end{itemize}',         // 14
    '\\[',                    // 15
    '  x = 1',                // 16
    '\\]',                    // 17
  ].join('\n');

  assert.deepEqual(findTexParagraphRange(tex, 1), { startLine: 1, endLine: 1 });
  assert.deepEqual(findTexParagraphRange(tex, 3), { startLine: 2, endLine: 4 });
  assert.deepEqual(findTexParagraphRange(tex, 7), { startLine: 6, endLine: 8 });
  assert.deepEqual(findTexParagraphRange(tex, 12), { startLine: 11, endLine: 12 });
  assert.deepEqual(findTexParagraphRange(tex, 13), { startLine: 13, endLine: 13 });
  assert.deepEqual(findTexParagraphRange(tex, 16), { startLine: 15, endLine: 17 });
});

test('findLatexHoverTarget detects citations, cross-references, and math spans', () => {
  const tex = 'As shown in \\citep{vaswani2017,he2016} and \\eqref{eq:loss}, we minimize $\\alpha + \\beta$.';
  const citeIdx = tex.indexOf('he2016') + 2;
  const citeHover = findLatexHoverTarget(tex, citeIdx);
  assert.equal(citeHover?.kind, 'cite');
  assert.equal(citeHover.activeKey, 'he2016');

  const refIdx = tex.indexOf('eq:loss') + 2;
  const refHover = findLatexHoverTarget(tex, refIdx);
  assert.equal(refHover?.kind, 'ref');
  assert.equal(refHover.label, 'eq:loss');

  const mathIdx = tex.indexOf('\\alpha') + 2;
  const mathHover = findLatexHoverTarget(tex, mathIdx);
  assert.equal(mathHover?.kind, 'math');
  assert.equal(mathHover.span.latex, '\\alpha + \\beta');
});

test('parseBibFile handles @string macros, nested braces, and multi-field entries', () => {
  const bib = `
@string{neurips = "Advances in Neural Information Processing Systems"}

@inproceedings{vaswani2017,
  author = {Vaswani, Ashish and Shazeer, Noam},
  title = {{Attention Is All You Need}},
  booktitle = neurips,
  year = {2017},
  doi = {10.5555/3295222.3295349}
}
`;
  const entries = parseBibFile(bib, 'refs.bib');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].key, 'vaswani2017');
  assert.equal(entries[0].title, 'Attention Is All You Need');
  assert.equal(entries[0].venue, 'Advances in Neural Information Processing Systems');
  assert.equal(entries[0].year, '2017');
});

test('parseLatexLog, parseBibtexLog, and parseChktexOutput extract structured diagnostics', () => {
  const log = [
    'This is XeTeX, Version 3.141592653',
    '(./main.tex',
    '(./sections/method.tex',
    './sections/method.tex:27: Undefined control sequence.',
    'l.27 \\unknownmacro',
    '                   {x}',
    "LaTeX Warning: Citation 'missing2026' on page 2 undefined on input line 34.",
    'Overfull \\hbox (14.2pt too wide) in paragraph at lines 40--44',
    ')',
    '! Emergency stop.',
    'l.55 \\end{document}',
    ')',
  ].join('\n');

  const diags = parseLatexLog(log, 'main.tex', { showBadBoxes: true });
  assert.ok(diags.some(d => d.severity === 'error' && d.file === 'sections/method.tex' && d.line === 27));
  assert.ok(diags.some(d => d.severity === 'warning' && d.code === 'undefined-citation' && d.line === 34));
  assert.ok(diags.some(d => d.severity === 'info' && d.code === 'badbox' && d.line === 40 && d.endLine === 44));
  assert.ok(diags.some(d => d.severity === 'error' && d.file === 'main.tex' && d.line === 55));

  const blg = "Warning--empty journal in smith2024\n--line 18 of file refs.bib";
  const bibDiags = parseBibtexLog(blg, 'refs.bib');
  assert.equal(bibDiags.length, 1);
  assert.equal(bibDiags[0].line, 18);

  const chk = '12:5:1:Warning:8:Wrong length of dash may have been used.\n';
  const chkDiags = parseChktexOutput(chk, 'main.tex');
  assert.equal(chkDiags.length, 1);
  assert.equal(chkDiags[0].line, 12);
  assert.equal(chkDiags[0].column, 5);
});

test('countTexWordsFallback counts English words, CJK characters, headers, and equations', () => {
  const counts = countTexWordsFallback([
    {
      file: 'main.tex',
      content: `
\\begin{document}
\\section{实验分析 Experiments}
本文提出了新的优化方法 with fast convergence $O(1/k)$.
\\[ E = mc^2 \\]
\\end{document}`,
    },
  ]);
  assert.ok(counts.cjkChars >= 11);
  assert.equal(counts.mathInline, 1);
  assert.equal(counts.mathDisplay, 1);
  assert.ok(counts.total >= 15);
});
