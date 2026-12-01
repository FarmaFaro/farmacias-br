import assert from 'node:assert/strict';
import test from 'node:test';
import { searchCatalog, comparePrices, retailerIds, schemas } from '../src/index.js';
import { compareBaskets } from '../src/baskets.js';
const gtin='7899547543766', zipcode='01001000';
for(let mask=1;mask<8;mask++) {
  const retailers=retailerIds.filter((_,i)=>mask&(1<<i));
  for (const location of [{zipcode}, {coordinates:{latitude:0, longitude:-44}}]) {
    const origin = location.coordinates ?? zipcode;
    const priceScope = location.coordinates ? 'verified_for_coordinates' : 'verified_for_cep';
    test(priceScope+' selected search, price sources and complete basket: '+retailers.join(', '),async()=>{
      const searched=[],resolved=[],quoted=[];
      const sources=Object.fromEntries(retailerIds.map((id,i)=>{
        const row={gtin,sku:String(i+1),name:'Exemplo 750 mg 20 comprimidos',sellerId:'1',currentPrice:10-i};
        return [id,{name:id,search:async()=>{searched.push(id);return [row]},byGtin:async()=>{resolved.push(id);return [row]},
          product:async sku=>{assert.equal(sku,row.sku);return [row]},
          basket:async (lines,place)=>{assert.deepEqual(place,origin);quoted.push(id);return lines.map(l=>({...row,priceScope,requestedQuantity:l.quantity,localStatus:'available',methods:[]}));}}];
      }));
      await searchCatalog({query:'Exemplo',retailers},sources,async () => []);
      assert.deepEqual(searched,retailers);
      await comparePrices({query:gtin,retailers,...location},{sources,compare:async (_,opts)=>{
        assert.deepEqual(opts.coordinates ?? opts.zipcode,origin);
        assert.equal(opts.includeDrogasil,retailers.includes('drogasil'));
        assert.deepEqual(opts.retailers.map(p=>p.name),retailers.filter(id=>id!=='drogasil'));
        return {status:'matched'};
      }});
      const d=await compareBaskets({items:[{gtin,quantity:2}],retailers,...location},sources,async (items,options)=>{
        assert.deepEqual(options.origin,location.coordinates ?? {zipcode});
        quoted.push('drogasil');
        assert.deepEqual(items,[{query:'1',selectedSku:'1',quantity:2}]);
        return {status:'complete',plans:[]};
      });
      assert.deepEqual(resolved,retailers); assert.deepEqual(quoted,retailers);
      assert.deepEqual(d.results.map(r=>r.retailerId),retailers);
      assert.ok(d.results.every(r=>r.priceScope===(r.retailerId==='drogasil'?'catalog_reference':priceScope)));
      assert.deepEqual(d.rankedProductSubtotals.map(r=>r.retailerId),retailers.filter(id=>id!=='drogasil').reverse());
    });
  }
}

test('online prices need no origin and local baskets require one complete origin', () => {
  for (const [schema,args] of [[schemas.prices,{query:'produto'}],
    [schemas.basket,{retailer:'paguemenos',items:[{sku:'2'}]}],
    [schemas.baskets,{retailers:['drogasil'],items:[{gtin}]}]]) {
    const coordinates = {latitude:0,longitude:0};
    assert.ok(schema.safeParse({...args,coordinates}).success);
    assert.equal(schema.safeParse(args).success, schema === schemas.prices);
    for (const invalid of [{zipcode,coordinates},{coordinates:{latitude:0}},{coordinates:{latitude:0,longitude:181}}]) {
      assert.equal(schema.safeParse({...args,...invalid}).success,false);
    }
  }
});

test('an available basket without prices verified at the requested location stays out of the ranking', async () => {
  const coordinates = {latitude:0,longitude:-44};
  const offer = {gtin, sku:'2', sellerId:'1', name:'Exemplo 750 mg 20 comprimidos'};
  const paguemenos = {byGtin:async()=>[offer], product:async()=>[offer], basket:async()=>[
    {...offer, localStatus:'available', methods:[], priceScope:'anonymous_online', requestedQuantity:1, currentPrice:5}
  ]};
  const result = await compareBaskets({items:[{gtin,quantity:1}],retailers:['paguemenos'],coordinates},{paguemenos});
  assert.equal(result.results[0].status,'fulfillable');
  assert.equal(result.results[0].priceScope,'unconfirmed');
  assert.deepEqual(result.rankedProductSubtotals,[]);
});

test('price questions use the named retailer or ask which pharmacy owns a local selection', async () => {
  const name = 'Paracetamol 750 mg 20 comprimidos';
  const local = '41283';
  const calls = [];
  const sources = Object.fromEntries(retailerIds.map(id => [id, {
    name:id, product:async sku => {
      calls.push([id,sku]);
      return [{sku,gtin,name}];
    },
  }]));
  const compare = async (reference, options) => {
    calls.push([reference, options.retailers.map(source => source.name), options.includeDrogasil]);
    return {status:'matched'};
  };
  for (const retailers of [undefined,['paguemenos','drogariasaopaulo']]) {
    const result = await comparePrices({query:local,retailers},{sources,compare});
    assert.equal(result.status,'requires_retailer');
    assert.match(result.question,/qual farmácia/i);
    assert.doesNotMatch(result.question,/41283|c[oó]digo|SKU|GTIN|EAN/i);
    assert.deepEqual(calls,[]);
  }
  for (const id of retailerIds) {
    const targets = id === 'drogasil' ? [] : [id];
    await comparePrices({query:local,retailers:[id]},{sources,compare});
    assert.deepEqual(calls.splice(0),[[id,local],[gtin,targets,id === 'drogasil']]);
    await comparePrices({query:name,retailer:id},{sources,compare});
    assert.deepEqual(calls.splice(0),[[name,targets,id === 'drogasil']]);
  }
  await comparePrices({query:local,retailer:'drogasil',retailers:['paguemenos']},{sources,compare});
  assert.deepEqual(calls,[['drogasil',local],[gtin,['paguemenos'],false]]);
  for (const codes of [[null],['12345'],[gtin,null],[gtin,'7891058002602']]) {
    sources.paguemenos.product = async sku => codes.map(gtin => ({sku,gtin,name}));
    const result = await comparePrices({query:local,retailer:'paguemenos'},{sources,compare:assert.fail});
    assert.equal(result.status,'unconfirmed_gtin');
  }
});

test('a conflicting barcode leaves the basket open for clarification in either retailer order',async () => {
  const providers = ['paguemenos','drogariasaopaulo'];
  const calls = [];
  const sources = Object.fromEntries(providers.map((id,i)=>[id,{
    byGtin:async()=>[{gtin,name:'Exemplo 2 mg '+(i ? 30 : 20)+' comprimidos',sku:'44',sellerId:'1'}],
    basket:async()=>{calls.push(id);return []},
  }]));
  for (const retailers of [providers,[...providers].reverse()]) {
    const result=await compareBaskets({items:[{gtin,quantity:1}],retailers,zipcode},sources);
    assert.deepEqual(result.rankedProductSubtotals,[]);
    for (const group of result.results) {
      assert.equal(group.pending[0].status,'presentation_unconfirmed');
      assert.equal(group.pending[0].candidates.length,2);
      assert.match(group.pending[0].question,/qual delas/i);
    }
  }
  assert.deepEqual(calls,[]);
});

test('a chosen pharmacy pack reaches the price comparison with its name, quantity and retailer',async () => {
  const selected={sku:'42',gtin,name:'Exemplo 2 mg 20 comprimidos',facts:{Quantidade:['20 unidades']}};
  const sources={paguemenos:{name:'Pague Menos',product:async()=>[selected]},drogariasaopaulo:{name:'Drogaria São Paulo'}};
  const args={query:'42',retailer:'paguemenos',retailers:['drogariasaopaulo']};
  await comparePrices(args,{sources,compare:async (q,options)=>{
    assert.equal(q,gtin);
    assert.equal(options.referenceProduct.name,selected.name);
    assert.deepEqual(options.referenceProduct.facts,selected.facts);
    assert.equal(options.referenceProduct.retailer,'Pague Menos');
    assert.deepEqual(options.retailers,[sources.drogariasaopaulo]);
    return {status:'matched'};
  }});
  sources.paguemenos.product=async()=>[selected,{...selected,name:'Exemplo 2 mg 30 comprimidos',facts:{}}];
  assert.equal((await comparePrices(args,{sources,compare:assert.fail})).status,'presentation_unconfirmed');
});

test('a shopper can choose one of the disputed basket packs and refresh it by retailer and product',async () => {
  const ids=['paguemenos','drogariasaopaulo'];
  const row={sku:'44',gtin,name:'Exemplo 2 mg 20 comprimidos',sellerId:'1',currentPrice:10};
  const other={...row,name:'Exemplo 2 mg 30 comprimidos'};
  const calls=[];
  const sources=Object.fromEntries(ids.map((id,i)=>[id,{
    byGtin:async()=>[i ? other : row], product:async()=>[i ? other : row],
    basket:async lines=>{calls.push(id);return [{...row,requestedQuantity:lines[0].quantity,priceScope:'verified_for_cep',
      localStatus:'available',methods:[]}];},
  }]));
  const args={items:[{gtin,quantity:2,selectedPack:{retailer:ids[0],sku:'44'}}],retailers:ids,zipcode};
  assert.deepEqual(schemas.baskets.parse(args),args);
  assert.equal(schemas.baskets.safeParse({...args,retailers:[ids[1]]}).success,false);
  const chosen=await compareBaskets(args,sources);
  assert.deepEqual(calls,[ids[0]]);
  assert.equal(chosen.results[0].status,'fulfillable');
  assert.equal(chosen.results[1].pending[0].status,'no_verified_pack');
  sources.paguemenos.byGtin=async()=>[];
  const refreshed=await compareBaskets(args,sources);
  assert.ok(refreshed.results.every(group=>group.pending[0].status==='selected_pack_unavailable'));
  assert.deepEqual(calls,[ids[0]]);
});

test('named source and target pharmacies share a price request, including unresolved source presentations',async () => {
  const args={query:'Exemplo 2 mg',retailer:'paguemenos',retailers:['drogariasaopaulo']};
  const row={sku:'45',name:'Exemplo 2 mg 20 comprimidos',gtin};
  const sources={paguemenos:{name:'Pague Menos',product:async key=>{assert.equal(key,row.sku);return [row];}},
    drogariasaopaulo:{name:'Drogaria São Paulo'}};
  for (const [status,products] of [['matches',[row]],['matches',[row,{...row,sku:'46'}]],['no_match',[]],['partial',[row]]]) {
    let called=0;
    const result=await comparePrices(args,{sources,comparePartner:async (input,provider)=>{
      assert.deepEqual(input,{query:args.query,retailer:args.retailer,includeGenerics:false});
      assert.equal(provider,sources.paguemenos);
      return {status,products};
    },compare:async (q,opts)=>{
      called++;
      assert.equal(q,gtin);
      assert.equal(opts.referenceProduct.sku,row.sku);
      assert.deepEqual(opts.retailers,[sources.drogariasaopaulo]);
      assert.equal(opts.includeDrogasil,false);
      return {status:'matched'};
    }});
    assert.equal(called,status==='matches' && products.length===1 ? 1 : 0);
    assert.equal(result.status,called?'matched':status==='matches'?'choose_reference':status);
  }
});
