// Replay the shopper's original words after selective generic consent and a new origin.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteNamedCli} from './lib/live-brand-basket.mjs';

const [zipcode, scenario] = process.argv.slice(2);
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Supply the test CEP.');
assert.ok(scenario === undefined || scenario === 'natural-strength', 'Unknown test scenario.');
const natural = scenario === 'natural-strength';
const args = {
  origin:{zipcode}, retailers:['drogasil',natural ? 'paguemenos' : 'drogariasaopaulo'],
  items:[
    {query:natural ? 'Frontal comum de 2 mg, caixa com 30' : 'Frontal 2 mg, caixa com 30 comprimidos comuns',brand:'Frontal',includeGenerics:true},
    {query:natural ? 'Rivotril de 2 mg, caixa com 30' : 'Rivotril sublingual 0,25 mg, caixa com 30',brand:'Rivotril',includeGenerics:false},
  ],
};

function verify(source, data) {
  assert.equal(data.crossRetailerPlans?.status, 'complete', source+' did not confirm the whole basket');
  assert.deepEqual(data.results.map(r=>r.retailerId),args.retailers);
  for (const chain of data.results) {
    const tables = chain.checkout?.tables ?? chain.tables ?? chain.purchase?.tables;
    assert.deepEqual(tables.map(table=>table.query), args.items.map(item=>item.query));
    assert.equal(tables[0].status,'matches');
    const ambiguous = natural && chain.retailerId === 'paguemenos' && tables[1].status === 'choose_reference';
    if (!ambiguous) assert.equal(tables[1].status,'matches');
    const names = tables.map(table=>[...(table.choices ?? []),...(table.rows ?? []),
      ...(table.unavailable ?? []),...(table.unknown ?? [])].map(row=>row.name).filter(Boolean));
    if (natural && chain.retailerId === 'paguemenos') {
      assert.ok(names[0].length && names[0].every(name => /\b(?:Frontal|alprazolam)\b/i.test(name) &&
        /2\s*mg\b/i.test(name) && /30\s+comprimidos/i.test(name)));
    } else assert.ok(names[0].some(name=>/\bFrontal\b/i.test(name)), chain.retailerId+' missing requested brand');
    assert.ok(names[0].every(name=>!/\bXR\b|prolongada/i.test(name)),chain.retailerId+' returned modified release');
    assert.ok(names[1].length && names[1].every(name=>/\bRivotril\b/i.test(name)),chain.retailerId+' changed the second brand');
  }
  assert.ok(data.optionTables[0].rows.length > 1 && data.optionTables[1].rows.length);
  assert.ok(data.optionTables[1].rows.every(row => /\bRivotril\b/i.test(row.name)));
  assert.deepEqual(data.genericOutcomes.map(item=>item.item),[0]);
  const plan = data.crossRetailerPlans.plans[0];
  console.log(source, 'verified options for both items;',plan.stopCount,'stop(s), BRL',plan.totalBRL);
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
