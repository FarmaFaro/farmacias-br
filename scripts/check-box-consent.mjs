// Replay the shopper's original words after selective generic consent and a new origin.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteNamedCli} from './lib/live-brand-basket.mjs';

const [zipcode] = process.argv.slice(2);
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Supply the test CEP.');
const args = {
  origin:{zipcode}, retailers:['drogasil','drogariasaopaulo'],
  items:[
    {query:'Frontal 2 mg, caixa com 30 comprimidos comuns',brand:'Frontal',includeGenerics:true},
    {query:'Rivotril sublingual 0,25 mg, caixa com 30',brand:'Rivotril',includeGenerics:false},
  ],
};

function verify(source, data) {
  assert.equal(data.crossRetailerPlans?.status, 'complete', source+' did not confirm the whole basket');
  assert.deepEqual(data.results.map(r=>r.retailerId),args.retailers);
  for (const chain of data.results) {
    const tables = chain.checkout?.tables ?? chain.tables ?? chain.purchase?.tables;
    assert.deepEqual(tables.map(table=>table.query), args.items.map(item=>item.query));
    assert.deepEqual(tables.map(table=>table.status), ['matches','matches']);
    const names = tables.map(table=>[...(table.choices ?? []),...(table.rows ?? []),
      ...(table.unavailable ?? []),...(table.unknown ?? [])].map(row=>row.name).filter(Boolean));
    assert.ok(names[0].some(name=>/\bFrontal\b/i.test(name)), chain.retailerId+' missing requested brand');
    assert.ok(names[0].every(name=>!/\bXR\b|prolongada/i.test(name)),chain.retailerId+' returned modified release');
    assert.ok(names[1].length && names[1].every(name=>/\bRivotril\b/i.test(name)),chain.retailerId+' changed the second brand');
  }
  assert.deepEqual(data.genericOutcomes.map(item=>item.item),[0]);
  const plan = data.crossRetailerPlans.plans[0];
  console.log(source, 'both presentations in both chains;',plan.stopCount,'stop(s), BRL',plan.totalBRL);
}

const client = await openShoppingClient('box-and-selective-consent');
try {
  const reply = await client.callTool({name:'plan_purchase',arguments:args},undefined,{timeout:240000});
  assert.ok(!reply.isError);
  assert.equal(reply.structuredContent.nextAction,'answer_with_plan');
  verify('MCP',reply.structuredContent);
  verify('CLI',await quoteNamedCli(args));
} finally {
  await client.close();
}
