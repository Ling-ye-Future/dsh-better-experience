import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suiteDir = path.join(repoRoot, 'packages', 'dsh-better-experience');
const suiteNodeModules = path.join(suiteDir, 'node_modules');

// 3 npm registry plugins + transitive npm runtime dependencies needed by bundled @local/dsh-better-ssh & @local/dsh-git-scm
const NPM_DEPENDENCIES = {
  'dsh-better-sidebar': '^0.33.0',
  'dsh-capability-panel': '^1.4.2',
  'dsh-context': '^0.87.2',
  'mdast-util-from-markdown': '^2.1.0',
  'mdast-util-gfm': '^3.1.0',
  'mdast-util-to-markdown': '^2.2.3',
  'micromark-extension-gfm': '^3.0.0',
  'parse5': '^8.1.1',
  'saxes': '^6.0.0',
  'yauzl': '^3.4.0',
};

const PREBUILT_TARBALLS = [
  {
    pkgName: '@local/dsh-better-plan',
    sourceTgz: 'C:/workspace/tools/dsh-better-plan/dist/dsh-better-plan-0.1.14.tgz',
  },
  {
    pkgName: '@local/dsh-better-ssh',
    sourceTgz: 'C:/workspace/tools/dsh-better-ssh/local-dsh-better-ssh-0.6.3.tgz',
  },
];

const PACK_DIRECTORIES = [
  { pkgName: '@local/dsh-git-scm', sourceDir: 'C:/workspace/tools/dsh-git' },
  { pkgName: 'dsh-notice', sourceDir: 'C:/workspace/tools/dsh-notice' },
  { pkgName: 'dsh-preset-collaboration-prompt', sourceDir: 'C:/workspace/tools/presets' },
  { pkgName: '@local/dsh-grill-me', sourceDir: path.join(repoRoot, 'packages', 'dsh-grill-me') },
  { pkgName: '@local/dsh-better-view', sourceDir: path.join(repoRoot, 'packages', 'dsh-better-view') },
  { pkgName: '@local/dsh-agent-toolkit', sourceDir: path.join(repoRoot, 'packages', 'dsh-agent-toolkit') },
  { pkgName: '@local/dsh-agents-debate', sourceDir: path.join(repoRoot, 'packages', 'dsh-agents-debate') },
];

async function runNpmPackReadOnly(sourceDir, destinationDir) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const packArgs = ['pack', '--json', '--ignore-scripts', '--pack-destination', path.resolve(destinationDir)];
  const { stdout } = existsSync(npmCli)
    ? await execFileAsync(process.execPath, [npmCli, ...packArgs], {
      cwd: path.resolve(sourceDir),
      maxBuffer: 10 * 1024 * 1024,
    })
    : await execFileAsync(
      'cmd.exe',
      ['/d', '/s', '/c', `npm pack --json --ignore-scripts --pack-destination "${path.resolve(destinationDir)}"`],
      { cwd: path.resolve(sourceDir), windowsVerbatimArguments: true, maxBuffer: 10 * 1024 * 1024 },
    );
  const parsed = JSON.parse(stdout.trim());
  const filename = parsed?.[0]?.filename;
  if (!filename) throw new Error(`npm pack returned no filename for ${sourceDir}`);
  return path.join(destinationDir, path.basename(filename));
}

async function extractTarballIntoBundledModule(tgzPath, pkgName) {
  const targetDir = path.join(suiteNodeModules, ...pkgName.split('/'));
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(targetDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', targetDir]);
  const extractedPkg = JSON.parse(await readFile(path.join(targetDir, 'package.json'), 'utf8'));
  return extractedPkg.version;
}

function jsExpr(expr) {
  const scalar = new YAML.Scalar(expr);
  scalar.tag = '!!js';
  scalar.type = YAML.Scalar.QUOTE_DOUBLE;
  return scalar;
}

function guardForModule(pkgName, expId) {
  return jsExpr(
    `(() => { const list = [...ctx.loader.entries()]; const idx = list.findIndex((e) => e.options.id === '${expId}'); return (idx === -1 ? list : list.slice(0, idx)).some((e) => e.options.name === '${pkgName}' && e.options.disabled !== true); })()`,
  );
}

const tmpStage = await mkdtemp(path.join(os.tmpdir(), 'dsh-exp-vendor-'));
await rm(suiteNodeModules, { recursive: true, force: true });
await mkdir(suiteNodeModules, { recursive: true });

const bundledVersions = {};
try {
  for (const item of PREBUILT_TARBALLS) {
    const stagedTgz = path.join(tmpStage, path.basename(item.sourceTgz));
    await copyFile(item.sourceTgz, stagedTgz);
    bundledVersions[item.pkgName] = await extractTarballIntoBundledModule(stagedTgz, item.pkgName);
  }
  for (const item of PACK_DIRECTORIES) {
    const packedTgz = await runNpmPackReadOnly(item.sourceDir, tmpStage);
    bundledVersions[item.pkgName] = await extractTarballIntoBundledModule(packedTgz, item.pkgName);
  }
} finally {
  await rm(tmpStage, { recursive: true, force: true });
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

const presetPatchRaw = await readFile('C:/workspace/tools/presets/cordis.patch.yml', 'utf8');
const presetDoc = YAML.parseDocument(presetPatchRaw);
const presetInsertSeq = presetDoc.contents?.items?.[0]?.get?.('insert', true)?.items?.[0];
if (!presetInsertSeq) {
  throw new Error('Failed to extract preset-collaboration-prompt row from presets/cordis.patch.yml');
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
        id: 'exp-grill-me',
        name: '@local/dsh-grill-me',
        disabled: guardForModule('@local/dsh-grill-me', 'exp-grill-me'),
      },
      {
        id: 'exp-agent-toolkit',
        name: '@local/dsh-agent-toolkit',
        disabled: guardForModule('@local/dsh-agent-toolkit', 'exp-agent-toolkit'),
      },
      {
        id: 'exp-agents-debate',
        name: '@local/dsh-agents-debate',
        disabled: guardForModule('@local/dsh-agents-debate', 'exp-agents-debate'),
      },
      {
        id: 'exp-better-view',
        name: '@local/dsh-better-view',
        disabled: guardForModule('@local/dsh-better-view', 'exp-better-view'),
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
        id: 'exp-git-scm',
        name: '@local/dsh-git-scm',
        disabled: guardForModule('@local/dsh-git-scm', 'exp-git-scm'),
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
        id: 'exp-notice',
        name: 'dsh-notice',
        disabled: guardForModule('dsh-notice', 'exp-notice'),
      },
      {
        id: 'exp-preset-collaboration-prompt',
        name: '@deepseek-ai/dsh-agent-preset',
        disabled: jsExpr(
          "(() => { const list = [...ctx.loader.entries()]; const idx = list.findIndex((e) => e.options.id === 'exp-preset-collaboration-prompt'); return (idx === -1 ? list : list.slice(0, idx)).some((e) => e.options.disabled !== true && (e.options.id === 'preset-collaboration-prompt' || (e.options.name === '@deepseek-ai/dsh-agent-preset' && e.options.config?.id === 'collaboration-prompt'))); })()",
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
  ' @local/dsh-better-experience aggregate bundle patch',
  ' Mounts all 12 included experience plugins plus the suite status overview,',
  ' with automatic double-mount guards when any module is already installed standalone.',
].join('\n');

await writeFile(path.join(suiteDir, 'cordis.patch.yml'), outDoc.toString({ lineWidth: 0 }));
