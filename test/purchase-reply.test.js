import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compactPurchaseReply, groupHours} from '../src/purchase-reply.js';
import {shoppingReply} from '../src/server.js';
import {observations} from '../src/monitoring.js';

const week = (closes = '22:00:00') => [0,1,2,3,4,5,6].map(dayOfWeek =>
  ({dayOfWeek, opens:dayOfWeek ? '07:00:00' : '08:00:00', closes}));
const pickup = (n, changes = {}) => ({channel:'pickup-in-point', service:'Retire em Loja ('+n+')', feeBRL:0,
  shippingEstimate:'60m', shippingEstimateDate:'2026-01-02T10:00:00-03:00', pickupHours:week(), directoryBranchId:String(n),
  bannerSource:'retailer_directory', distance:{basis:'driving',provider:'google',straightLineKm:n,drivingKm:n+1,drivingMin:n+5,trafficApplied:false},
  rankKm:n+1, pickupPointId:'loja-'+n, branch:'Loja '+n, distanceKm:n,
  address:{addressType:'pickup',receiverName:null,addressId:'x'+n,isDisposable:true,postalCode:'00000-000',city:'Cidade',
    state:'SP',country:'BRA',street:'Rua '+n,number:String(n),complement:'',geoCoordinates:[-46,-23]}, ...changes});
const delivery = {channel:'delivery', service:'Expressa', feeBRL:9.9, shippingEstimate:'2h', pickupPointId:null, branch:null, address:null};
const offer = (sku, methods, changes = {}) => ({retailer:'Pague Menos', retailerId:'paguemenos', sku, gtin:'789000000000'+sku, sellerId:'1',
  seller:'Pague Menos', name:'Exemplo '+sku, itemName:'Exemplo '+sku, currentPrice:10+Number(sku), listPrice:20, currency:'BRL',
  categoryPaths:['/Medicamentos/Exemplo/'], sourceUrl:'https://example.invalid/api/'+sku, productUrl:'https://example.invalid/'+sku,
  priceScope:'verified_for_cep', observedAt:'2026-01-02T09:00:00Z', localStatus:'available', requestedQuantity:1,
  branchQuantity:null, closestQuotedPickup:methods.find(m => m.pickupPointId) ?? null, methods, ...changes});
const reply = data => ({content:[{type:'text',text:'Resumo'},{type:'text',text:JSON.stringify(data)}], structuredContent:data});
const plans = [{stopCount:1,totalBRL:11,stops:[{retailerId:'paguemenos',id:'loja-1',rankKm:2,distanceKm:1,pickups:[{item:0,sku:'1'}]}]}];

function basket() {
  const choices = ['1','2','3'].map(sku => offer(sku,[...[1,2,3,4].map(n => pickup(n)),delivery]));
  return {scope:'chain', checkedRetailers:['drogasil','paguemenos'], crossRetailerPlans:{status:'complete',plans},
    genericOutcomes:[{item:0,status:'found'}], results:[
      {retailerId:'drogasil',status:'matches',tables:[{query:'Exemplo',rows:[{sku:'9',store:{id:'5',quantity:3,distanceKm:2},referencePriceBRL:12}]}]},
      {retailerId:'paguemenos',status:'matches',pickupPlans:{status:'complete',plans},
        tables:[{query:'Exemplo',status:'matches',choices,verifiedChoices:structuredClone(choices)}]},
    ]};
}

// Follow the ids the way a client does.
function quotes(group, row) {
  return row.methods.flatMap(({pickupPointIds, deliveryOptionIds, ...quote}) => [
    ...(pickupPointIds ?? []).map(id => ({...group.pickupPoints.find(p => p.pickupPointId === id), ...quote})),
    ...(deliveryOptionIds ?? []).map(id => ({...group.deliveryOptions.find(d => d.deliveryOptionId === id), ...quote})),
  ]);
}

test('every quote keeps its price, fee, estimate, branch, address, distance and opening hours', () => {
  const data = basket(), before = structuredClone(data);
  const {structuredContent:short} = compactPurchaseReply(reply(data));
  assert.deepEqual(data, before, 'the planner result is not modified');
  const group = short.results[1], [table] = group.tables;
  for (const [i, row] of table.choices.entries()) {
    const original = before.results[1].tables[0].choices[i];
    for (const field of ['sku','gtin','sellerId','name','currentPrice','listPrice','productUrl','localStatus','branchQuantity']) {
      assert.deepEqual(row[field], original[field], field);
    }
    for (const field of ['seller','priceScope','observedAt']) assert.equal(row[field] ?? table.allChoices[field], original[field]);
    assert.equal(row.closestPickupPointId, 'loja-1');
    const all = quotes(group, row);
    assert.equal(all.length, original.methods.length);
    for (const method of original.methods.filter(m => m.pickupPointId)) {
      const quote = all.find(q => q.pickupPointId === method.pickupPointId);
      for (const field of ['feeBRL','shippingEstimate','shippingEstimateDate','branch','distanceKm','directoryBranchId']) {
        assert.equal(quote[field], method[field], field);
      }
      assert.deepEqual(quote.address, {postalCode:'00000-000',city:'Cidade',state:'SP',street:method.address.street,number:method.address.number});
      const {provider, trafficApplied, ...distance} = method.distance;
      assert.deepEqual(quote.distance, distance);
      const days = quote.pickupHours.flatMap(({dayOfWeek, ...times}) => dayOfWeek.map(day => ({dayOfWeek:day, ...times})));
      assert.deepEqual(days.sort((a,b) => a.dayOfWeek-b.dayOfWeek), method.pickupHours);
    }
    const home = all.find(q => q.channel === 'delivery');
    assert.deepEqual([home.service,home.feeBRL,home.shippingEstimate], ['Expressa',9.9,'2h']);
  }
  assert.deepEqual(short.results[0], before.results[0], 'Drogasil branch stock rows are unchanged');
  assert.deepEqual(short.genericOutcomes, before.genericOutcomes);
});

test('the reply is much smaller and both copies of it agree', () => {
  const data = basket(), full = reply(data), short = compactPurchaseReply(full);
  assert.equal(short.content[0].text, 'Resumo');
  assert.deepEqual(JSON.parse(short.content[1].text), short.structuredContent);
  assert.ok(short.content[1].text.length < full.content[1].text.length * 0.4,
    short.content[1].text.length+' of '+full.content[1].text.length);
});

test('fees, estimates or hours that differ for one offer stay with that offer', () => {
  const data = basket();
  const [first, second] = data.results[1].tables[0].choices;
  first.methods = [pickup(1), pickup(2,{feeBRL:5}), pickup(3,{shippingEstimate:'1d'})];
  second.methods = [pickup(1,{pickupHours:week('18:00:00')})];
  const group = compactPurchaseReply(reply(data)).structuredContent.results[1];
  const [a, b] = group.tables[0].choices.map(row => quotes(group,row));
  assert.deepEqual(a.map(q => [q.pickupPointId,q.feeBRL,q.shippingEstimate]),
    [['loja-1',0,'60m'],['loja-2',5,'60m'],['loja-3',0,'1d']]);
  assert.equal(a[0].pickupHours[0].closes, '22:00:00');
  assert.equal(b[0].pickupHours[0].closes, '18:00:00');
});

test('identical plans and choices are written once, different ones stay', () => {
  const same = compactPurchaseReply(reply(basket())).structuredContent;
  assert.deepEqual(same.results[1].pickupPlans, {status:'complete',sameAs:'crossRetailerPlans'});
  assert.equal(same.crossRetailerPlans.plans[0].stops[0].distanceKm, 1);
  assert.ok(!('verifiedChoices' in same.results[1].tables[0]));
  const data = basket();
  data.results[1].pickupPlans = {status:'complete',plans:[{...plans[0],totalBRL:99}]};
  data.results[1].tables[0].verifiedChoices = [];
  const other = compactPurchaseReply(reply(data)).structuredContent.results[1];
  assert.equal(other.pickupPlans.plans[0].totalBRL, 99);
  assert.deepEqual(other.tables[0].verifiedChoices, []);
});

test('one selected retailer uses the same shape as a group', () => {
  const products = [offer('1',[pickup(1),pickup(2)]), offer('2',[pickup(2)])];
  const data = {retailerId:'paguemenos',status:'matches',planningScope:'one_pack_alternatives',products,
    tables:[{query:'Exemplo',status:'matches'}]};
  const short = compactPurchaseReply(reply(data)).structuredContent;
  assert.ok(!('products' in short));
  assert.deepEqual(short.tables[0].choices.map(row => quotes(short,row).map(q => q.branch)), [['Loja 1','Loja 2'],['Loja 2']]);
});

test('monitoring reads the full result', () => {
  const args = {retailers:['drogasil','paguemenos'],items:[{query:'Exemplo 1 mg'}]}, data = basket();
  delete data.genericOutcomes;
  const {structuredContent} = compactPurchaseReply(shoppingReply(reply(data),args));
  assert.deepEqual(observations('plan_purchase',args,structuredContent), observations('plan_purchase',args,data));
});

test('questions and plan-only replies pass through unchanged', () => {
  for (const data of [{status:'needs_generic_preference',question:'?'}, {scope:'chain',reply:'Um plano',crossRetailerPlans:{plans}}]) {
    const response = reply(data);
    assert.equal(compactPurchaseReply(response), response);
  }
});

test('days are grouped only when both times match', () => {
  assert.deepEqual(groupHours([{dayOfWeek:1,opens:'7',closes:'9'},{dayOfWeek:2,opens:'7',closes:'8'},{dayOfWeek:3,opens:'7',closes:'9'}]),
    [{dayOfWeek:[1,3],opens:'7',closes:'9'},{dayOfWeek:[2],opens:'7',closes:'8'}]);
  assert.equal(groupHours(null), null);
});
