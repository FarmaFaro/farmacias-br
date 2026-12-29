// Live acceptance at a caller-supplied origin. Run all selections at the same
// point so a different checkout region cannot explain a disappearing offer.
import assert from 'node:assert/strict';
import {openShoppingClient, quoteBrandOnlyCli, quoteMcp} from './lib/live-brand-basket.mjs';
import {checkBasketPickupCoverage} from './lib/check-pickup-coverage.mjs';

const [zipcode] = process.argv.slice(2);
assert.match(zipcode ?? '', /^\d{5}-?\d{3}$/, 'Informe um CEP de teste');
const origin = {zipcode};
const retailers = ['drogasil','paguemenos','drogariasaopaulo'];
const items = [
  {query:'Dimorf em gotas',brand:'Dimorf'},
  {query:'Pro Soro Dauf 500 mL',brand:'Dauf'},
  {query:'Descongestionante nasal spray Ever Care',brand:'Ever Care'},
].map(item => ({...item,includeGenerics:false}));
const names = [[/dimorf/i,/solu[çc][aã]o|gotas/i], [/dauf/i,/pro\s*soro/i,/500\s*ml/i], [/ever\s*care/i,/spray/i,/nasal/i]];
const masks = [1,2,4,3,5,6,7];

function retailerOffers(row, crossRetailerPlans) {
  const offers = new Set();
  function add(item, branch, sku, evidence, seller = null) {
    assert.ok(branch && sku && Number.isInteger(item));
    offers.add(JSON.stringify([item, String(branch), String(sku), evidence, seller]));
  }
  if (row.retailerId === 'drogasil') {
    for (const [item, table] of row.tables.entries()) {
      for (const product of table.rows) {
        if (product.store?.quantity >= (items[item].quantity ?? 1)) add(item, product.store.id, product.sku, 'reported_branch_stock');
      }
    }
  } else {
    assert.ok(row.pickupPlans, 'A resposta não trouxe o planejamento individual de ' + row.retailerId);
    // MCP replies point to the overall plans when this chain's are the same.
    const planning = row.pickupPlans.sameAs ? crossRetailerPlans : row.pickupPlans;
    const local = planning.partialBasket ?? planning;
    for (const plan of local.plans) for (const stop of plan.stops) {
      for (const pick of stop.pickups) add(pick.item, stop.branchId ?? stop.id, pick.sku, pick.evidence, pick.sellerId);
    }
  }
  assert.ok(offers.size, 'Faltou uma oferta local confirmada em ' + row.retailerId);
  return [...offers].sort();
}

async function readPlans(data, ids, surface, stock) {
  assert.deepEqual(data.checkedRetailers, ids);
  assert.deepEqual(data.results.map(row => row.retailerId), ids);
  const basket = data.crossRetailerPlans ?? data.results[0].pickupPlans;
  assert.ok(basket, 'A resposta não trouxe o planejamento');
  const partialCoverage = await checkBasketPickupCoverage(basket, data.optionTables, stock);
  assert.ok(data.results.every(row => row.status !== 'source_failed'), 'Uma rede falhou');
  const partial = basket.partialBasket;
  if (surface === 'MCP') assert.equal(data.nextAction, partial ? 'answer_with_partial_basket' : 'answer_with_plan');
  assert.equal(basket.status, partial ? 'no_complete_plan_verified' : 'complete');
  if (partial) {
    assert.equal(partial.requestedCount, items.length);
    assert.deepEqual(basket.plans, []);
  }
  const plans = partial?.plans ?? basket.plans;
  assert.ok(plans.length, 'O CEP de teste precisa ter pelo menos uma retirada para cada seleção');
  const ranks = {};
  for (const plan of plans) {
    const filled = new Set();
    const stops = new Set();
    let cents = 0;
    for (const stop of plan.stops) {
      assert.ok(ids.includes(stop.retailerId) && stop.id && stop.pickups.length);
      stops.add(JSON.stringify([stop.retailerId, stop.branchId ?? stop.id]));
      for (const pick of stop.pickups) {
        assert.ok(Number.isInteger(pick.item) && names[pick.item] && !filled.has(pick.item));
        for (const pattern of names[pick.item]) assert.match(pick.name, pattern);
        assert.equal(pick.packs, 1);
        filled.add(pick.item);
        if (pick.evidence === 'reported_branch_stock') {
          assert.ok(Number.isInteger(pick.reportedStock) && pick.reportedStock >= pick.packs);
        } else {
          assert.equal(pick.evidence, 'quoted_pickup');
          assert.equal(pick.reportedStock, null);
        }
        assert.ok(Number.isFinite(pick.unitPriceBRL) && pick.unitPriceBRL >= 0);
        cents += Math.round(pick.unitPriceBRL * 100) * pick.packs;
      }
    }
    assert.equal(plan.stopCount, stops.size);
    assert.equal(plan.stops.length, stops.size);
    assert.equal(filled.size, partial?.filledCount ?? items.length);
    assert.deepEqual((plan.unfilled ?? []).map(line => line.item).sort(), items.flatMap((_,i) => filled.has(i) ? [] : [i]));
    assert.ok(Number.isFinite(plan.totalBRL) && Math.round(plan.totalBRL * 100) === cents);
    // Plans compare the sum of each stop's distance from the origin; there is no round trip.
    const km = stop => stop.rankKm ?? stop.distanceKm;
    assert.ok(plan.stops.every(stop => Number.isFinite(km(stop)) && km(stop) >= 0), 'Distância da parada sem confirmação');
    assert.ok(plan.stops.every((stop, i) => i === 0 || km(plan.stops[i-1]) <= km(stop)), 'Paradas fora da ordem de proximidade');
    const meters = Math.round(plan.stops.reduce((sum, stop) => sum + km(stop), 0) * 1000);
    const lines = [...filled].sort().join(',');
    if (['both','fewest_stores'].includes(plan.objective)) ranks.stops = {lines, rank:[stops.size,meters,cents]};
    if (['both','lowest_price'].includes(plan.objective)) ranks.price = {lines, rank:[cents,stops.size,meters]};
  }
  assert.ok(ranks.stops && ranks.price, 'Faltou um dos dois objetivos');
  const offers = Object.fromEntries(data.results.map(row => [row.retailerId, retailerOffers(row, data.crossRetailerPlans)]));
  return {filled:partial?.filledCount ?? items.length, offers, partialCoverage, ...ranks};
}

function checkExpansion(smaller, larger, description) {
  for (const [retailer, offers] of Object.entries(smaller.offers)) {
    const expanded = new Set(larger.offers[retailer]);
    assert.ok(offers.every(offer => expanded.has(offer)),
      description + ': uma retirada confirmada deixou de aparecer na mesma filial de ' + retailer);
  }
  assert.ok(larger.filled >= smaller.filled, description + ': menos itens confirmados');
  if (larger.filled > smaller.filled) return;
  for (const key of ['stops','price']) {
    const previous = smaller[key], next = larger[key];
    // Two partial trips can cover different sets of products at the same count.
    if (previous.lines !== next.lines) continue;
    const changed = next.rank.findIndex((value,i) => value !== previous.rank[i]);
    assert.ok(changed < 0 || next.rank[changed] < previous.rank[changed],
      description + ': piorou o plano de ' + key + ' para os mesmos itens; reconfira as ofertas das redes');
  }
}

const client = await openShoppingClient('check-basket-selections');
try {
  const checks = new Map();
  const quotes = new Map();
  async function stock(retailer, sku, quantity) {
    const key = JSON.stringify([retailer, sku, quantity]);
    if (!quotes.has(key)) {
      const response = await client.callTool({name:'pharmacy_stock', arguments:{retailer, sku, quantity, zipcode}},
        undefined, {timeout:120000});
      assert.ok(!response.isError, 'Falha na verificação independente da retirada');
      quotes.set(key, response.structuredContent);
    }
    return quotes.get(key);
  }
  for (const mask of masks) {
    const ids = retailers.filter((_,i) => mask & (1 << i));
    const args = {retailers:ids, items, origin};
    const cli = await readPlans(await quoteBrandOnlyCli(args), ids, 'CLI', stock);
    const mcp = await readPlans(await quoteMcp(client,args), ids, 'MCP', stock);
    assert.deepEqual(mcp, cli, ids.join('+') + ': as superfícies divergiram; reconfira as ofertas');
    for (const [otherMask, previous] of checks) {
      if ((otherMask & mask) === otherMask) checkExpansion(previous, cli, otherMask + ' -> ' + mask);
    }
    checks.set(mask, cli);
    console.log(ids.join('+'), cli.filled+'/'+items.length, 'itens;', cli.stops.rank[0], 'parada(s);',
      'menor subtotal R$', (cli.price.rank[0]/100).toFixed(2), '· avisos de cobertura parcial conferidos:', cli.partialCoverage.length);
  }
  assert.equal(checks.get(7).filled, items.length, 'O CEP de teste precisa permitir verificar uma cesta completa');
  assert.ok([1,2,4].every(mask => checks.get(mask).filled < items.length),
    'Uma rede passou a atender os três itens. Escolha um caso que exija combinar redes.');
} finally {
  await client.close();
}
