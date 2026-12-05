import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ALL_RELEASE_DIRS, distDir, readPackageMeta, repoRoot } from './lib/pack-helper.mjs';

const exec = promisify(execFile);
// Each row is [compressed archive, standalone lib/client.js] in bytes.
const budgets = {
  automation: [225_000, 430_000],
  experience: [3_350_000, 85_000],
  git: [210_000, 350_000],
  latex: [1_180_000, 140_000],
  notice: [40_000, 10_000],
  plan: [1_700_000, 550_000],
  presets: [18_000],
  ssh: [225_000, 135_000],
  toolkit: [65_000, 70_000],
  'tools-ctrl': [45_000, 65_000],
  view: [1_730_000, 570_000],
};

function localeStrings(value, key = '', strings = new Map()) {
  if (typeof value === 'string' && key) strings.set(key, value);
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [child, text] of Object.entries(value)) {
      localeStrings(text, key + '/' + child.replaceAll('~', '~0').replaceAll('/', '~1'), strings);
    }
  } else throw new Error('Expected a locale object or string at ' + (key || '/'));
  return strings;
}

function placeholders(text) {
  return [...new Set([...text.matchAll(/\{([A-Za-z_]\w*)\}/g)].map(match => match[1]))].sort().join(',');
}

export function compareLocales(english, chinese) {
  const en = localeStrings(english);
  const zh = localeStrings(chinese);
  const keys = [...new Set([...en.keys(), ...zh.keys()])].sort();
  return keys.flatMap(key => {
    if (!en.has(key)) return ['en missing ' + key];
    if (!zh.has(key)) return ['zh missing ' + key];
    if (placeholders(en.get(key)) !== placeholders(zh.get(key))) return ['placeholder mismatch at ' + key];
    return [];
  });
}

const fixtureRoots = new Set([
  'app', 'apps', 'outside', 'plugin', 'proj', 'project', 'repo', 'res', 'secret', 'somewhere', 'temp', 'tmp', 'windows', 'work', 'workspace',
]);
const fixtureUsers = new Set(['alice', 'dev', 'me', 'user', '..', '.dsh-better-ssh']);
// This exact generic example is part of the SSH form and its localized help.
const sshExampleFiles = new Set(['client-src.js', 'locale/en.json', 'locale/zh.json'].map(
  file => 'packages/dsh-better-ssh/' + file,
));
const fixtureFile = /(?:^|\/)(?:tests?|__tests__|fixtures)\//;
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const knownToken = /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/;
const drivePath = /\b[A-Z]:[\\/]+([\w. -]+)[\\/]+(?:([\w.-]+))?/gi;
const homePath = /(?:^|[^\w/])(\/(?:Users|home)\/([\w.-]+))(?=\/|['"\s]|$)/g;

export function privacyFindings(file, text) {
  const fixture = fixtureFile.test(file);
  const findings = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const add = reason => findings.push(file + ':' + (index + 1) + ': ' + reason);
    if (privateKey.test(line) || knownToken.test(line)) add('possible embedded credential');
    const windows = [...line.matchAll(drivePath)].some(([, root, user]) => {
      const dir = root.trim().toLowerCase();
      return !fixture || !(fixtureRoots.has(dir) || (dir === 'users' && fixtureUsers.has(user)));
    });
    const home = [...line.matchAll(homePath)].some(match => {
      if (fixture && fixtureUsers.has(match[2])) return false;
      const start = match.index + match[0].length - match[1].length;
      return !(sshExampleFiles.has(file)
        && /^\/home\/user\/project(?=$|[^\w./-]|\.(?=[\s'"]|$))/.test(line.slice(start)));
    });
    if (windows || home) add('possible machine-specific absolute path');
  }
  return findings;
}

export async function measureBudget(file, max) {
  try {
    const metadata = await stat(file);
    if (!metadata.isFile()) return { error: 'expected a regular file' };
    const size = metadata.size;
    return size <= max ? { size } : { size, error: 'exceeds limit by ' + (size - max) + ' bytes' };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { error: 'missing; run npm run build first' };
  }
}

async function checkSource() {
  const { stdout } = await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    maxBuffer: 8 * 1024 * 1024,
  });
  const files = [...new Set(stdout.split('\0').filter(Boolean))].sort();
  const locales = new Set(
    files
      .filter(file => /^packages\/[^/]+\/locale\/(?:en|zh)\.json$/.test(file) && existsSync(path.join(repoRoot, file)))
      .map(path.posix.dirname),
  );
  if (!locales.size) throw new Error('No tracked or pending locales found');
  const errors = [];
  for (const dir of locales) {
    try {
      const pair = await Promise.all(['en', 'zh'].map(async lang => JSON.parse(await readFile(path.join(repoRoot, dir, lang + '.json'), 'utf8'))));
      errors.push(...compareLocales(...pair).map(error => dir + ': ' + error));
    } catch (error) {
      // JSON.parse diagnostics may echo part of the source. Print only the category.
      errors.push(dir + ': ' + (error.code === 'ENOENT' ? 'missing en.json or zh.json' : 'invalid locale data'));
    }
  }
  const sources = files.filter(file => /^(?:scripts|packages)\//.test(file)
    && !/^packages\/[^/]+\/(?:lib|vendor|dist)\//.test(file)
    && !/(?:^|\/)node_modules\//.test(file)
    && /\.(?:[cm]?[jt]s|[jt]sx|json|ya?ml|toml|css|html)$/.test(file));
  for (const file of sources) {
    try {
      errors.push(...privacyFindings(file, await readFile(path.join(repoRoot, file), 'utf8')));
    } catch (error) {
      // An unstaged removal still appears in the index.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  console.log('Locale pairs: ' + locales.size + '; privacy scan: ' + sources.length + ' source/config files');
  return errors;
}

async function checkArtifacts() {
  const errors = [];
  const seen = new Set();
  for (const dir of ALL_RELEASE_DIRS) {
    const name = dir.replace(/^dsh-better-/, '');
    const limits = budgets[name];
    seen.add(name);
    if (!limits) {
      errors.push(dir + ': budget not defined');
      continue;
    }
    const { outName, pkgDir } = await readPackageMeta(dir);
    const artifacts = [[path.join(distDir, outName), limits[0]]];
    if (limits[1]) artifacts.push([path.join(pkgDir, 'lib', 'client.js'), limits[1]]);
    for (const [file, limit] of artifacts) {
      const label = path.relative(repoRoot, file).split(path.sep).join('/');
      const { size, error } = await measureBudget(file, limit);
      if (error) errors.push(label + ': ' + error);
      if (size !== undefined) console.log(label + ' ' + size + ' / ' + limit + ' bytes');
    }
  }
  for (const name of Object.keys(budgets)) if (!seen.has(name)) errors.push('Unused budget: ' + name);
  return errors;
}

async function main() {
  const sourceOnly = process.argv[2] === '--source-only';
  if (process.argv.length !== (sourceOnly ? 3 : 2)) throw new Error('Usage: node scripts/check-gates.mjs [--source-only]');
  const errors = await checkSource();
  if (!sourceOnly) errors.push(...await checkArtifacts());
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log('Repository gates passed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
