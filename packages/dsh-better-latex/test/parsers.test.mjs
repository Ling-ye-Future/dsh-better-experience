import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOutlineTree,
  countTexWordsFallback,
  findLatexHoverTarget,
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
  assert.equal(tree[0].children.length, 2); // TODO + Subsection (which holds figure)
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
