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
