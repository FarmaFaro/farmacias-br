// Exercise the same pair of retail packs through the catalog and shopping paths.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteMcp, quoteNamedCli} from './lib/live-brand-basket.mjs';

const [zipcode] = process.argv.slice(2);
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Supply the test CEP.');
const retailers = ['drogasil','paguemenos','drogariasaopaulo'];
const simple = 'Buscopan 10 mg 20 comprimidos';
const compound = 'Buscopan Composto 10 mg + 250 mg 20 comprimidos';
const extraStrength = /\b(?:composto|dipirona)\b|\b250\s*mg\b/i;
const items = [simple,compound].map(query => ({query, brand:'Buscopan', includeGenerics:false}));
const client = await openShoppingClient('component-strengths');
try {
  for (const query of [simple,compound]) {
    const reply = await client.callTool({name:'pharmacy_compare',arguments:{retailers,query,includeGenerics:false}},undefined,{timeout:240000});
    assert.ok(!reply.isError);
    const groups = reply.structuredContent.results;
    assert.deepEqual(groups.map(group=>group.retailerId),retailers);
    for (const group of groups) {
      assert.notEqual(group.status,'source_failed');
      for (const product of group.products ?? []) {
        if (query === simple) assert.doesNotMatch(product.name,extraStrength);
        else assert.match(product.name,/250\s*mg/i);
      }
    }
    if (query === compound) assert.ok(groups.some(group => group.products?.length));
    console.log('MCP catalog',query,groups.map(group=>group.retailerId+' '+group.status).join(', '));
  }
  const args = {retailers,origin:{zipcode},items};
  for (const surface of ['CLI','MCP']) {
    const data = surface === 'CLI' ? await quoteNamedCli(args) : await quoteMcp(client,args);
    assert.deepEqual(data.results.map(r=>r.retailerId),retailers);
    let compoundObserved = false;
    for (const group of data.results) {
      assert.notEqual(group.status,'source_failed');
      const tables = group.checkout?.tables ?? group.tables ?? group.purchase?.tables;
      assert.deepEqual(tables.map(table=>table.query),[simple,compound]);
      for (const [index,table] of tables.entries()) {
        const names = ['choices','rows','unavailable','unknown'].flatMap(key => (table[key] ?? []).map(item=>item.name)).filter(Boolean);
        for (const name of names) {
          if (!index) assert.doesNotMatch(name,extraStrength);
          else {
            assert.match(name,/250\s*mg/i);
            compoundObserved = true;
          }
        }
      }
    }
    assert.ok(compoundObserved, 'No explicit compound pack could be checked.');
    console.log(surface,'verified separate basket lines at three retailers.');
  }
} finally { await client.close(); }
