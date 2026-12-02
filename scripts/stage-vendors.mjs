import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { SUBPACKAGE_DIRS, distDir, packWorkspacePackage, repoRoot } from './lib/pack-helper.mjs';

const execFileAsync = promisify(execFile);
const suiteDir = path.join(repoRoot, 'packages', 'dsh-better-experience');
const suiteNodeModules = path.join(suiteDir, 'node_modules');

// Only the 3 external npm registry plugins — all @local/* hosts are now self-bundled!
const NPM_DEPENDENCIES = {
  'dsh-better-sidebar': '^0.33.0',
  'dsh-capability-panel': '^1.4.2',
  'dsh-context': '^0.87.2',
};

async function extractTarballIntoBundledModule(tgzPath, pkgName) {
  const targetDir = path.join(suiteNodeModules, ...pkgName.split('/'));
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(targetDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', targetDir]);
}

function jsExpr(expr) {
  const scalar = new YAML.Scalar(expr);
  scalar.tag = '!!js';
  scalar.type = YAML.Scalar.QUOTE_DOUBLE;
  return scalar;
}

function guardForModule(pkgName, expId, legacyNames = []) {
  const names = [pkgName, ...legacyNames];
  const nameMatch = names.length === 1
    ? `e.options.name === '${pkgName}'`
    : `[${names.map(n => `'${n}'`).join(', ')}].includes(e.options.name)`;
  return jsExpr(
    `(() => { const list = [...ctx.loader.entries()]; const idx = list.findIndex((e) => e.options.id === '${expId}'); return (idx === -1 ? list : list.slice(0, idx)).some((e) => ${nameMatch} && e.options.disabled !== true); })()`,
  );
}

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await rm(suiteNodeModules, { recursive: true, force: true });
await mkdir(suiteNodeModules, { recursive: true });

// Pack all 10 standalone tarballs once in parallel straight into dist/, then extract into suite/node_modules!
const packedResults = await Promise.all(
  SUBPACKAGE_DIRS.map(async (dirName) => {
    const pkgDir = path.join(repoRoot, 'packages', dirName);
    const packed = await packWorkspacePackage(pkgDir, distDir);
    await extractTarballIntoBundledModule(packed.tgzPath, packed.pkgName);
    return packed;
  }),
);

const bundledVersions = {};
for (const item of packedResults) {
  bundledVersions[item.pkgName] = item.version;
}
const bundledNames = Object.keys(bundledVersions);

const suitePkgPath = path.join(suiteDir, 'package.json');
const suitePkg = JSON.parse(await readFile(suitePkgPath, 'utf8'));
suitePkg.dependencies = {
  ...NPM_DEPENDENCIES,
  ...bundledVersions,
};
suitePkg.bundledDependencies = bundledNames;
await writeFile(suitePkgPath, JSON.stringify(suitePkg, null, 2) + '\n');

const presetPatchPath = path.join(repoRoot, 'packages', 'dsh-better-presets', 'cordis.patch.yml');
const presetPatchRaw = await readFile(presetPatchPath, 'utf8');
const presetDoc = YAML.parseDocument(presetPatchRaw);
const presetInsertSeq = presetDoc.contents?.items?.[0]?.get?.('insert', true)?.items?.[0];
if (!presetInsertSeq) {
  throw new Error('Failed to extract collaboration-prompt row from packages/dsh-better-presets/cordis.patch.yml');
}
const presetConfigNode = presetInsertSeq.get('config', true);

const outDoc = new YAML.Document([
  {
    insert: [
      {
        id: 'exp-better-sidebar',
        name: 'dsh-better-sidebar',
        disabled: guardForModule('dsh-better-sidebar', 'exp-better-sidebar'),
      },
      {
        id: 'exp-better-grill',
        name: '@local/dsh-better-grill',
        disabled: guardForModule('@local/dsh-better-grill', 'exp-better-grill', ['@local/dsh-grill-me']),
      },
      {
        id: 'exp-better-toolkit',
        name: '@local/dsh-better-toolkit',
        disabled: guardForModule('@local/dsh-better-toolkit', 'exp-better-toolkit', ['@local/dsh-agent-toolkit']),
      },
      {
        id: 'exp-better-automation',
        name: '@local/dsh-better-automation',
        disabled: guardForModule('@local/dsh-better-automation', 'exp-better-automation', ['@local/dsh-better-debate', '@local/dsh-agents-debate']),
      },
      {
        id: 'exp-better-view',
        name: '@local/dsh-better-view',
        disabled: guardForModule('@local/dsh-better-view', 'exp-better-view'),
      },
      {
        id: 'exp-better-latex',
        name: '@local/dsh-better-latex',
        disabled: guardForModule('@local/dsh-better-latex', 'exp-better-latex', ['dsh-better-latex']),
      },
      {
        id: 'exp-better-plan',
        name: '@local/dsh-better-plan',
        disabled: guardForModule('@local/dsh-better-plan', 'exp-better-plan'),
      },
      {
        id: 'exp-better-ssh',
        name: '@local/dsh-better-ssh',
        disabled: guardForModule('@local/dsh-better-ssh', 'exp-better-ssh'),
      },
      {
        id: 'exp-better-git',
        name: '@local/dsh-better-git',
        disabled: guardForModule('@local/dsh-better-git', 'exp-better-git', ['@local/dsh-git-scm']),
        config: { maxDiffBytes: 262144 },
      },
      {
        id: 'exp-capability-panel',
        name: 'dsh-capability-panel',
        disabled: guardForModule('dsh-capability-panel', 'exp-capability-panel'),
      },
      {
        id: 'exp-context',
        name: 'dsh-context',
        disabled: guardForModule('dsh-context', 'exp-context'),
      },
      {
        id: 'exp-better-notice',
        name: '@local/dsh-better-notice',
        disabled: guardForModule('@local/dsh-better-notice', 'exp-better-notice', ['dsh-notice']),
      },
      {
        id: 'exp-preset-collaboration-prompt',
        name: '@deepseek-ai/dsh-agent-preset',
        disabled: jsExpr(
          "(() => { const list = [...ctx.loader.entries()]; const idx = list.findIndex((e) => e.options.id === 'exp-preset-collaboration-prompt'); return (idx === -1 ? list : list.slice(0, idx)).some((e) => e.options.disabled !== true && (e.options.id === 'preset-collaboration-prompt' || e.options.id === 'better-presets' || (e.options.name === '@deepseek-ai/dsh-agent-preset' && e.options.config?.id === 'collaboration-prompt'))); })()",
        ),
        config: presetConfigNode,
      },
      {
        id: 'better-experience-suite',
        name: '@local/dsh-better-experience',
        disabled: guardForModule('@local/dsh-better-experience', 'better-experience-suite'),
      },
    ],
  },
]);

outDoc.commentBefore = [
  ` @local/dsh-better-experience aggregate bundle patch (v${suitePkg.version})`,
  ' Mounts all 13 included experience modules plus the suite status overview & composer hub,',
  ' with automatic double-mount guards when any module (current or legacy ID) is already active standalone.',
].join('\n');

await writeFile(path.join(suiteDir, 'cordis.patch.yml'), outDoc.toString({ lineWidth: 0 }));
