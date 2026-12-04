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
  // Baseline before refactor was 5432 chars; keep a strict upper guard against prompt bloat.
  assert.ok(personaPrefix.length < 3900, `Expected compact persona prefix (< 3900 chars), got ${personaPrefix.length}`);
  assert.doesNotMatch(personaPrefix, /dispatch_ledger|team_task_list|parent_mandate|steer header/);
  assert.match(personaPrefix, /<grill_me_mode>/);
  assert.match(personaPrefix, /grill-me:policy/);
  assert.match(personaPrefix, /不可逆风险.*不视为同意|跳过.*不视为同意/);
  assert.match(personaPrefix, /```ui-preview```/);
  assert.match(personaPrefix, /```flow-diagram```/);

  const planningGroup = plugins.find(p => p?.get?.('id') === 'planning');
  const planModePlugin = planningGroup?.get?.('config')?.items?.find(p => p?.get?.('id') === 'plan-mode');
  const planSection = planModePlugin?.getIn?.(['config', 'section']);
  assert.equal(typeof planSection, 'string');
  assert.match(planSection, /你当前处于计划模式/);
  assert.match(planSection, /tools\.exit_plan_mode\(\{ plan \}\)/);
  assert.match(planSection, /run_code/);
  assert.match(planSection, /tools\.todo_write/);
  assert.match(planSection, /\/plan off/);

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
