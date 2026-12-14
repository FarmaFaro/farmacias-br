// A live release check can accept a partial locator only when it can verify actual pickup.
import assert from 'node:assert/strict';

export function checkPickupCoverage(status, completeStatus, offers, priceScope) {
  if (status === completeStatus) {
    assert.ok(offers.every(row => !row.pickupVerification || row.pickupVerification.status === 'verified'));
    return;
  }
  assert.equal(status, 'partial');
  let incomplete = false;
  for (const row of offers) {
    assert.notEqual(row.localStatus, 'lookup_failed');
    const verification = row.pickupVerification;
    if (!verification || verification.status === 'verified') continue;
    assert.equal(verification.status, 'incomplete');
    assert.ok(Number.isInteger(verification.unknownPoints) && verification.unknownPoints > 0);
    assert.equal(row.localStatus, 'available');
    assert.equal(row.priceScope, priceScope);
    assert.ok(row.branchQuantity == null, 'A checkout quote cannot establish the on-shelf quantity');
    const counters = row.methods.filter(method => method.channel === 'pickup-in-point');
    assert.ok(counters.length > 0, 'Expected at least one independently identified pickup point');
    assert.ok(counters.every(method => method.pickupPointId && method.directoryBranchId &&
      (method.bannerSource === 'retailer_directory' || /^https:\/\//.test(method.bannerSource))));
    incomplete = true;
  }
  assert.ok(incomplete, 'Expected evidence explaining the partial checkout result');
}

// The basket can include a verified stop even when the locator omits another
// counter. Recheck that exact SKU and pack count at checkout before accepting
// this particular coverage warning in the live three-product fixture.
export async function checkBasketPickupCoverage(basket, tables, stock) {
  assert.equal(basket.searchLimited, false, 'O planejador atingiu o limite de procura');
  const verifiedItems = new Set();
  const plans = basket.partialBasket?.plans ?? basket.plans;
  for (const plan of plans) for (const stop of plan.stops) for (const line of stop.pickups) {
    if (line.evidence !== 'quoted_pickup') continue;
    assert.ok(tables[line.item]?.rows.some(r => r.retailerId === stop.retailerId && r.sku === line.sku &&
      r.sellerId === line.sellerId && r.packs === line.packs && r.evidence === line.evidence),
      'A retirada do roteiro precisa identificar a mesma oferta na tabela do item');
  }
  for (const [index, table] of tables.entries()) {
    for (const row of table.rows.filter(r => r.evidence === 'quoted_pickup')) {
      const quote = await stock(row.retailerId, row.sku, row.packs);
      assert.equal(quote.retailerId, row.retailerId);
      const offers = quote.offers.filter(p => p.sku === row.sku && p.sellerId === row.sellerId);
      assert.equal(offers.length, 1, 'Oferta escolhida ausente ou ambígua na cotação independente');
      const [offer] = offers;
      assert.equal(offer.requestedQuantity, row.packs);
      assert.ok(['checked', 'partial'].includes(quote.status));
      checkPickupCoverage(quote.status, 'checked', quote.offers, 'verified_for_cep');
      if (offer.pickupVerification?.status !== 'incomplete') continue;

      assert.equal(row.closestConfirmed, false);
      assert.equal(row.reportedStock, null);
      const counters = offer.methods.filter(m => m.channel === 'pickup-in-point');
      assert.ok(counters.some(m => m.pickupPointId === row.store.id), 'A filial da tabela precisa ter retirada confirmada');
      for (const plan of plans) for (const stop of plan.stops.filter(s => s.retailerId === row.retailerId)) {
        for (const line of stop.pickups.filter(p => p.item === index && p.sku === row.sku && p.sellerId === row.sellerId)) {
          assert.equal(line.evidence, 'quoted_pickup');
          assert.equal(line.reportedStock, null);
          assert.equal(line.packs, row.packs);
          assert.ok(counters.some(m => m.pickupPointId === stop.id && m.directoryBranchId === stop.branchId),
            'A parada da cesta precisa corresponder ao balcão e à filial confirmados para a apresentação');
        }
      }
      verifiedItems.add(JSON.stringify([row.retailerId, index]));
    }
  }
  const warnedItems = new Set();
  for (const warning of basket.lookupFailures ?? []) {
    assert.equal(warning.reason, 'pickup_unknown', 'Falha de consulta requer investigação');
    assert.equal(warning.itemIndices.length, 1, 'Uma cotação individual não explica uma falha de cesta conjunta');
    warnedItems.add(JSON.stringify([warning.retailerId, warning.itemIndices[0]]));
  }
  assert.deepEqual(warnedItems, verifiedItems, 'Os avisos precisam corresponder aos itens cuja cobertura ficou parcial');
  return [...verifiedItems].sort();
}
