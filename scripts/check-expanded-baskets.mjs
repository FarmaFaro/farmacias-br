// Run against participating stores. Synthetic tests cover all-zero combinations when live stock changes.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origins = process.argv.slice(2);
assert.ok(origins.length === 2 && origins.every(s=>/^\d{5}-?\d{3}$/.test(s)),'Supply two test CEPs');
const all = ['drogasil','paguemenos','drogariasaopaulo'];
const item = {query:'Patz GTS em gotas, frasco de 20 mL',brand:'Patz GTS',includeGenerics:false};
const exec = promisify(execFile);
const bin = name => fileURLToPath(new URL('../bin/'+name+'.js',import.meta.url));
const client = new ReleaseCheckClient({name:'expanded-basket-check',version:'1'});

async function mcp(workflow,retailers,zipcode,expandSearch) {
  const request = workflow === 'plan'
    ? {name:'plan_purchase', arguments:{retailers,origin:{zipcode},items:[item],expandSearch}}
    : {name:'pharmacy_compare', arguments:{retailers,zipcode,query:item.query,includeGenerics:false,expandSearch}};
  const response = await client.callTool(request,undefined,{timeout:240000});
  assert.ok(!response.isError);
  return response.structuredContent;
}

async function cli(workflow,retailers,zipcode,expandSearch) {
  const args=[bin('farmacias'),workflow,item.query,'--retailers',retailers.join(','),'--cep',zipcode];
  if (workflow === 'plan') args.push('--brand','A='+item.brand,'--brand-only','A');
  if (expandSearch) args.push('--expand');
  const {stdout}=await exec(process.execPath,args,{maxBuffer:16_000_000,timeout:240000});
  return JSON.parse(stdout);
}

try {
  const endpoint=process.env.FARMACIAS_TEST_MCP_URL;
  await client.connect(endpoint ? new StreamableHTTPClientTransport(new URL(endpoint)) :
    new StdioClientTransport({command:process.execPath,args:[bin('server')]}));
  for (const [index,mask] of [1,1,3,2,5,4,7,6].entries()) {
    const retailers=all.filter((_,index)=>mask & (1<<index));
    for (const workflow of ['compare','plan']) {
      for (const [surface,lookup] of [['CLI',cli],['MCP',mcp]]) {
        const zipcode=origins[index%2];
        const initial=await lookup(workflow,retailers,zipcode,false);
        assert.deepEqual(initial.checkedRetailers ?? initial.retailers,retailers);
        assert.ok(initial.results.every(r=>r.status!=='source_failed'));
        assert.equal(initial.expandedSearch,undefined);
        if (!initial.coverage.canExpand) {
          for (const row of initial.results) {
            assert.ok(!row.coverage?.canExpand && !row.purchase?.coverage?.canExpand,
              'A retailer offered expansion outside the selected scope');
          }
          console.log(surface,workflow,retailers.join('+'),'local search only');
          continue;
        }
        assert.ok(initial.coverage.checkedStores>0 && initial.coverage.allZero && !initial.coverage.stockUnknown);
        const accepted=await lookup(workflow,retailers,zipcode,true);
        assert.equal(accepted.coverage.canExpand,false);
        if (accepted.expandedSearch) {
          const {stores,radiusKm,advice}=accepted.expandedSearch;
          assert.equal(radiusKm,25);
          assert.ok(stores.length<=10);
          assert.match(advice,/ligue/i);
          for (const [i,store] of stores.entries()) {
            assert.ok(retailers.includes(store.retailerId));
            assert.ok(Number.isFinite(store.distanceKm) && store.distanceKm>=0 && store.distanceKm<=25);
            assert.ok(!i || store.distanceKm>=stores[i-1].distanceKm);
            assert.ok(store.stocks.length && store.stocks.every(s=>s.quantity>=1));
          }
          console.log(surface,workflow,retailers.join('+'),'accepted',stores.length,'stocked branches shown');
        } else {
          assert.equal(accepted.coverage.allZero,false,'Wider lookup was lost after confirmed zero');
          console.log(surface,workflow,retailers.join('+'),'local evidence changed before acceptance');
        }
      }
    }
  }
} finally {await client.close();}
