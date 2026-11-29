// Live release check for five named packs with a settled brand preference.
import assert from 'node:assert/strict';
import {openShoppingClient,quoteBrandOnlyCli,quoteMcp} from './lib/live-brand-basket.mjs';

const [zipcode, scenario = 'single-chain', focus] = process.argv.slice(2);
assert.ok(focus === undefined || focus === 'plans');
assert.ok(['single-chain','across-chains'].includes(scenario));
const acrossChains = scenario === 'across-chains';
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Supply a test CEP.');
const products = [
  {brand:'Tylenol', typed:'Tylenol 750 mg com 20 comprimidos', full:'Tylenol 750 mg 20 comprimidos', measures:[/750\s*mg/i, /\b20\s*(?:comp|un)/i]},
  {brand:'Dorflex', typed:'Dorflex com 36', full:'Dorflex 36 comprimidos', measures:[/\b36\s*(?:comp|un)/i]},
  {brand:'Allegra', typed:'Allegra 120 mg com 10', full:'Allegra 120 mg 10 comprimidos', measures:[/120\s*mg/i, /\b10\s*(?:comp|un)/i]},
  {brand:'Dauf', typed:'Pro Soro Dauf de 500 mL', full:'Pro Soro Dauf 500 mL', measures:[/500\s*ml/i]},
  {brand:'Imosec', typed:'Imosec 2 mg com 12', full:'Imosec 2 mg 12 comprimidos', measures:[/\b2\s*mg/i, /\b12\s*(?:comp|un)/i]},
];
const chains = ['drogasil','paguemenos','drogariasaopaulo'];
const args = {
  ...(acrossChains ? {retailers:chains} : {retailer:'paguemenos'}), origin:{zipcode},
  items:products.map(({typed,full,brand})=>({
    query:acrossChains ? typed : full,
    brand:acrossChains && brand === 'Dauf' ? 'Pro Soro Dauf' : brand,
    includeGenerics:false,
  })),
};
const client = await openShoppingClient('large-basket-release');
try {
  const surfaces = focus ? ['focused-mcp'] : ['cli','mcp'];
  for (const surface of surfaces) {
    if (surface === 'focused-mcp') {
      const data = await quoteMcp(client,{...args,focus});
      assert.equal(data.focus,'plans');
      assert.equal(data.nextAction,'answer_with_plan');
      assert.match(data.reply,/Menos lojas/);
      assert.match(data.reply,/menor preço estimado/i);
      assert.match(data.reply,/ida e volta em linha reta/);
      assert.doesNotMatch(data.reply,/optionTables|pickupPointId/);
      for (const {brand} of products) assert.ok(data.reply.toLowerCase().includes(brand.toLowerCase()));
      console.log(data.reply);
      continue;
    }
    const data = surface === 'cli' ? await quoteBrandOnlyCli(args) : await quoteMcp(client,args);
    const report = acrossChains ? data.crossRetailerPlans : data.pickupPlans;
    assert.equal(report?.status, 'complete', 'This origin must offer pickup for all five packs.');
    assert.equal(report.searchLimited,false,'Both objectives for these five named packs must be verified within the search budget.');
    if (surface==='mcp') assert.equal(data.nextAction,'answer_with_plan');
    if (acrossChains) {
      assert.deepEqual(data.checkedRetailers,chains);
      assert.ok(!report.lookupFailures?.length && data.results.every(row=>row.status!=='source_failed'));
      const fewest = report.plans.find(p=>p.objective === 'fewest_stores');
      const cheapest = report.plans.find(p=>p.objective === 'lowest_price');
      assert.ok(fewest && cheapest,'This live case needs a saving from an additional store.');
      assert.equal(fewest.stopCount,1);
      assert.ok(cheapest.stopCount > fewest.stopCount);
      assert.ok(cheapest.totalBRL < fewest.totalBRL);
      assert.ok(new Set(cheapest.stops.map(s=>s.retailerId)).size > 1);
      assert.equal(report.comparison.savingsBRL,(Math.round(fewest.totalBRL*100)-Math.round(cheapest.totalBRL*100))/100);
      assert.equal(report.comparison.extraStops,cheapest.stopCount-fewest.stopCount);
      assert.ok(Number.isFinite(fewest.roundTripKm) && Number.isFinite(cheapest.roundTripKm));
      assert.equal(report.comparison.extraKm,cheapest.roundTripKm-fewest.roundTripKm);
    }
    for (const plan of report.plans) {
      const items = plan.stops.flatMap(stop=>stop.pickups);
      assert.deepEqual(items.map(p=>p.item).sort(),[0,1,2,3,4]);
      for (const p of items) {
        const product = products[p.item];
        assert.ok(p.name.toLowerCase().includes(product.brand.toLowerCase()));
        for (const measure of product.measures) assert.match(p.name,measure);
        if (p.evidence === 'reported_branch_stock') {
          assert.ok(acrossChains && Number.isInteger(p.reportedStock) && p.reportedStock >= p.packs);
        } else {
          assert.equal(p.evidence,'quoted_pickup');
          assert.equal(p.reportedStock,null);
        }
        assert.equal(p.packs,1);
        assert.ok(Number.isFinite(p.unitPriceBRL));
      }
      assert.ok(plan.stops.every(s=>(acrossChains ? chains.includes(s.retailerId) : s.retailerId==='paguemenos') && (s.branchId ?? s.id)));
      assert.equal(plan.stopCount,plan.stops.length);
      assert.equal(Math.round(plan.totalBRL*100),items.reduce((n,p)=>n+Math.round(p.unitPriceBRL*100),0));
      console.log(surface,plan.objective,items.length,'items',plan.stopCount,'stops',plan.totalBRL,'BRL');
    }
    assert.ok(report.plans.length);
  }
} finally {await client.close();}
