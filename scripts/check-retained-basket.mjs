// Supply a test CEP where both requested presentations currently have a pickup offer.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteMcp, quoteBrandOnlyCli} from './lib/live-brand-basket.mjs';

const [zipcode, scenario='ever-care'] = process.argv.slice(2);
assert.ok(['ever-care','split-pickup'].includes(scenario), 'Use ever-care ou split-pickup');
const splitPickup = scenario === 'split-pickup';
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Informe um CEP de teste');
const retailers = splitPickup ? ['drogasil','paguemenos'] : ['paguemenos','drogariasaopaulo'];
const items = [
  {query:'Dimorf em gotas', brand:'Dimorf', includeGenerics:false},
  splitPickup
    ? {query:'soro Dauf Pro de 500 mL', brand:'Dauf Pro', includeGenerics:false}
    : {query:'Descongestionante nasal spray Ever Care', brand:'Ever Care', includeGenerics:false},
];
function verifySplit(result) {
  // A catalog miss explains this observation only for the selected retailer and request.
  assert.deepEqual(result.completeRetailers, [], 'Uma só rede passou a atender a cesta');
  const missed = [result.results[0].tables[1], result.results[1].tables[0]];
  for (const table of missed) {
    assert.ok(['no_match','no_reference','no_stock','selected_at_other_retailer'].includes(table.status),
      'Ausência da opção não verificada: ' + table.status);
  }
  for (const plan of result.crossRetailerPlans.plans) {
    assert.equal(plan.stopCount, 2);
    let cents = 0;
    for (const stop of plan.stops) {
      assert.equal(stop.pickups.length, 1);
      const [line] = stop.pickups;
      assert.equal(stop.retailerId, retailers[line.item]);
      if (line.evidence === 'reported_branch_stock') {
        assert.ok(Number.isInteger(line.reportedStock) && line.reportedStock >= line.packs);
      } else {
        assert.equal(stop.retailerId, 'paguemenos');
        assert.equal(line.evidence, 'quoted_pickup');
        assert.equal(line.reportedStock, null);
      }
      assert.ok(Number.isFinite(line.unitPriceBRL));
      cents += line.packs * Math.round(line.unitPriceBRL * 100);
    }
    assert.equal(Math.round(plan.totalBRL * 100), cents);
    assert.ok(!('roundTripKm' in plan));
    assert.ok(plan.stops.every(stop => Number.isFinite(stop.distanceKm) && stop.distanceKm >= 0));
  }
}

function chosenProducts(result) {
  assert.deepEqual(result.requestedRetailers ?? result.checkedRetailers,retailers);
  const plan = result.crossRetailerPlans?.plans?.[0];
  assert.ok(plan, 'A consulta atual precisa oferecer retirada para ambas as apresentações');
  if (splitPickup) verifySplit(result);
  const secondProduct = splitPickup ? /dauf.*pro soro.*500\s*ml/i : /ever\s*care/i;
  const choices = [];
  for (const stop of plan.stops) {
    assert.ok(stop.id);
    for (const line of stop.pickups) {
      if (!splitPickup) assert.equal(line.evidence,'quoted_pickup');
      assert.equal(line.packs,1);
      assert.match(line.name, line.item === 0 ? /dimorf/i : secondProduct);
      if (line.item === 0) assert.match(line.name, /solu[çc][ãa]o|gotas/i);
      assert.ok(!choices[line.item]);
      if (line.evidence === 'quoted_pickup') assert.ok(line.sellerId,'Vendedor ausente na oferta de retirada');
      choices[line.item] = {retailer:stop.retailerId,sku:line.sku,name:line.name,seller:line.sellerId};
    }
  }
  assert.ok(items.every((_,i)=>Boolean(choices[i])));
  return choices;
}

const client = await openShoppingClient('check-retained-basket');
try {
  const request = lines => ({retailers,items:lines,origin:{zipcode}});
  const cli = lines => quoteBrandOnlyCli(request(lines));
  const mcp = async lines => {
    const result = await quoteMcp(client, request(lines));
    assert.equal(result.nextAction,'answer_with_plan');
    return result;
  };
  for (const [surface,lookup] of [['CLI',cli],['MCP',mcp]]) {
    const result = await lookup(items);
    const chosen = chosenProducts(result);
    const retained = items.map((line,i) => {
      const {retailer,sku,seller} = chosen[i];
      const row = result.optionTables[i].rows.find(r => r.retailerId === retailer && String(r.sku) === String(sku) && r.sellerId === seller);
      assert.match(row?.option ?? '',/^[A-Z]+[1-9]\d*$/);
      return {...line,chosenRetailer:row.retailerId,selectedSkus:{[retailer]:row.sku},...(seller && {sellers:{[retailer]:seller}})};
    });
    const refreshed = await lookup(retained);
    assert.deepEqual(chosenProducts(refreshed),chosen);
    for (const [i,choice] of chosen.entries()) {
      assert.deepEqual(refreshed.optionTables[i].rows.map(row=>[row.retailerId,row.sku,row.sellerId]),
        [[choice.retailer,String(choice.sku),choice.seller]]);
      const table = refreshed.results.find(r=>r.retailerId===choice.retailer).tables[i];
      const options = table.choices ?? table.rows;
      assert.ok(options?.length && options.every(p=>String(p.sku)===String(choice.sku)));
      if (choice.seller) assert.ok(options.every(p=>p.sellerId===choice.seller));
    }
    const plan = refreshed.crossRetailerPlans.plans[0];
    console.log(surface,chosen.map(p=>p.name).join(' + '),plan.stopCount+' parada(s)',plan.totalBRL+' BRL');
  }
} finally {await client.close();}
