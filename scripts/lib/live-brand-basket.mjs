import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {ReleaseCheckClient} from './release-check-client.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const bin = name => fileURLToPath(new URL('../../bin/' + name + '.js', import.meta.url));
const exec = promisify(execFile);

export async function openShoppingClient(name) {
  const client = new ReleaseCheckClient({name, version:'1'});
  const url = process.env.FARMACIAS_TEST_MCP_URL;
  await client.connect(url ? new StreamableHTTPClientTransport(new URL(url)) :
    new StdioClientTransport({command:process.execPath, args:[bin('server')]}));
  return client;
}

export async function quoteMcp(client, args) {
  const reply = await client.callTool({name:'plan_purchase', arguments:args}, undefined, {timeout:240000});
  assert.ok(!reply.isError, 'plan_purchase falhou');
  return reply.structuredContent;
}

export async function quoteBrandOnlyCli({items, retailers, origin}) {
  const flags = items.flatMap((line, index) => {
    assert.equal(line.includeGenerics, false);
    const label = String.fromCharCode(65 + index);
    const selections = Object.entries(line.selectedSkus ?? {}).flatMap(([id,sku]) => ['--sku',label+'='+id+':'+sku]);
    const quantity = line.quantity === undefined ? [] : ['--quantity',label+'='+line.quantity];
    return ['--brand',label+'='+line.brand,'--brand-only',label,...quantity,...selections];
  });
  const {stdout} = await exec(process.execPath, [bin('farmacias'),'plan',...items.map(line => line.query),
    '--retailers',retailers.join(','),'--cep',origin.zipcode,...flags], {maxBuffer:32_000_000,timeout:240000});
  return JSON.parse(stdout);
}
