import assert from 'node:assert/strict';
import test from 'node:test';
import {checkBasketPickupCoverage, checkPickupCoverage} from '../scripts/lib/check-pickup-coverage.mjs';
import {quoteNamedCli} from '../scripts/lib/live-brand-basket.mjs';

const row = {
  localStatus:'available', priceScope:'verified_for_cep', branchQuantity:null,
  pickupVerification:{status:'incomplete',unknownPoints:1},
  methods:[{channel:'pickup-in-point',pickupPointId:'counter',directoryBranchId:'1',bannerSource:'retailer_directory'}],
};
const check = (status, rows) => checkPickupCoverage(status,'checked',rows,'verified_for_cep');

test('failed live basket checks omit the shopping arguments and command output', async () => {
  await assert.rejects(quoteNamedCli({
    retailer:'paguemenos', items:[{query:'item de teste'}], origin:{zipcode:'origem de teste'},
  }), error => {
    assert.match(error.message, /^CLI de planejamento interrompido \(1\)$/);
    assert.equal(error.cmd, undefined);
    assert.equal(error.stdout, undefined);
    assert.equal(error.stderr, undefined);
    return true;
  });
});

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

test('a three-product release check only accepts a missing counter after checking the actual pickup offer', async () => {
  const retailerId = 'paguemenos';
  const line = {item:1, sku:'22', sellerId:'a', packs:1, reportedStock:null, evidence:'quoted_pickup'};
  const tables = [{rows:[]}, {rows:[{...line, retailerId, store:{id:'counter'}, closestConfirmed:false}]}, {rows:[]}];
  const stop = {id:'counter', branchId:'1', retailerId, pickups:[line]};
  const plans = [{stops:[stop]}];
  const warning = {reason:'pickup_unknown', retailerId, itemIndices:[1]};
  const basket = {plans, searchLimited:false, lookupFailures:[warning]};
  const source = {...row, sku:line.sku, sellerId:line.sellerId, requestedQuantity:1};
  const stock = async (id, sku, packs) => {
    assert.deepEqual([id, sku, packs], [retailerId, '22', 1]);
    return {retailerId, status:'partial', offers:[source]};
  };
  const check = (changes, choices=tables, lookup=stock) => checkBasketPickupCoverage({...basket,...changes}, choices, lookup);
  await check({});
  await check({plans:[], partialBasket:{plans}});
  for (const changes of [
    {searchLimited:true}, {lookupFailures:[]}, {lookupFailures:[{...warning, reason:'lookup_failed'}]},
    {lookupFailures:[{...warning, itemIndices:[0]}]}, {lookupFailures:[{...warning, itemIndices:[0,1]}]},
    {lookupFailures:[{...warning, retailerId:'drogariasaopaulo'}]},
    {plans:[{stops:[{...stop, branchId:'2'}]}]}, {plans:[{stops:[{...stop,id:'unknown'}]}]},
    {plans:[{stops:[{...stop,pickups:[{...line,reportedStock:10}]}]}]},
    {plans:[{stops:[{...stop,pickups:[{...line,sellerId:'b'}]}]}]},
  ]) await assert.rejects(check(changes), assert.AssertionError);
  for (const changes of [{sellerId:'b'}, {sku:'33'}, {requestedQuantity:2}, {localStatus:'lookup_failed'}]) {
    await assert.rejects(check({}, tables, () => ({retailerId, status:'partial', offers:[{...source,...changes}]})), assert.AssertionError);
  }
  await assert.rejects(check({}, [tables[0], {rows:[{...tables[1].rows[0], closestConfirmed:true}]}]), assert.AssertionError);
});
