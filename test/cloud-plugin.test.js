import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const json = path => JSON.parse(read(path));

test('the hosted marketplace plugin ships the same skills and version as the portable plugin', () => {
  const version = json('package.json').version;
  assert.equal(json('plugins/farmafaro/.claude-plugin/plugin.json').version, version);
  assert.equal(json('plugins/farmafaro-cloud/.claude-plugin/plugin.json').version, version);
  const skills = readdirSync(new URL('../plugins/farmafaro/skills', import.meta.url)).sort();
  assert.deepEqual(readdirSync(new URL('../plugins/farmafaro-cloud/skills', import.meta.url)).sort(), skills);
  for (const skill of skills) {
    assert.equal(read(`plugins/farmafaro-cloud/skills/${skill}/SKILL.md`), read(`plugins/farmafaro/skills/${skill}/SKILL.md`), skill);
  }
  assert.deepEqual(json('plugins/farmafaro-cloud/.mcp.json'), {mcpServers: {farmafaro: {type: 'http', url: 'https://mcp.farmafaro.com/mcp'}}});
  const listed = json('.claude-plugin/marketplace.json').plugins.map(plugin => [plugin.name, plugin.source]);
  assert.deepEqual(listed, [['farmafaro', './plugins/farmafaro'], ['farmafaro-cloud', './plugins/farmafaro-cloud']]);
});
