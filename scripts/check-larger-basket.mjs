// Live release check for five named packs with a settled brand preference.
import assert from 'node:assert/strict';
import {openShoppingClient,quoteBrandOnlyCli,quoteMcp} from './lib/live-brand-basket.mjs';

const [zipcode] = process.argv.slice(2);
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Supply a test CEP.');
const products = [
  ['Tylenol 750 mg 20 comprimidos','Tylenol'],
  ['Dorflex 36 comprimidos','Dorflex'],
  ['Allegra 120 mg 10 comprimidos','Allegra'],
  ['Pro Soro Dauf 500 mL','Dauf'],
  ['Imosec 2 mg 12 comprimidos','Imosec'],
];
const args = {retailer:'paguemenos',origin:{zipcode},items:products.map(([query,brand])=>({query,brand,includeGenerics:false}))};
const client = await openShoppingClient('large-basket-release');
try {
  for (const surface of ['cli','mcp']) {
    const data = surface === 'cli' ? await quoteBrandOnlyCli(args) : await quoteMcp(client,args);
    const report = data.pickupPlans;
    assert.equal(report?.status, 'complete', 'This origin must offer pickup for all five packs.');
    assert.equal(report.searchLimited,false,'The five named packs should allow a complete group search.');
    if (surface==='mcp') assert.equal(data.nextAction,'answer_with_plan');
    for (const plan of report.plans) {
      const items = plan.stops.flatMap(stop=>stop.pickups);
      assert.deepEqual(items.map(p=>p.item).sort(),[0,1,2,3,4]);
      for (const p of items) {
        assert.ok(p.name.toLowerCase().includes(products[p.item][1].toLowerCase()));
        assert.equal(p.evidence,'quoted_pickup');
        assert.equal(p.packs,1);
        assert.equal(p.reportedStock,null);
        assert.ok(Number.isFinite(p.unitPriceBRL));
      }
      assert.ok(plan.stops.every(s=>s.retailerId==='paguemenos' && s.branchId));
      assert.equal(plan.stopCount,plan.stops.length);
      assert.equal(Math.round(plan.totalBRL*100),items.reduce((n,p)=>n+Math.round(p.unitPriceBRL*100),0));
      console.log(surface,plan.objective,items.length,'items',plan.stopCount,'stops',plan.totalBRL,'BRL');
    }
    assert.ok(report.plans.length);
  }
} finally {await client.close();}
