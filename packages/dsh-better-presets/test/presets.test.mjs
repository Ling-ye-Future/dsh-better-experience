import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('dsh-better-presets cordis.patch.yml parses cleanly and defines collaboration-prompt preset', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@local/dsh-better-presets');
  assert.equal(pkg.version, '1.0.3');

  const raw = await readFile(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8');
  const doc = YAML.parseDocument(raw);
  assert.equal(doc.errors.length, 0, doc.errors.map(e => e.message).join('; '));

  const row = doc.contents?.items?.[0]?.get?.('insert')?.items?.[0];
  assert.ok(row, 'Expected top-level insert sequence');
  assert.equal(row.get('name'), '@deepseek-ai/dsh-agent-preset');
  assert.equal(row.getIn(['config', 'id']), 'collaboration-prompt');

  const plugins = row.getIn(['config', 'plugins'])?.items ?? [];
  const personaPrefix = plugins[0]?.getIn?.(['config', 'prefix']);
  assert.equal(typeof personaPrefix, 'string');
  assert.match(personaPrefix, /未挂载 `dispatch_ledger`/);
  assert.match(personaPrefix, /不得因未挂载账本工具而拒绝委派/);

  const skillPlugin = plugins.find(p => p?.get?.('id') === 'skill-filesystem');
  assert.ok(skillPlugin, 'Expected skill-filesystem plugin entry for dynamic user/project skills');
  assert.equal(skillPlugin.getIn(['config', 'customSkillDirs']), undefined);
  assert.notEqual(skillPlugin.getIn(['config', 'watch']), false);

  const staticSkillPlugin = plugins.find(p => p?.get?.('id') === 'skill-bundled-static');
  assert.ok(staticSkillPlugin, 'Expected skill-bundled-static plugin entry for packaged skills');
  assert.equal(staticSkillPlugin.getIn(['config', 'providerName']), 'preset-bundled');
  assert.equal(staticSkillPlugin.getIn(['config', 'includeDefaultRoots']), false);
  assert.equal(staticSkillPlugin.getIn(['config', 'watch']), false);
  const skillDirsNode = staticSkillPlugin.getIn(['config', 'customSkillDirs'], true);
  assert.equal(
    skillDirsNode?.tag === '!!js' || skillDirsNode?.tag === 'tag:yaml.org,2002:js',
    true,
    'customSkillDirs should be a dynamic !!js expression',
  );
  assert.match(skillDirsNode.value, /@local\/dsh-better-view\/package\.json/);
});
