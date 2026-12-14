import test from 'node:test';
import assert from 'node:assert/strict';
import {basketGenericOutcomes} from '../src/basket-generics.js';
import {planSelectedBaskets} from '../src/named-baskets.js';
import {shoppingReply, toolReply} from '../src/server.js';

const items = [
  {query:'Marca alfa 10 mg', brand:'Alfa', includeGenerics:false},
  {query:'Marca beta 5 mg', brand:'Beta', includeGenerics:true},
];
const brand = {sku:'11', type:'Referência', name:'Marca beta 5 mg'};
const generic = {sku:'12', type:'Genérico', name:'Ingrediente beta 5 mg genérico'};
const ids = ['drogasil','paguemenos','drogariasaopaulo'];

test('the basket answers the authorized generic question before a long itinerary or JSON payload', async () => {
  const observed = [];
  const data = await planSelectedBaskets({retailers:ids, origin:{zipcode:'01001000'}, items}, {
    clarify:async () => [], plan: async (id, lines) => {
      observed.push([id, lines.map(line=>line.includeGenerics)]);
      if (id === 'drogariasaopaulo') throw new Error('catalog offline');
      const table = id === 'drogasil' ? {status:'incomplete_presentation',missingFields:['dosage_form'],
        rows:[brand], requestedBrandSkus:['11']} : {status:'matches',choices:[
          {...brand,role:'requested'}, {...generic, role:'generic'}]};
      return {status:'unfilled',tables:[{status:'no_match'},table]};
    },
  });
  for (const id of ids) assert.ok(observed.some(([chain,flags]) => chain === id && flags.join() === 'false,true'));
  const [summary] = data.genericOutcomes;
  assert.equal(data.genericOutcomes.length,1);
  assert.equal(summary.query,items[1].query);
  assert.deepEqual(summary.retailers,[
    {retailer:ids[0],status:'incomplete_presentation',missingFields:['dosage_form']},
    {retailer:ids[1],status:'verified',names:[generic.name]},
    {retailer:ids[2],status:'lookup_failed'},
  ]);
  const reply = shoppingReply(toolReply('plan_purchase',{},data));
  const first = reply.content[0].text.split('\n')[0];
  for (const word of ['Genéricos para Marca beta','faltam dados','Pague Menos',generic.name,'a consulta falhou'])
    assert.ok(first.includes(word),word);
  assert.ok(!first.includes('Marca alfa'));
  assert.deepEqual(JSON.parse(reply.content[1].text),reply.structuredContent);
});

test('catalog equivalence survives a stock miss and a partial source search', () => {
  const partial = {status:'partial',choices:[{...generic,role:'generic'}]};
  const complete = {status:'matches',rows:[],unavailable:[generic],requestedBrandSkus:['11']};
  const r = basketGenericOutcomes({results:[
    {retailerId:'drogasil',tables:[complete]},
    {retailerId:'paguemenos',tables:[partial]},
  ]},[items[1]])[0].retailers;
  assert.deepEqual(r.map(x=>[x.status,x.names]),[['verified',[generic.name]],['partial',[generic.name]]]);
});

test('an ambiguous candidate, a brand-only match and a separately comparable product are distinct outcomes', () => {
  const results = [
    {retailerId:ids[0],tables:[{status:'ambiguous',candidates:[generic]}]},
    {retailerId:ids[1],tables:[{status:'matches',choices:[{...generic,role:'requested'}]}]},
    {retailerId:ids[2],tables:[{status:'presentation_comparison',registeredPresentation:{},comparisonOptions:[generic]}]},
  ];
  assert.deepEqual(basketGenericOutcomes({results},[items[1]])[0].retailers.map(r=>r.status),
    ['needs_choice','no_verified_generic','comparison_only']);
});

test('an explicit product selection limits the claim to its chain and hides numeric query text', () => {
  const tables=[{status:'incomplete_presentation'}];
  const data={results:ids.slice(0,2).map(retailerId=>({retailerId,tables}))};
  const [line]=basketGenericOutcomes(data,[{...items[1],selectedSkus:{paguemenos:'41'}}]);
  assert.deepEqual(line.retailers.map(r=>r.status),['incomplete_presentation','selected_pack']);
  const [numeric]=basketGenericOutcomes(data,[{query:'999999', includeGenerics:true}]);
  assert.equal(numeric.query,'Item 1');
  assert.deepEqual(basketGenericOutcomes({status:'needs_generic_preference',pendingBrands:['B']},items),[]);
});
