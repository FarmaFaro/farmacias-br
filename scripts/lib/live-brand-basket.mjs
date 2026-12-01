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

export function quoteBrandOnlyCli(args) {
  assert.ok(args.items.every(item => item.includeGenerics === false));
  return quoteNamedCli(args);
}

export async function quoteNamedCli({items, retailer, retailers, origin}) {
  const flags = items.flatMap((line, index) => {
    const label = String.fromCharCode(65 + index);
    const selections = Object.entries(line.selectedSkus ?? {}).flatMap(([id,sku]) => [line.chosenRetailer === id ? '--offer' : '--sku',label+'='+id+':'+sku+(line.sellers?.[id] ? '@'+line.sellers[id] : '')]);
    const quantity = line.quantity === undefined ? [] : ['--quantity',label+'='+line.quantity];
    const brand = line.brand ? ['--brand',label+'='+line.brand] : [];
    const preference = line.includeGenerics === undefined ? [] : [line.includeGenerics ? '--include-generics' : '--brand-only',label];
    return [...brand,...preference,...quantity,...selections];
  });
  const scope = retailer ? ['--retailer',retailer] : ['--retailers',retailers.join(',')];
  // execFile errors include the full command and any partial output, including
  // the test location and addresses returned by the retailer.
  try {
    const {stdout} = await exec(process.execPath, [bin('farmacias'),'plan',...items.map(line => line.query),
      ...scope,'--cep',origin.zipcode,...flags], {maxBuffer:32_000_000,timeout:240000});
    return JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('O CLI de planejamento devolveu uma resposta JSON inválida.');
    throw new Error('CLI de planejamento interrompido (' + (error.signal ?? error.code ?? 'sem código') + ')');
  }
}
