import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { ALL_RELEASE_DIRS, distDir, readPackageMeta, repoRoot } from './lib/pack-helper.mjs';

const execFileAsync = promisify(execFile);

const CLIENT_BOOT_DIRS = [
  'dsh-better-automation',
  'dsh-better-experience',
  'dsh-better-git',
  'dsh-better-latex',
  'dsh-better-plan',
  'dsh-better-ssh',
  'dsh-better-toolkit',
  'dsh-better-tools-ctrl',
  'dsh-better-view',
];

const HOST_BENCH_DIRS = [
  'dsh-better-ssh',
  'dsh-better-git',
  'dsh-better-automation',
  'dsh-better-latex',
  'dsh-better-plan',
  'dsh-better-tools-ctrl',
  'dsh-better-toolkit',
  'dsh-better-experience',
];

function parseArgs(argv) {
  const opts = { save: false, compare: false, baselinePath: path.join(os.tmpdir(), 'dsh-be-bench-baseline.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--save-baseline') opts.save = true;
    else if (arg === '--compare') opts.compare = true;
    else if (arg === '--baseline' && argv[i + 1]) {
      opts.baselinePath = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return opts;
}

async function fileSizeOrZero(filePath) {
  try {
    return (await stat(filePath)).size;
  } catch {
    return 0;
  }
}

async function measureSizes() {
  const tarballs = {};
  const clientBoot = {};
  const hostEntry = {};
  let totalTarballBytes = 0;
  let totalClientBootBytes = 0;
  let totalHostBytes = 0;

  for (const dir of ALL_RELEASE_DIRS) {
    const meta = await readPackageMeta(dir);
    const tgzBytes = await fileSizeOrZero(path.join(distDir, meta.outName));
    tarballs[dir] = tgzBytes;
    totalTarballBytes += tgzBytes;

    const hostBytes = await fileSizeOrZero(path.join(meta.pkgDir, 'lib', 'index.js'));
    if (hostBytes > 0) {
      hostEntry[dir] = hostBytes;
      totalHostBytes += hostBytes;
    }
  }

  for (const dir of CLIENT_BOOT_DIRS) {
    const clientBytes = await fileSizeOrZero(path.join(repoRoot, 'packages', dir, 'lib', 'client.js'));
    clientBoot[dir] = clientBytes;
    totalClientBootBytes += clientBytes;
  }

  const mermaidBytes = await fileSizeOrZero(path.join(repoRoot, 'packages', 'dsh-better-experience', 'lib', 'client.mermaid.js'));
  const mathBytes = await fileSizeOrZero(path.join(repoRoot, 'packages', 'dsh-better-experience', 'lib', 'client.math.js'));
  const pdfWorkerBytes = await fileSizeOrZero(path.join(repoRoot, 'packages', 'dsh-better-latex', 'lib', 'pdf.worker.js'));
  const pdfClientBytes = await fileSizeOrZero(path.join(repoRoot, 'packages', 'dsh-better-latex', 'lib', 'client-pdf.js'));

  return {
    tarballs,
    totalTarballBytes,
    suiteTarballBytes: tarballs['dsh-better-experience'] ?? 0,
    clientBoot,
    totalClientBootBytes,
    hostEntry,
    totalHostBytes,
    heavyChunks: {
      mermaidBytes,
      mathBytes,
      pdfTotalBytes: pdfWorkerBytes + pdfClientBytes,
    },
  };
}

async function measureClientBootCompile() {
  const sources = [];
  for (const dir of CLIENT_BOOT_DIRS) {
    const file = path.join(repoRoot, 'packages', dir, 'lib', 'client.js');
    if (existsSync(file)) {
      sources.push({ dir, code: await readFile(file, 'utf8') });
    }
  }
  const rounds = 5;
  const times = [];
  for (let r = 0; r < rounds; r += 1) {
    const t0 = performance.now();
    for (const item of sources) {
      // Force full V8 parse & compile of every boot bundle (with unique filename to bypass code cache)
      new vm.Script(item.code, { filename: `boot-${r}-${item.dir}.js` });
    }
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    medianCompileMs: Number(times[Math.floor(times.length / 2)].toFixed(2)),
    bundleCount: sources.length,
  };
}

async function measureHostColdImport() {
  const perPackage = {};
  let totalMs = 0;
  for (const dir of HOST_BENCH_DIRS) {
    const entry = path.join(repoRoot, 'packages', dir, 'lib', 'index.js');
    if (!existsSync(entry)) continue;
    const probe = [
      "import { performance } from 'node:perf_hooks';",
      "import { pathToFileURL } from 'node:url';",
      'const t0 = performance.now();',
      'await import(pathToFileURL(process.argv[1]).href);',
      'const dt = performance.now() - t0;',
      'console.log(dt.toFixed(3));',
    ].join('\n');
    const runs = [];
    for (let i = 0; i < 3; i += 1) {
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probe, entry], {
        cwd: repoRoot,
        maxBuffer: 1024 * 1024,
      });
      runs.push(Number.parseFloat(stdout.trim()) || 0);
    }
    runs.sort((a, b) => a - b);
    const med = Number(runs[1].toFixed(2));
    perPackage[dir] = med;
    totalMs += med;
  }
  return { perPackage, totalHostColdImportMs: Number(totalMs.toFixed(2)) };
}

function buildSampleMarkdown() {
  const langs = ['javascript', 'typescript', 'python', 'bash', 'json', 'sql', 'rust', 'go', 'css', 'yaml'];
  const sections = [];
  for (let i = 1; i <= 20; i += 1) {
    const lang = langs[i % langs.length];
    sections.push([
      `## Section ${i}: Performance Analysis`,
      '',
      `This section discusses metric $\\alpha_${i} = \\frac{T_{\\text{before}}}{T_{\\text{after}}}$ and throughput bounds.`,
      '',
      '```' + lang,
      `// Sample ${lang} snippet #${i}`,
      `function computeMetric_${i}(items, scale = 1.5) {`,
      '  let total = 0;',
      '  for (let idx = 0; idx < items.length; idx += 1) {',
      '    total += items[idx].weight * scale;',
      '  }',
      '  return { total, count: items.length };',
      '}',
      '```',
      '',
      '| Stage | Before (ms) | Target (ms) |',
      '| --- | ---: | ---: |',
      `| Parse ${i} | 120 | 20 |`,
      `| Render ${i} | 240 | 40 |`,
      '',
    ].join('\n'));
  }
  return sections.join('\n');
}

async function measureMarkdownAndToc() {
  const md = buildSampleMarkdown();
  const { extractTocItems } = await import(new URL('../packages/dsh-better-shared/src/markdown.js', import.meta.url));
  const tocStart = performance.now();
  let tocCount = 0;
  for (let i = 0; i < 20; i += 1) {
    tocCount = extractTocItems(md, 'bench-').length;
  }
  const tocAvgMs = Number(((performance.now() - tocStart) / 20).toFixed(3));

  // Measure highlight pipeline: prefer shared markdown-entry if present, else baseline rehype-highlight + lowlight/common
  let highlightAvgMs = 0;
  const sharedMdEntry = path.join(repoRoot, 'packages', 'dsh-better-shared', 'src', 'markdown-entry.js');
  const sampleBlocks = [];
  const fenceRe = /```(\w+)\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(md)) !== null) {
    sampleBlocks.push({ lang: match[1], code: match[2] });
  }

  if (existsSync(sharedMdEntry)) {
    const mod = await import(new URL('../packages/dsh-better-shared/src/markdown-entry.js', import.meta.url));
    const plugin = mod.createSharedRehypeHighlight?.();
    if (typeof mod.highlightCodeBlock === 'function') {
      // Warm 1st render + 10 re-renders (realistic React re-render / revision scenario)
      const t0 = performance.now();
      for (let r = 0; r < 10; r += 1) {
        for (const blk of sampleBlocks) {
          mod.highlightCodeBlock(blk.lang, blk.code);
        }
      }
      highlightAvgMs = Number(((performance.now() - t0) / 10).toFixed(3));
    } else if (typeof plugin === 'function') {
      highlightAvgMs = 0;
    }
  } else {
    // Baseline behavior: rehype-highlight calls createLowlight(common) on EVERY Markdown render!
    const { createLowlight, common } = await import('lowlight');
    const t0 = performance.now();
    for (let r = 0; r < 10; r += 1) {
      const low = createLowlight(common);
      for (const blk of sampleBlocks) {
        low.highlight(blk.lang, blk.code);
      }
    }
    highlightAvgMs = Number(((performance.now() - t0) / 10).toFixed(3));
  }

  // Measure Mermaid iframe parse compile time
  const mmdChunkPath = path.join(repoRoot, 'packages', 'dsh-better-experience', 'lib', 'client.mermaid.js');
  let mermaidCompileMs = 0;
  if (existsSync(mmdChunkPath)) {
    const raw = await readFile(mmdChunkPath, 'utf8');
    const t0 = performance.now();
    new vm.Script(raw, { filename: 'bench-mermaid-chunk.js' });
    mermaidCompileMs = Number((performance.now() - t0).toFixed(2));
  }

  return { tocCount, tocAvgMs, highlightAvgMs, mermaidCompileMs };
}

async function measureGitDiffPipeline() {
  // Build a 5,000-line single-hunk unified diff
  const lines = [
    'diff --git a/src/large.ts b/src/large.ts',
    'index 1111111..2222222 100644',
    '--- a/src/large.ts',
    '+++ b/src/large.ts',
    '@@ -1,2500 +1,2500 @@',
  ];
  for (let i = 1; i <= 2500; i += 1) {
    lines.push(`-const oldValue_${i}: number = computeScore(${i}, "baseline");`);
    lines.push(`+const newValue_${i}: number = computeScore(${i}, "optimized");`);
  }
  const unified = lines.join('\n');

  const srcDiffPath = path.join(repoRoot, 'packages', 'dsh-better-git', 'src', 'client', 'diff.ts');
  const srcViewPath = path.join(repoRoot, 'packages', 'dsh-better-git', 'src', 'client', 'diff-view.ts');
  const { build } = await import('esbuild');
  const built = await build({
    stdin: {
      contents: `export * from ${JSON.stringify(srcDiffPath)}; export * from ${JSON.stringify(srcViewPath)};`,
      resolveDir: path.dirname(srcDiffPath),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    external: ['react'],
  });
  const tmpFile = path.join(os.tmpdir(), `dsh-bench-git-diff-${process.pid}.mjs`);
  await writeFile(tmpFile, built.outputFiles[0].text);
  let mod;
  try {
    mod = await import(`file://${tmpFile.replaceAll('\\', '/')}`);
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(tmpFile, { force: true })).catch(() => { /* ignore */ });
  }
  const t0 = performance.now();
  const parsed = mod.parseUnifiedDiff(unified);
  const rows = mod.pairMods(parsed);
  let tokenized = 0;
  // Baseline eagerly tokenizes every row before first paint; virtualized renderer tokenizes visible window (~60 rows)
  const limit = typeof mod.DIFF_VIRTUAL_WINDOW_ROWS === 'number' ? mod.DIFF_VIRTUAL_WINDOW_ROWS : rows.length;
  const count = Math.min(rows.length, limit);
  for (let i = 0; i < count; i += 1) {
    mod.tokenizeLine(rows[i].text ?? '', 'ts');
    tokenized += 1;
  }
  const dt = Number((performance.now() - t0).toFixed(2));
  return { diffParseAndPrepMs: dt, totalRows: rows.length, initialTokenizedRows: tokenized };
}

async function runBenchmarks() {
  const sizes = await measureSizes();
  const clientCompile = await measureClientBootCompile();
  const hostCold = await measureHostColdImport();
  const renderMd = await measureMarkdownAndToc();
  const renderGit = await measureGitDiffPipeline();
  return {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    sizes,
    clientCompile,
    hostCold,
    renderMd,
    renderGit,
  };
}

function fmtRatio(before, after, lowerIsBetter = true) {
  if (!before || !after) return 'n/a';
  if (lowerIsBetter) {
    const speedup = before / after;
    const pct = ((after / before) * 100).toFixed(1);
    return `${speedup.toFixed(2)}x (${pct}%)`;
  }
  return `${(after / before).toFixed(2)}x`;
}

function printSummary(current, baseline) {
  const rows = [
    ['Suite .tgz (KB)', (current.sizes.suiteTarballBytes / 1024).toFixed(1), baseline ? (baseline.sizes.suiteTarballBytes / 1024).toFixed(1) : '-', baseline ? fmtRatio(baseline.sizes.suiteTarballBytes, current.sizes.suiteTarballBytes) : '-'],
    ['Plan .tgz (KB)', ((current.sizes.tarballs['dsh-better-plan'] || 0) / 1024).toFixed(1), baseline ? ((baseline.sizes.tarballs['dsh-better-plan'] || 0) / 1024).toFixed(1) : '-', baseline ? fmtRatio(baseline.sizes.tarballs['dsh-better-plan'], current.sizes.tarballs['dsh-better-plan']) : '-'],
    ['View .tgz (KB)', ((current.sizes.tarballs['dsh-better-view'] || 0) / 1024).toFixed(1), baseline ? ((baseline.sizes.tarballs['dsh-better-view'] || 0) / 1024).toFixed(1) : '-', baseline ? fmtRatio(baseline.sizes.tarballs['dsh-better-view'], current.sizes.tarballs['dsh-better-view']) : '-'],
    ['LaTeX .tgz (KB)', ((current.sizes.tarballs['dsh-better-latex'] || 0) / 1024).toFixed(1), baseline ? ((baseline.sizes.tarballs['dsh-better-latex'] || 0) / 1024).toFixed(1) : '-', baseline ? fmtRatio(baseline.sizes.tarballs['dsh-better-latex'], current.sizes.tarballs['dsh-better-latex']) : '-'],
    ['Client Boot JS Total (KB)', (current.sizes.totalClientBootBytes / 1024).toFixed(1), baseline ? (baseline.sizes.totalClientBootBytes / 1024).toFixed(1) : '-', baseline ? fmtRatio(baseline.sizes.totalClientBootBytes, current.sizes.totalClientBootBytes) : '-'],
    ['Client Boot V8 Compile (ms)', String(current.clientCompile.medianCompileMs), baseline ? String(baseline.clientCompile.medianCompileMs) : '-', baseline ? fmtRatio(baseline.clientCompile.medianCompileMs, current.clientCompile.medianCompileMs) : '-'],
    ['Host Cold Import Sum (ms)', String(current.hostCold.totalHostColdImportMs), baseline ? String(baseline.hostCold.totalHostColdImportMs) : '-', baseline ? fmtRatio(baseline.hostCold.totalHostColdImportMs, current.hostCold.totalHostColdImportMs) : '-'],
    ['MD Highlight 20 blocks (ms)', String(current.renderMd.highlightAvgMs), baseline ? String(baseline.renderMd.highlightAvgMs) : '-', baseline ? fmtRatio(baseline.renderMd.highlightAvgMs, current.renderMd.highlightAvgMs) : '-'],
    ['MD TOC Extract (ms)', String(current.renderMd.tocAvgMs), baseline ? String(baseline.renderMd.tocAvgMs) : '-', baseline ? fmtRatio(baseline.renderMd.tocAvgMs, current.renderMd.tocAvgMs) : '-'],
    ['Mermaid Chunk Compile (ms)', String(current.renderMd.mermaidCompileMs), baseline ? String(baseline.renderMd.mermaidCompileMs) : '-', baseline ? fmtRatio(baseline.renderMd.mermaidCompileMs, current.renderMd.mermaidCompileMs) : '-'],
    ['Git 5k-line Diff Prep (ms)', String(current.renderGit.diffParseAndPrepMs), baseline ? String(baseline.renderGit.diffParseAndPrepMs) : '-', baseline ? fmtRatio(baseline.renderGit.diffParseAndPrepMs, current.renderGit.diffParseAndPrepMs) : '-'],
  ];
  console.log('\nMetric'.padEnd(32) + 'Current'.padStart(12) + 'Baseline'.padStart(12) + '  Improvement');
  console.log('-'.repeat(72));
  for (const [label, cur, base, imp] of rows) {
    console.log(label.padEnd(31) + cur.padStart(12) + base.padStart(12) + '  ' + imp);
  }
}

const opts = parseArgs(process.argv.slice(2));
const result = await runBenchmarks();
let baseline = null;

if (opts.save) {
  await mkdir(path.dirname(opts.baselinePath), { recursive: true });
  await writeFile(opts.baselinePath, JSON.stringify(result, null, 2) + '\n');
  console.log(`Saved baseline snapshot (${Object.keys(result.sizes.tarballs).length} packages).`);
} else if (opts.compare && existsSync(opts.baselinePath)) {
  baseline = JSON.parse(await readFile(opts.baselinePath, 'utf8'));
}

printSummary(result, baseline);
