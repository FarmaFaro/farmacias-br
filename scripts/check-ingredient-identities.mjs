// Live identity checks use only public catalog lookups, without an origin.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';

const run = promisify(execFile);
const retailers = ['drogasil','paguemenos','drogariasaopaulo'];
const examples = [['escitlaopram','escitalopram'],['rosuvastatnia','rosuvastatina'],['acetaminophen','paracetamol']];
const path = file => fileURLToPath(new URL(file,import.meta.url));
const endpoint = process.env.FARMACIAS_TEST_MCP_URL;
const client = new ReleaseCheckClient({name:'ingredient-identity-check',version:'1'});
const transport = endpoint ? new StreamableHTTPClientTransport(new URL(endpoint)) :
  new StdioClientTransport({command:process.execPath,args:[path('../bin/server.js')]});
function verifyProducts(products, ingredient) {
  assert.ok(products?.length,ingredient+' missing');
  for (const product of products) {
    const evidence = product.activeIngredients ?? product.ingredients?.map(x=>x.name);
    assert.ok(evidence?.some(term => new RegExp('\\b'+ingredient+'\\b','i').test(term)), product.name);
  }
}
async function call(name,args) {
  const response = await client.callTool({name,arguments:args},undefined,{timeout:180000});
  assert.ok(!response.isError,name+' failed');
  return response.structuredContent;
}
try {
  await client.connect(transport);
  for (const retailer of retailers) {
    const bin = path('../node_modules/.bin/'+retailer);
    for (const [inputName,ingredient] of examples) {
      await assert.rejects(run(process.execPath,[bin,'search',inputName,'--json']), e =>
        e.code === 3 && e.stderr.trim() === 'Você quis dizer '+ingredient+'?');
      const {stdout} = await run(process.execPath,[bin,'search',ingredient,'--json','--limit','4']);
      const data = JSON.parse(stdout);
      verifyProducts(data.hits ?? data,ingredient);
    }
    console.log(retailer+' CLI passed');
  }
  for (let mask=1; mask<8; mask++) {
    const selected = retailers.filter((_,index)=>mask & (1<<index));
    const scope = selected.length === 1 ? {retailer:selected[0]} : {retailers:selected};
    for (const [inputName,ingredient] of examples) {
      const pending = await call('pharmacy_search',{...scope,query:inputName,limit:4});
      assert.equal(pending.reply,'Você quis dizer '+ingredient+'?');
      assert.ok(pending.results.every(group=>group.products.length===0));
      const confirmed = await call('pharmacy_search',pending.confirmation.onYes);
      assert.deepEqual(confirmed.results.map(g=>g.retailerId),selected);
      for (const group of confirmed.results) verifyProducts(group.products,ingredient);
      const rejected = await call('pharmacy_suggest',pending.confirmation.onNo);
      assert.ok(['no_suggestions','suggestions'].includes(rejected.status));
      assert.ok(rejected.suggestions.every(term=>!new RegExp('\\b'+ingredient+'\\b','i').test(term)));
    }
    console.log(selected.join(' + ')+' MCP passed');
  }
  const names = ['escitalopram','citalopram'];
  const facts = await call('pharmacy_info',{retailers,queries:names,limit:4});
  assert.deepEqual(facts.results.map(group=>group.retailerId),retailers);
  for (const group of facts.results) {
    assert.deepEqual(group.results.map(row=>row.query),names);
    for (const item of group.results) verifyProducts(item.products,item.query);
  }
  console.log('Distinct ingredient facts passed without a location');
} finally { await client.close(); }
