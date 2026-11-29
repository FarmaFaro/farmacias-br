import assert from 'node:assert/strict';
import test from 'node:test';
import {checkPickupCoverage} from '../scripts/lib/check-pickup-coverage.mjs';

const row = {
  localStatus:'available', priceScope:'verified_for_cep', branchQuantity:null,
  pickupVerification:{status:'incomplete',unknownPoints:1},
  methods:[{channel:'pickup-in-point',pickupPointId:'counter',directoryBranchId:'1',bannerSource:'retailer_directory'}],
};
const check = (status, rows) => checkPickupCoverage(status,'checked',rows,'verified_for_cep');

test('partial locator evidence retains a verified pickup and never establishes physical stock', () => {
  check('partial',[row]);
  check('checked',[{...row,pickupVerification:{status:'verified'}}]);
  for (const changes of [
    {pickupVerification:{status:'directory_failed'}}, {pickupVerification:{status:'verified'}},
    {pickupVerification:{status:'incomplete',unknownPoints:0}}, {localStatus:'lookup_failed'},
    {priceScope:'anonymous_online'}, {branchQuantity:2}, {methods:[{channel:'delivery'}]},
    {methods:[{channel:'pickup-in-point',pickupPointId:'counter'}]},
  ]) assert.throws(() => check('partial',[{...row,...changes}]), assert.AssertionError);
  assert.throws(() => check('partial',[row,{localStatus:'lookup_failed'}]), assert.AssertionError);
  assert.throws(() => check('partial',[]), assert.AssertionError);
  assert.throws(() => check('checked',[row]), assert.AssertionError);
  assert.throws(() => check('source_failed',[row]), assert.AssertionError);
});
