// A plugin manifest may be published after its runtime commit. Compare the
// installed runtime sources with this checkout and actually start its MCP.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const readJson = path => JSON.parse(readFileSync(new URL('../'+path,import.meta.url),'utf8'));
const {version} = readJson('package.json');
const folder = 'plugins/farmacias-br/';
const launcher = readJson(folder+'.mcp.json').mcpServers['farmacias-br'];
const [,pkg] = launcher.args;
const pinned = /^--package=https:\/\/codeload\.github\.com\/godely\/farmacias-br\/tar\.gz\/([0-9a-f]{40})$/.exec(pkg);
assert.ok(pinned,'Pin the published Farmácias BR runtime by its full commit');
assert.equal(launcher.command,'npx');
assert.deepEqual(launcher.args,['--yes',pkg,'--','farmacias-mcp']);
for (const client of ['.codex-plugin','.claude-plugin']) assert.equal(readJson(folder+client+'/plugin.json').version,version);

const sha = pinned[1];
// A shallow fetch here would also truncate ancestry for other worktrees sharing this repository.
execFileSync('git',['fetch','--quiet','--no-tags','--no-write-fetch-head','https://github.com/godely/farmacias-br.git',sha]);
execFileSync('git',['diff','--exit-code',sha,'HEAD','--','bin','src','package.json','package-lock.json'],{stdio:'inherit'});
const client = new Client({name:'plugin-runtime-check',version:'1'});
try {
  await client.connect(new StdioClientTransport(launcher));
  assert.equal(client.getServerVersion()?.version,version);
  const {tools} = await client.listTools();
  const purchase = tools.find(t=>t.name === 'plan_purchase')?.inputSchema.properties;
  assert.ok(purchase?.items.items.properties.chosenRetailer);
  assert.equal(purchase.focus.const ?? purchase.focus.enum?.[0], 'plans');
  console.log('The marketplace launcher serves Farmácias BR '+version+' with retailer-scoped basket choices.');
} finally { await client.close(); }
