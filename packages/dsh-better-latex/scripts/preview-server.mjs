import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { apply as applyHost } from '../lib/index.js';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4399);

function buildAcademicPdf(titleText, subtitleText, sec1Title, sec1Body) {
  const esc = s => String(s).replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const page1Stream = [
    'BT',
    `/F1 15 Tf 64 740 Td (${esc(titleText)}) Tj`,
    `/F2 10 Tf 0 -20 Td (${esc(subtitleText)}) Tj`,
    `/F1 12 Tf 0 -32 Td (${esc(sec1Title)}) Tj`,
    `/F2 10.5 Tf 0 -18 Td (${esc(sec1Body)}) Tj`,
    '0 -16 Td (SyncTeX Ready: Hold Ctrl + Click to jump straight back to .tex source!) Tj',
    '/F1 11 Tf 0 -38 Td (1.1 Conditional Velocity Field) Tj',
    '/F2 10.5 Tf 0 -18 Td (Velocity vectors transport prior samples smoothly along manifold geodesics.) Tj',
    'ET',
  ].join('\n');

  const page2Stream = [
    'BT',
    '/F1 12 Tf 64 740 Td (2. Experiments and Ablation Studies) Tj',
    '/F2 10.5 Tf 0 -20 Td (Benchmark results across continuous transport tasks and convergence diagnostics.) Tj',
    '/F1 11 Tf 0 -38 Td (2.1 Convergence and Stability) Tj',
    '/F2 10.5 Tf 0 -18 Td (Adaptive step solvers preserve geometric fidelity under tight compute budgets.) Tj',
    '/F1 12 Tf 0 -46 Td (3. Conclusion) Tj',
    '/F2 10.5 Tf 0 -18 Td (PDF bookmark navigation jumps accurately across sections and pages.) Tj',
    'ET',
  ].join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(page1Stream)} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    '7 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 8 0 R >>\nendobj\n',
    `8 0 obj\n<< /Length ${Buffer.byteLength(page2Stream)} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
    '9 0 obj\n<< /Type /Outlines /First 10 0 R /Last 14 0 R /Count 5 >>\nendobj\n',
    `10 0 obj\n<< /Title (${esc(sec1Title)}) /Parent 9 0 R /Next 12 0 R /First 11 0 R /Last 11 0 R /Count 1 /Dest [3 0 R /XYZ 64 700 null] >>\nendobj\n`,
    '11 0 obj\n<< /Title (1.1 Conditional Velocity Field) /Parent 10 0 R /Dest [3 0 R /XYZ 64 620 null] >>\nendobj\n',
    '12 0 obj\n<< /Title (2. Experiments and Ablation Studies) /Parent 9 0 R /Prev 10 0 R /Next 14 0 R /First 13 0 R /Last 13 0 R /Count 1 /Dest [7 0 R /XYZ 64 750 null] >>\nendobj\n',
    '13 0 obj\n<< /Title (2.1 Convergence and Stability) /Parent 12 0 R /Dest [7 0 R /XYZ 64 685 null] >>\nendobj\n',
    '14 0 obj\n<< /Title (3. Conclusion) /Parent 9 0 R /Prev 12 0 R /Dest [7 0 R /XYZ 64 620 null] >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function buildSynctexGz(mainTexRel, subTexRel) {
  const sp = bp => Math.round(bp * 65781.76);
  const text = [
    'SyncTeX Version:1',
    `Input:1:./${mainTexRel}`,
    ...(subTexRel ? [`Input:2:./${subTexRel}`] : []),
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `h1,6:${sp(64)},${sp(154)}:${sp(420)},${sp(13)},${sp(3)}`,
    `h1,7:${sp(64)},${sp(170)}:${sp(410)},${sp(13)},${sp(3)}`,
    `h1,8:${sp(64)},${sp(186)}:${sp(380)},${sp(13)},${sp(3)}`,
    ...(subTexRel ? [`h2,4:${sp(64)},${sp(210)}:${sp(420)},${sp(16)},${sp(3)}`] : []),
    '}',
  ].join('\n');
  return gzipSync(Buffer.from(text, 'utf8'));
}

const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-better-latex-preview-'));
await mkdir(path.join(workspaceDir, 'paper_flow', 'sections'), { recursive: true });
await mkdir(path.join(workspaceDir, 'paper_llm'), { recursive: true });
await mkdir(path.join(workspaceDir, '.vscode'), { recursive: true });

const mockCompilerScript = path.join(workspaceDir, 'mock-latexmk.mjs');
await writeFile(
  mockCompilerScript,
  `
import { writeFileSync } from 'node:fs';
const docBase = process.argv[2];
console.log('Building ' + docBase + '.tex ...');
writeFileSync(docBase + '.log', 'This is XeTeX\\nOutput written on ' + docBase + '.pdf (1 page).\\n');
writeFileSync(docBase + '.aux', '\\\\relax\\n');
`,
);

await writeFile(
  path.join(workspaceDir, '.vscode', 'settings.json'),
  JSON.stringify({
    'latex-workshop.latex.autoBuild.run': 'onSave',
    'latex-workshop.latex.tools': [
      {
        name: 'preview-xelatex',
        command: process.execPath,
        args: [mockCompilerScript, '%DOC%'],
      },
    ],
    'latex-workshop.latex.recipes': [
      {
        name: 'Preview XeLaTeX (Subfolder Safe)',
        tools: ['preview-xelatex'],
      },
    ],
  }, null, 2),
);

await writeFile(
  path.join(workspaceDir, 'paper_flow', 'main.tex'),
  [
    '% !TeX program = xelatex',
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath,amssymb}',
    '\\begin{document}',
    '\\section{Flow Matching Introduction}',
    'Continuous-time generative transport \\cite{vaswani2017,he2016}.',
    'Transport maps optimize continuous trajectories across latent spaces.',
    'Hold Ctrl+Click on PDF or click SyncTeX to highlight the entire paragraph.',
    '\\[',
    '  \\frac{d}{dt} \\psi_t(x) = v_t(\\psi_t(x))',
    '\\]',
    '\\input{sections/method}',
    '\\section{Flow Experiments}',
    '\\bibliographystyle{plain}',
    '\\bibliography{refs_flow}',
    '\\end{document}',
  ].join('\n'),
);

await writeFile(
  path.join(workspaceDir, 'paper_flow', 'sections', 'method.tex'),
  [
    '% !TEX root = ../main.tex',
    '\\subsection{Conditional Velocity Objective}',
    '\\begin{equation}',
    '  \\mathcal{L}_{\\text{CFM}}(\\theta) = \\mathbb{E}_{t,x} \\| v_\\theta(x_t, t) - u_t(x_t) \\|_2^2',
    '  \\label{eq:cfm}',
    '\\end{equation}',
  ].join('\n'),
);

await writeFile(
  path.join(workspaceDir, 'paper_flow', 'refs_flow.bib'),
  [
    '@inproceedings{vaswani2017, author={Vaswani et al.}, title={Attention Is All You Need}, year={2017}}',
    '@inproceedings{he2016, author={He et al.}, title={Deep Residual Learning}, year={2016}}',
  ].join('\n'),
);

await writeFile(
  path.join(workspaceDir, 'paper_flow', 'main.pdf'),
  buildAcademicPdf(
    'Paper A: Variational Flow Matching on Manifolds',
    'Subfolder: paper_flow/main.pdf',
    '1. Flow Matching Introduction',
    'Transport maps optimize continuous trajectories across latent spaces.',
  ),
);
await writeFile(path.join(workspaceDir, 'paper_flow', 'main.synctex.gz'), buildSynctexGz('main.tex', 'sections/method.tex'));

await writeFile(
  path.join(workspaceDir, 'paper_llm', 'survey.tex'),
  [
    '% !TeX program = pdflatex',
    '\\documentclass[11pt]{article}',
    '\\begin{document}',
    '\\section{LLM Reasoning Overview}',
    'Scaling test-time compute \\cite{brown2020} improves mathematical reasoning.',
    '\\subsection{Chain-of-Thought Verification}',
    'Reward models verify intermediate steps $\\pi_\\theta(y \\mid x)$.',
    '\\bibliography{refs_llm}',
    '\\end{document}',
  ].join('\n'),
);

await writeFile(
  path.join(workspaceDir, 'paper_llm', 'refs_llm.bib'),
  '@inproceedings{brown2020, author={Brown, Tom et al.}, title={Language Models are Few-Shot Learners}, year={2020}}\n',
);

await writeFile(
  path.join(workspaceDir, 'paper_llm', 'survey.pdf'),
  buildAcademicPdf(
    'Paper B: Test-Time Scaling in Large Language Models',
    'Subfolder: paper_llm/survey.pdf',
    '1. LLM Reasoning Overview',
    'Switched dynamically via Split PDF Target selector in @local/dsh-better-latex v0.4.0!',
  ),
);
await writeFile(path.join(workspaceDir, 'paper_llm', 'survey.synctex.gz'), buildSynctexGz('survey.tex'));

const harnessBuild = await build({
  absWorkingDir: pkgRoot,
  stdin: {
    loader: 'tsx',
    resolveDir: pkgRoot,
    contents: `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import zh from './locale/zh.json';
import en from './locale/en.json';

const MODULES: Record<string, any> = {
  'react': React,
  'react/jsx-runtime': ReactJSXRuntime,
  'react-dom': ReactDOM,
};

let pluginFactory: any = null;
(window as any).__ModuleLoader__ = {
  load(spec: any) {
    pluginFactory = spec.factory;
  }
};

async function boot() {
  await new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/client.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Failed to load /client.js'));
    document.head.appendChild(s);
  });

  const pluginExports = pluginFactory((id: string) => MODULES[id]);
  createRoot(document.getElementById('app')!).render(<PreviewShell plugin={pluginExports} />);
}

function PreviewShell({ plugin }: { plugin: any }) {
  const [lang, setLang] = useState<'zh' | 'en'>('zh');
  const [darkTheme, setDarkTheme] = useState(false);
  const [narrowSim, setNarrowSim] = useState(false);
  const [poppedOutLog, setPoppedOutLog] = useState<string>('');
  const [chatDraft, setChatDraft] = useState('');
  const [reg, setReg] = useState<any>(null);

  useEffect(() => {
    document.body.toggleAttribute('data-ds-dark-theme', darkTheme);
    document.documentElement.style.colorScheme = darkTheme ? 'dark' : 'light';
  }, [darkTheme]);

  useEffect(() => {
    (window as any).__dshLatexPreviewComposerHook__ = (text: string) => {
      setChatDraft(prev => prev ? prev + '\\n\\n' + text : text);
    };
  }, []);

  useEffect(() => {
    const captured: any = { tab: null };
    const betterSidebar = {
      version: '0.33.0',
      hostRouteUrl: (p: string) => new URL('/' + p.replace(/^\\/+/, ''), window.location.origin).href,
      openFile: (_scope: any, targetPath: string) => {
        setPoppedOutLog('Popped out to standalone Better Sidebar file tab: ' + targetPath);
      },
      openTab: (seed: any) => {
        if (seed?.path) setPoppedOutLog('Popped out to standalone split tab: ' + seed.path);
      },
      registerTab: (d: any) => { captured.tab = d; return () => {}; },
      registerFileViewer: () => () => {},
      registerTabAction: () => () => {},
      registerFileAction: () => () => {},
      registerFileIcon: () => () => {},
    };

    const dicts: any = { zh: zh.ui, en: en.ui };
    const scope = {
      betterSidebar,
      locale: {
        register: () => () => {},
        bind: () => (k: string) => dicts[lang]?.[k] ?? k,
      },
      effect: (fn: any) => fn(),
      inject: (_d: any, cb: any) => cb(scope),
    };
    plugin.apply(scope);
    setReg({ ...captured, betterSidebar, scope });
  }, [lang, plugin]);

  if (!reg?.tab) return <div style={{ padding: 24, color: '#71717a' }}>Booting Single-Tab DSH Host...</div>;

  const SingleTabWorkbenchComp = reg.tab.component;
  const sessionScope = { sessionId: 'preview-session' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw', overflow: 'hidden', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'Inter, system-ui, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 12px', background: 'var(--dsw-alias-bg-layer-2)', borderBottom: '1px solid var(--dsw-alias-border-l2)', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12, fontWeight: 600, padding: '3px 9px', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)' }}>
            @local/dsh-better-latex · {reg.tab.title()} (v0.4.0)
          </span>
          {poppedOutLog && <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-state-success-primary)' }}>{poppedOutLog}</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            onClick={() => setDarkTheme(v => !v)}
            style={{ background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 5, padding: '3px 9px', fontSize: 11.5, cursor: 'pointer' }}
          >
            {darkTheme ? '切换浅色主题' : '切换深色主题'}
          </button>
          <button
            onClick={() => setNarrowSim(v => !v)}
            style={{ background: narrowSim ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-bg-layer-1)', color: narrowSim ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 5, padding: '3px 9px', fontSize: 11.5, cursor: 'pointer' }}
          >
            {narrowSim ? '切换宽屏 (100%)' : '模拟窄侧栏 (520px)'}
          </button>
          <button
            onClick={() => setLang(l => l === 'zh' ? 'en' : 'zh')}
            style={{ background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 5, padding: '3px 8px', fontSize: 11.5, cursor: 'pointer' }}
          >
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, display: 'flex', justifyContent: narrowSim ? 'flex-end' : 'stretch', overflow: 'hidden' }}>
        <div style={{ width: narrowSim ? '520px' : '100%', height: '100%', borderLeft: narrowSim ? '1px solid var(--dsw-alias-border-l2)' : 'none', minHeight: 0, minWidth: 0 }}>
          <SingleTabWorkbenchComp scope={sessionScope} ctx={reg.scope} visible={true} />
        </div>
      </div>

      {chatDraft && (
        <div style={{ borderTop: '1px solid var(--dsw-alias-border-l2)', padding: '6px 12px', background: 'var(--dsw-alias-bg-layer-2)', display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 11, fontWeight: 600, flexShrink: 0 }}>DSH Chat Composer:</span>
          <span style={{ fontSize: 11.5, fontFamily: 'ui-monospace, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{chatDraft}</span>
          <button onClick={() => setChatDraft('')} style={{ background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4, padding: '2px 7px', fontSize: 11, cursor: 'pointer' }}>Clear</button>
        </div>
      )}
    </div>
  );
}

void boot();
`,
  },
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  jsx: 'automatic',
});

const harnessJs = harnessBuild.outputFiles[0].text;
const routesList = [];
const hostCtx = {
  sessions: {
    get: () => ({ cwd: workspaceDir }),
  },
  connection: {
    admit: () => ({ peer: {} }),
  },
  webServer: {
    register: (spec) => {
      routesList.push(spec);
      return () => {
        const i = routesList.indexOf(spec);
        if (i >= 0) routesList.splice(i, 1);
      };
    },
  },
  effect: fn => fn(),
  inject: (_deps, cb) => cb(hostCtx),
};

applyHost(hostCtx, { showBadBoxes: true, allowCustomTools: true });

function matchDshRoute(pathname) {
  for (const r of routesList) {
    if (r.kind === 'exact' && pathname === r.path) return r;
  }
  let best;
  for (const r of routesList) {
    if (r.kind !== 'prefix') continue;
    if (pathname !== r.path && !pathname.startsWith(`${r.path}/`)) continue;
    if (!best || r.path.length > best.path.length) best = r;
  }
  return best;
}

const htmlPage = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>@local/dsh-better-latex v0.4.0 · Studio Preview</title>
  <style>
    :root {
      --dsw-alias-bg-base: #ffffff;
      --dsw-alias-bg-layer-1: #ffffff;
      --dsw-alias-bg-layer-2: #fafafa;
      --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
      --dsw-alias-label-primary: #18181b;
      --dsw-alias-label-secondary: #71717a;
      --dsw-alias-brand-primary: #3b82f6;
      --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.05);
      --dsw-alias-state-success-primary: #16a34a;
      --dsw-alias-state-warn-primary: #d97706;
      --dsw-alias-state-error-primary: #dc2626;
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: #111319;
      --dsw-alias-bg-layer-1: #14161d;
      --dsw-alias-bg-layer-2: #1a1d27;
      --dsw-alias-border-l2: rgba(148, 163, 184, 0.18);
      --dsw-alias-label-primary: #e4e4e7;
      --dsw-alias-label-secondary: #a1a1aa;
      --dsw-alias-brand-primary: #60a5fa;
      --dsw-alias-interactive-bg-hover: rgba(226, 232, 240, 0.09);
      --dsw-alias-state-success-primary: #22c55e;
      --dsw-alias-state-warn-primary: #f59e0b;
      --dsw-alias-state-error-primary: #f43f5e;
    }
    html,body,#app{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--dsw-alias-bg-base);}
  </style>
</head>
<body>
  <div id="app"></div>
  <script>${harnessJs}</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlPage);
    return;
  }
  if (u.pathname === '/client.js') {
    const bytes = await readFile(path.join(pkgRoot, 'lib', 'client.js'));
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(bytes);
    return;
  }
  if (u.pathname === '/preview/read') {
    const raw = u.searchParams.get('path') || 'paper_flow/main.tex';
    const full = path.isAbsolute(raw) ? raw : path.resolve(workspaceDir, raw);
    const relPath = path.relative(workspaceDir, full).replaceAll('\\', '/');
    try {
      const content = await readFile(full, 'utf8');
      const st = await stat(full);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, content, mtimeMs: st.mtimeMs, relPath }));
    } catch (e) {
      res.writeHead(404).end(JSON.stringify({ ok: false, error: String(e) }));
    }
    return;
  }

  const matched = matchDshRoute(u.pathname);
  if (matched) return matched.handler(req, res);
  res.writeHead(404).end('Not Found');
});

const shutdown = async () => {
  server.close();
  await rm(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[@local/dsh-better-latex] v0.4.0 Studio Preview listening on http://127.0.0.1:${PORT}`);
});
