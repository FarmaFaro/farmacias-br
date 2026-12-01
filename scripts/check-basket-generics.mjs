// Run against current offers using two caller-supplied test origins and two
// precisely named brand packs. Only the second item allows generic options.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteMcp, quoteNamedCli} from './lib/live-brand-basket.mjs';

const [originA, originB, brandA, queryA, brandB, queryB] = process.argv.slice(2);
assert.ok([originA,originB].every(value=>/^\d{5}-?\d{3}$/.test(value)), 'Supply two test CEPs.');
assert.ok([brandA,queryA,brandB,queryB].every(value=>value?.trim()), 'Supply brand A, pack A, brand B and pack B.');
const items = [{brand:brandA,query:queryA,includeGenerics:false},{brand:brandB,query:queryB,includeGenerics:true}];
const retailers = ['drogasil','paguemenos','drogariasaopaulo'];

function outcomes(data, ids) {
  assert.equal(data.genericOutcomes?.length, 1);
  const [result] = data.genericOutcomes;
  assert.equal(result.item, 1);
  assert.equal(result.query, queryB);
  assert.deepEqual(result.retailers.map(row=>row.retailer), ids);
  for (const row of result.retailers) {
    assert.ok(['verified','incomplete_presentation','no_verified_generic','comparison_only','no_reference'].includes(row.status),
      row.retailer+' returned '+row.status);
    if (row.status === 'verified') assert.ok(row.names?.length);
  }
  return result.retailers;
}

const client = await openShoppingClient('mixed-generic-seven');
try {
  for (const [index, mask] of [1,2,4,3,5,6,7].entries()) {
    const ids = retailers.filter((id,i) => mask & (1 << i));
    const scope = ids.length === 1 ? {retailer:ids[0]} : {retailers:ids};
    const args = {...scope, items, origin:{zipcode:index % 2 ? originB : originA}};
    const unqualified = {...args, items:items.map(({query}) => ({query}))};
    for (const result of [await quoteMcp(client,unqualified), await quoteNamedCli(unqualified)]) {
      assert.equal(result.status,'needs_generic_preference');
      const pending = result.pendingBrandItems ?? result.pendingBrands;
      assert.deepEqual(pending.map(row=>row.label),['A','B']);
      assert.ok(pending.every((row,i)=>row.name.toLowerCase().includes(items[i].brand.toLowerCase())));
      assert.equal(result.results?.length ?? 0,0);
      assert.equal(result.tables?.length ?? 0,0);
    }
    const beforeConsent = {...args,items:[items[0],{query:queryB}]};
    for (const result of [await quoteMcp(client,beforeConsent),await quoteNamedCli(beforeConsent)]) {
      assert.equal(result.status,'needs_generic_preference');
      const pending = result.pendingBrandItems ?? result.pendingBrands;
      assert.deepEqual(pending.map(row=>row.label),['B']);
      assert.ok(pending[0].name.toLowerCase().includes(brandB.toLowerCase()));
      assert.equal(result.results?.length ?? 0,0);
      assert.equal(result.tables?.length ?? 0,0);
    }
    const reply = await client.callTool({name:'plan_purchase',arguments:args}, undefined, {timeout:240000});
    assert.ok(!reply.isError);
    assert.ok(reply.content[0]?.text.startsWith('Genéricos para '+queryB+':'));
    const fromMcp = outcomes(reply.structuredContent, ids);
    const fromCli = outcomes(await quoteNamedCli(args), ids);
    assert.deepEqual(fromMcp,fromCli);
    console.log('PASS',ids.join('+'),fromMcp.map(row=>row.status).join(','));
  }
} finally {
  await client.close();
}
