import test from 'node:test';
import assert from 'node:assert/strict';
import {planSelectedBaskets as runPlan} from '../src/named-baskets.js';

const planSelectedBaskets = (args, deps) => runPlan(args, {clarify:async () => [], ...deps});

const ids=['drogasil','paguemenos','drogariasaopaulo'];
const items=['A','B','C'].map(query => ({query,brand:query,includeGenerics:false}));
const origin={latitude:-13,longitude:-44};
const drug = (offers, lines) => ({tables:lines.map(({query}) => ({label:query,rows: offers[query] ? [{
  sku:query,name:query,referencePriceBRL:offers[query],store:{id:'1',quantity:2,distanceKm:1}}] : []}))});
const partner = (offers,lines) => {
  const rows=lines.map(line=>offers[line.query]);
  const items=lines.map(({query,quantity=1},i) => {
    const [price,point,channel] = rows[i] ?? [];
    return {name:query,sku:query,requestedQuantity:quantity,currentPrice:price,localStatus:'available',
      methods:[{channel:channel ?? 'pickup-in-point',pickupPointId:point,branch:point,distanceKm:1}]};
  });
  const ids=items.map(p=>p.methods[0].pickupPointId);
  return {tables:lines.map(({query},i)=>({query,status:rows[i]?'matches':'no_match',choices:rows[i]?[items[i]]:[]})),
    ...(rows.every(Boolean) && {items,commonPickupPoints:ids.every(id=>id===ids[0])?[{id:ids[0]}]:[]})};
};
const report=(lines,providers,retailers=ids)=>planSelectedBaskets({origin,items:lines,retailers},
  {resolve:assert.fail,plan:async(id,subset)=>providers[id](subset)});

test('three exclusive brands complete a basket in three stores with one shared origin',async()=>{
  const r=await report(items,{drogasil:lines=>drug({A:10},lines),paguemenos:lines=>partner({B:[5,'b']},lines),
    drogariasaopaulo:lines=>partner({C:[4,'c']},lines)});
  assert.deepEqual(r.completeRetailers,[]);
  const [p]=r.crossRetailerPlans.plans;
  assert.deepEqual([p.objective,p.stopCount,p.totalBRL],['both',3,19]);
  assert.deepEqual(p.stops.map(s=>[s.retailerId,s.pickups[0].item]).sort((a,b)=>a[1]-b[1]),ids.map((id,i)=>[id,i]));
});

test('one-stop price and two-chain savings use properly quoted products',async()=>{
  const r=await report(items.slice(0,2),{drogasil:lines=>drug({A:5,B:8},lines),
    paguemenos:lines=>partner({A:[7,'one'],B:[4,'one']},lines)},ids.slice(0,2));
  assert.deepEqual(r.crossRetailerPlans.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,11],[2,9]]);
  assert.deepEqual(r.crossRetailerPlans.comparison,{savingsBRL:2,extraStops:1});
});

test('a joint pickup absent from the individual rows can minimize stops in a four-item cross-chain basket',async()=>{
  const {shoppingReply,toolReply}=await import('../src/server.js');
  const lines=['A','B','C','D'].map(query=>({query,brand:query,includeGenerics:false}));
  for (const retailer of ['paguemenos','drogariasaopaulo']) {
    const lookup = subset => {
      const joint = subset.map(line=>line.query).join('') === 'ACD';
      const offers = Object.fromEntries(subset.map(({query})=>[
        query,[joint ? 3 : 2,joint ? 'Centro' : 'Filial '+query,query==='B' ? 'delivery' : 'pickup-in-point'],
      ]));
      const result = partner(offers,subset);
      for (const product of result.items) {
        for (const method of product.methods) {
          method.address = {geoCoordinates:[origin.longitude + 0.01,origin.latitude]};
        }
      }
      return result;
    };
    const args={origin,items:lines,retailers:['drogasil',retailer]};
    const result=await planSelectedBaskets(args,{
      resolve:assert.fail,
      plan:async(id,subset)=>id===retailer ? lookup(subset) : {
        branchChoices:subset.map(({query})=>query==='B' ? [{
          name:query,sku:'b',packs:1,unitPriceBRL:6,
          store:{id:'b',name:'Loja B',quantity:1,distanceKm:1,coordinates:origin},
        }] : []),
      },
    });
    const {plans,comparison,searchLimited}=result.crossRetailerPlans;
    assert.deepEqual(result.completeRetailers,[]);
    assert.equal(searchLimited,false);
    assert.deepEqual(plans.map(p=>[p.stopCount,p.totalBRL]),[[2,15],[4,12]]);
    const jointStop=plans[0].stops.find(stop=>stop.retailerId===retailer);
    assert.equal(jointStop.name,'Centro');
    assert.deepEqual(jointStop.pickups.map(p=>[p.item,p.evidence]),[[0,'quoted_pickup'],[2,'quoted_pickup'],[3,'quoted_pickup']]);
    assert.equal(comparison.savingsBRL,3);
    assert.equal(comparison.extraStops,2);
    const km=s=>s.rankKm??s.distanceKm??Infinity;
    assert.ok(plans.every(p=>!('roundTripKm' in p)&&p.stops.every((s,i,all)=>i===0||km(all[i-1])<=km(s))),'stops nearest first');
    const reply=shoppingReply(toolReply('plan_purchase',args,result));
    assert.equal(reply.structuredContent.nextAction,'answer_with_plan');
    assert.match(reply.content[0].text,/Centro/);
    assert.match(reply.content[0].text,/3,00.*2 paradas a mais/);
  }
});

test('separate pickup points in one chain count as two, even with an unknown price',async()=>{
  const r=await report(items.slice(0,2),{drogasil:lines=>drug({},lines),
    paguemenos:lines=>partner({A:[null,'one'],B:[7,'two']},lines)},ids.slice(0,2));
  assert.deepEqual(r.crossRetailerPlans.plans.map(p=>[p.stopCount,p.totalBRL,p.objective]),[[2,null,'fewest_stores']]);
});

test('delivery, failed lookups and individually quoted repeated lines do not prove joint pickup',async()=>{
  for(const scenario of ['delivery','failure','repeat']){
    const lines=scenario==='repeat' ? [items[0],items[0]] : items.slice(0,2);
    const r=await report(lines,{drogasil:subset=>drug({},subset),paguemenos:subset=>{
      if(scenario==='failure' && subset.length===1) throw Error('offline');
      return partner({A:[5,'one'],B:[3,'two',scenario==='delivery'?'delivery':'pickup-in-point']},subset);
    }}, ids.slice(0,2));
    if(scenario==='failure') assert.ok(r.crossRetailerPlans.lookupFailures.length);
    assert.equal(r.crossRetailerPlans.status,'no_complete_plan_verified');
  }
});

test('repeated packs at a shared partner point require a quote for the sum',async()=>{
  for(const available of [true,false]){
    const asked=[];
    const result=await report([items[0],{...items[0],quantity:2}],{
      drogasil:lines=>drug({},lines),
      paguemenos:lines=>{
        const r=partner({A:[5,'one']},lines);
        for(const p of r.items??[]) p.sellerId='1';
        if(lines[0].selectedSku) {
          asked.push(lines[0].quantity);
          if(!available) r.items[0].localStatus='unavailable';
        }
        return r;
      },
    },ids.slice(0,2));
    assert.deepEqual(asked,[3]);
    const [p]=result.crossRetailerPlans.plans;
    if(available) assert.deepEqual([p.stopCount,p.totalBRL,p.stops[0].pickups.map(i=>i.packs)],[1,15,[1,2]]);
    else assert.equal(p,undefined);
  }
});

test('each stop is the branch nearest the origin, with no round trip',async()=>{
  const r=await report(items.slice(0,2),{
    drogasil:()=>({branchChoices:[[-0.01,0.011].map((longitude,i)=>({
      sku:'a',name:'A',packs:1,unitPriceBRL:5,
      store:{id:String(i+1),name:i?'along the route':'opposite direction',coordinates:{latitude:0,longitude},
        quantity:1,distanceKm:i?1.22:1.11}})),[]]}),
    paguemenos:lines=>{
      const r=partner({B:[4,'b']},lines);
      for(const p of r.items??[]) for(const m of p.methods){
        m.address={geoCoordinates:[0.012,0]};m.distanceKm=1.33;
      }
      return r;
    },
  },ids.slice(0,2));
  const [plan]=r.crossRetailerPlans.plans;
  assert.equal(plan.stops.find(s=>s.retailerId==='drogasil').name,'opposite direction');
  assert.deepEqual(plan.stops.map(s=>s.retailerId),['drogasil','paguemenos'],'nearest first');
  assert.equal('roundTripKm' in plan,false);
  assert.equal('routeExactAmongChosenStops' in plan,false);
});

test('the first MCP text block gives the complete trip before bulky retailer details',async()=>{
  const {shoppingReply,toolReply}=await import('../src/server.js');
  const r=await report(items,{drogasil:lines=>drug({A:10},lines),paguemenos:lines=>partner({B:[5,'b']},lines),
    drogariasaopaulo:lines=>partner({C:[4,'c']},lines)});
  for (const stop of r.crossRetailerPlans.plans[0].stops) {
    if (stop.retailerId==='paguemenos') stop.pickups[0].shippingEstimateDate='2026-05-12T14:10:00-03:00';
  }
  const reply=shoppingReply(toolReply('plan_purchase',{},r));
  assert.equal(reply.structuredContent.nextAction,'answer_with_plan');
  assert.equal(reply.structuredContent.crossRetailerPlans.plans[0].stopCount,3);
  assert.match(reply.content[0].text,/Cesta completa.*\n.*3 lojas/);
  assert.match(reply.content[0].text,/previsão de retirada: 12\/05\/2026 às 14:10 \(UTC-03:00\)/);
  for(const name of ['Drogasil','Pague Menos','Drogaria São Paulo']) assert.ok(reply.content[0].text.includes(name));
});

for (const retailer of ids.slice(1)) {
  test(retailer+' ranks pickups in named, single-selection and mixed MCP baskets',async()=>{
    const lines=items.slice(0,2);
    const plan=async (id,subset)=>{
      if (id!==retailer) return drug({},subset);
      const joint=subset.length>1;
      return partner({A:[joint?8:4,joint?'shared':'first'],B:[joint?8:4,joint?'shared':'second']},subset);
    };
    const {shoppingReply,toolReply}=await import('../src/server.js');
    for(const scope of [{retailer},{retailers:[retailer]},{retailers:['drogasil',retailer]}]) {
      const args={...scope,origin,items:lines};
      const result=await planSelectedBaskets(args,{plan,resolve:assert.fail});
      const pickup=(result.results?.find(r=>r.retailerId===retailer) ?? result).pickupPlans;
      assert.deepEqual(pickup.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,16],[2,8]]);
      if (result.results) assert.ok(result.completeRetailers.includes(retailer));
      const text=shoppingReply(toolReply('plan_purchase',args,result)).content[0].text;
      assert.match(text,/Cesta completa/);
      assert.match(text,/Economia de/);
    }
  });
}

test('overlapping assortments can fill the same basket with two of the three retailers',async()=>{
  // A is sold by two chains, B by the second, and C by the third.
  // Adding a chain must preserve the already feasible two-stop itinerary.
  for (let mask=1; mask<8; mask++) {
    const selected=ids.filter((_,i)=>mask & (1<<i));
    const called=new Set();
    const result=await planSelectedBaskets({items,origin,retailers:selected},{
      plan:async (id,lines)=>{
        called.add(id);
        if (id === 'drogasil') return drug({A:10},lines);
        return partner(id === 'paguemenos' ? {B:[3,'b']} : {A:[8,'ac'],C:[5,'ac']},lines);
      },resolve:assert.fail,
    });
    assert.deepEqual([...called].sort(),[...selected].sort());
    const solution=result.crossRetailerPlans ?? result.results[0].pickupPlans;
    const full=solution?.plans.find(p=>p.stops.flatMap(s=>s.pickups).length===items.length);
    assert.equal(Boolean(full),selected.includes('paguemenos') && selected.includes('drogariasaopaulo'),selected.join(','));
    if (full) {
      assert.deepEqual([full.stopCount,full.totalBRL],[2,16]);
      assert.deepEqual(full.stops.find(s=>s.retailerId==='drogariasaopaulo').pickups.map(p=>p.item),[0,2]);
    }
  }
});

test('route-only MCP replies keep confirmed baskets and withhold unquoted combinations of table rows', async () => {
  const {shoppingReply,toolReply} = await import('../src/server.js');
  const {observations} = await import('../src/monitoring.js');
  const r = await report(items, {
    drogasil:lines => drug({A:10},lines),
    paguemenos:lines => partner({B:[5,'Centro']},lines),
    drogariasaopaulo:lines => partner({C:[4,'Estação']},lines),
  });
  // A quote for an individual item cannot establish that several items can be picked up together.
  r.optionTables[0].rows.push({name:'Oferta individual avulsa',store:'Loja isolada',price:1});
  r.results[0].catalogMisses = [{item:2,name:'Terceiro item',retailerId:'drogasil',reason:'no_match'}];
  const args = {items,retailers:ids,focus:'plans'};
  const raw = toolReply('plan_purchase',args,r);
  const full = shoppingReply(raw);
  const reply = shoppingReply(raw,args);
  assert.equal(reply.structuredContent.focus,'plans');
  assert.equal(reply.structuredContent.nextAction,'answer_with_plan');
  assert.deepEqual(reply.content,[{type:'text', text:reply.structuredContent.reply}]);
  assert.match(reply.content[0].text,/3 lojas, subtotal estimado de R.\s*19,00/);
  assert.match(reply.content[0].text,/estoque na filial/);
  assert.match(reply.content[0].text,/retirada oferecida/);
  assert.match(reply.content[0].text,/Terceiro item.*Drogasil/);
  assert.doesNotMatch(JSON.stringify(reply),/Oferta individual avulsa|Loja isolada|optionTables|Limite a resposta|Apresente o plano|Aguarde um pedido/);
  assert.equal(full.structuredContent.optionTables[0].rows.at(-1).name,'Oferta individual avulsa');
  assert.deepEqual(observations('plan_purchase',args,reply.structuredContent),
    observations('plan_purchase',args,full.structuredContent));
});

test('route focus preserves partial coverage, clarification and the native Drogasil plans', async () => {
  const {shoppingReply,toolReply} = await import('../src/server.js');
  const args = {focus:'plans',items};
  const partial = await report(items,{
    drogasil:lines=>drug({A:10},lines), paguemenos:lines=>partner({B:[5,'Centro']},lines),
    drogariasaopaulo:()=>{throw Error('offline');},
  });
  let reply = shoppingReply(toolReply('plan_purchase',args,partial),args);
  assert.equal(reply.structuredContent.nextAction,'answer_with_partial_basket');
  assert.match(reply.content[0].text,/2 de 3/);
  assert.match(reply.content[0].text,/falha na consulta/);
  const pending = {status:'needs_generic_preference',pendingBrands:['Marca A'],results:[]};
  assert.deepEqual(shoppingReply(toolReply('plan_purchase',args,pending),args).structuredContent.pendingBrands,['Marca A']);
  const native = {status:'complete',plans:[{objective:'both',stopCount:1,totalBRL:6,unfilled:[],
    stops:[{id:'1',name:'Loja Central',pickups:items.map(i=>({name:i.query,packs:1,reportedStock:5,unitPriceBRL:2}))}]}],
    searchComplete:false,stockIncomplete:true,priceIncomplete:true};
  for (const d of [native,{results:[{...native,retailerId:'drogasil'}],checkedRetailers:['drogasil']}]) {
    reply = shoppingReply(toolReply('plan_purchase',args,d),{...args,retailer:'drogasil'});
    assert.equal(reply.structuredContent.focus,'plans');
    assert.match(reply.content[0].text,/Drogasil — Loja Central/);
    assert.match(reply.content[0].text,/entre as combinações verificadas/);
    assert.match(reply.content[0].text,/estoque.*confirmação/i);
    assert.match(reply.content[0].text,/preço.*confirmação/i);
  }
});

test('a route-only partial basket asks about the actual local packs and retains the choices for a reply', async () => {
  const {shoppingReply,toolReply} = await import('../src/server.js');
  const missing = {item:1,name:'Segunda marca',outcomes:[{retailerId:'drogariasaopaulo',reason:'presentation_choice'}]};
  const partialBasket = {requestedCount:2,filledCount:1,plans:[{objective:'both',totalBRL:5,
    stopCount:1,stops:[],unfilled:[missing]}]};
  const choices = [{sku:'101',sellerId:'1',name:'Marca com 36 comprimidos'},
    {sku:'103',sellerId:'1',name:'Marca com 36 comprimidos + Porta Blíster'}];
  const args = {retailer:'drogariasaopaulo',items:items.slice(0,2),focus:'plans'};
  const d = {pickupPlans:{partialBasket},tables:[{status:'matches'},{status:'choose_reference',choices}]};
  const result = shoppingReply(toolReply('plan_purchase',args,d),args).structuredContent;
  assert.match(result.reply,/1 de 2/);
  assert.match(result.reply,/Drogaria São Paulo: Marca com 36 comprimidos ou Marca com 36 comprimidos \+ Porta Blíster/);
  assert.match(result.reply,/Qual apresentação você prefere/);
  assert.deepEqual(result.pendingChoices,[{retailerId:args.retailer,item:1,products:choices}]);
  assert.doesNotMatch(result.reply,/101|103/);
});

test('shopper-facing MCP compares savings and stops and names the branch at its address', async () => {
  const {shoppingReply} = await import('../src/server.js');
  const stop = {retailerId:'drogariasaopaulo',name:'Filial Praça',address:{street:'Rua Principal',number:'12'},
    pickups:[{name:'Produto de teste',packs:1,unitPriceBRL:8,evidence:'quoted_pickup'}]};
  const fewest = {objective:'fewest_stores',stopCount:1,totalBRL:12,stops:[stop]};
  const cheaper = {objective:'lowest_price',stopCount:2,totalBRL:8,stops:[stop,{...stop,name:'Filial da Estação'}]};
  const comparison = {savingsBRL:4,extraStops:1};
  const response = {content:[],structuredContent:{crossRetailerPlans:{status:'complete',plans:[fewest,cheaper],comparison}}};
  const reply = shoppingReply(response);
  assert.match(reply.content[0].text, /1 loja,/);
  assert.match(reply.content[0].text, /Drogaria São Paulo — Filial Praça — Rua Principal, 12/);
  assert.match(reply.content[0].text, /4,00 no total estimado, com 1 parada a mais\./);
  assert.doesNotMatch(reply.content[0].text, /ida e volta|percurso/);
  assert.equal(reply.structuredContent.crossRetailerPlans.comparison,comparison);
});

test('MCP gives the verified part of a split basket and explains the missing line per chain',async()=>{
  const {shoppingReply,toolReply}=await import('../src/server.js');
  const r=await report(items,{
    drogasil:lines=>drug({A:10},lines),
    paguemenos:lines=>partner({B:[5,'Filial Central']},lines),
    drogariasaopaulo:()=>{throw Error('offline');},
  });
  const reply=shoppingReply(toolReply('plan_purchase',{},r));
  assert.equal(reply.structuredContent.nextAction,'answer_with_partial_basket');
  const {partialBasket,plans}=reply.structuredContent.crossRetailerPlans;
  assert.deepEqual(plans,[]);
  assert.deepEqual(r.completeRetailers,[]);
  assert.deepEqual(partialBasket.plans[0].stops.flatMap(s=>s.pickups.map(p=>p.item)).sort(),[0,1]);
  assert.equal(partialBasket.plans[0].totalBRL,15);
  const text=reply.content[0].text;
  assert.match(text,/2 de 3/);
  assert.match(text,/Pague Menos — Filial Central/);
  assert.match(text,/Pendente: C.*Pague Menos \(apresentação não encontrada.*Drogaria São Paulo \(falha na consulta/);
  assert.doesNotMatch(text,/Cesta completa|Economia de/);
});

test('each of the seven retailer selections retains just the verified items from its own sources',async()=>{
  const {shoppingReply,toolReply}=await import('../src/server.js');
  const lines=[...items,{query:'Quarto produto',includeGenerics:false}];
  for (let mask=1;mask<8;mask++) {
    const selection=ids.filter((_,i)=>mask & 1<<i);
    const calls=new Set();
    const r=await report(lines,Object.fromEntries(ids.map((id,i)=>[id,subset=>{
      calls.add(id);
      if(i===0) return {...drug({A:7},subset),status:'partial'};
      return partner(i===1?{B:[5,'Centro']}:{C:[4,'Estação']},subset);
    }])),selection);
    assert.deepEqual([...calls].sort(),[...selection].sort());
    const basket=(r.crossRetailerPlans ?? r.results[0].pickupPlans).partialBasket;
    assert.deepEqual([basket.filledCount,basket.requestedCount],[selection.length,4]);
    for (const p of basket.plans) {
      assert.deepEqual(p.stops.map(s=>s.retailerId).sort(),[...selection].sort());
      for (const pending of p.unfilled) assert.deepEqual(pending.outcomes.map(o=>o.retailerId),selection);
    }
    assert.match(shoppingReply(toolReply('plan_purchase',{},r)).content[0].text,/Cesta parcial/);
  }
});

test('a limited search retains the verified partner trip in the first MCP answer', async () => {
  const {shoppingReply,toolReply} = await import('../src/server.js');
  const lines = ['A','B','C','D'].map(query=>({query,includeGenerics:false}));
  const result = await report(lines,{
    paguemenos:subset=>partner({A:[2,'Centro'],C:[2,'Centro']},subset),
    drogariasaopaulo:subset=>partner({B:[2,'Praça'],D:[2,'Praça']},subset),
    drogasil:subset=>({branchChoices:subset.map(({query})=>Array.from({length:28},(_,j)=>{
      const branch = Math.max(0,j-16);
      return {sku:query+j,name:query,packs:1,unitPriceBRL:10,
        store:{id:String(branch),name:'Filial '+branch,quantity:1,distanceKm:1+branch/10}};
    }))}),
  });
  const reply=shoppingReply(toolReply('plan_purchase',{},result));
  assert.equal(reply.structuredContent.nextAction,'answer_with_plan');
  assert.equal(result.crossRetailerPlans.searchLimited,true);
  assert.deepEqual(result.crossRetailerPlans.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,40],[2,8]]);
  const text=reply.content[0].text;
  assert.match(text,/32,00.*1 parada a mais/);
  assert.match(text,/Menor preço estimado entre as combinações verificadas/);
  assert.match(text,/combinações ficaram sem avaliação/);
  assert.doesNotMatch(text,/retirada ficaram sem confirmação/);
});

test('a retailer outage preserves confirmed baskets across every selected group', async t => {
  const {shoppingReply, toolReply} = await import('../src/server.js');
  const {observations} = await import('../src/monitoring.js');
  const basket = items.slice(0, 2);
  const prices = {drogasil:5, paguemenos:6, drogariasaopaulo:7};
  const groups = [ ...ids.map(id => [id]), ...ids.map(id => ids.filter(other => other !== id)), ids ];

  for (const selected of groups) {
    for (const offline of groups.filter(group => group.every(id => selected.includes(id)))) {
      await t.test(selected.join('+') + ' with outage at ' + offline.join('+'), async () => {
        const available = selected.filter(id => !offline.includes(id));
        const calls = new Set();
        const providers = Object.fromEntries(ids.map(id => [id, subset => {
          calls.add(id);
          if (offline.includes(id)) throw Error('Provider unavailable');
          const price = prices[id];
          return id === 'drogasil'
            ? {...drug({A:price, B:price}, subset), status:'complete'}
            : {...partner({A:[price,'Centro'], B:[price,'Centro']}, subset), status:'fulfillable'};
        }]));
        const args = {retailers:selected, origin, items:basket};
        const result = await report(basket, providers, selected);
        const reply = shoppingReply(toolReply('plan_purchase', args, result)).structuredContent;
        assert.deepEqual(calls, new Set(selected));
        assert.deepEqual(new Set(reply.results.filter(row => row.status === 'source_failed').map(row => row.retailerId)), new Set(offline));
        assert.deepEqual(new Set(reply.completeRetailers), new Set(available));
        assert.equal(reply.coverage.canExpand, false);
        const failures = observations('plan_purchase', args, result).filter(row => offline.includes(row.retailer));
        assert.deepEqual(new Set(failures.map(row => row.retailer)), new Set(offline));
        assert.ok(failures.every(row => row.outcome === 'upstream_failure'));

        if (selected.length === 1) return;
        const plans = reply.crossRetailerPlans.plans;
        if (!available.length) return assert.deepEqual(plans, []);
        assert.ok(plans.length > 0);
        for (const plan of plans) {
          assert.ok(plan.stops.every(stop => available.includes(stop.retailerId)));
          assert.deepEqual(plan.stops.flatMap(stop => stop.pickups.map(pick => pick.item)).sort(), [0, 1]);
        }
        const lowest = Math.min(...available.map(id => basket.length * prices[id]));
        assert.equal(Math.min(...plans.map(plan => plan.totalBRL)), lowest);
      });
    }
  }
});

test('five-line basket ranks verified joint-only stops across all seven retailer selections', async () => {
  const {shoppingReply,toolReply} = await import('../src/server.js');
  const lines = ['A','B','C','D','E'].map(query=>({query,brand:query,includeGenerics:false}));
  for (const selected of [ids.slice(0,1),ids.slice(1,2),ids.slice(2),ids.slice(0,2),
    [ids[0],ids[2]],ids.slice(1),ids]) {
    const seen = new Set();
    const args = {origin,items:lines,retailers:selected};
    const result = await planSelectedBaskets(args,{resolve:assert.fail, plan:async(id,subset) => {
      seen.add(id);
      if (id === 'drogasil') return {status:'partial',branchChoices:subset.map(({query}) => [{
        name:query,sku:query,packs:1,unitPriceBRL:2,store:{id:query,name:'Drogasil '+query,quantity:1,distanceKm:1},
      }])};
      const key = subset.map(line=>line.query).join('');
      const joint = key === (id === 'paguemenos' ? 'ACE' : 'BD');
      return partner(Object.fromEntries(subset.map(({query}) => [query,
        [joint ? 3 : 2,joint ? 'Filial conjunta' : 'Filial '+query]])),subset);
    }});
    assert.deepEqual([...seen].sort(),[...selected].sort());
    const basket = result.crossRetailerPlans ?? result.results[0].pickupPlans;
    assert.equal(basket.searchLimited,false);
    const partnerA=selected.includes('paguemenos'), partnerB=selected.includes('drogariasaopaulo');
    const stops = 5-(partnerA?2:0)-(partnerB?1:0);
    const groupedItems = (partnerA?3:0)+(partnerB?2:0);
    const trip = basket.plans[0];
    assert.equal(trip.stopCount,stops);
    assert.equal(trip.totalBRL,10+groupedItems);
    assert.equal(basket.plans.at(-1).totalBRL,10);
    assert.equal(basket.plans.at(-1).stopCount,5);
    assert.deepEqual(trip.stops.flatMap(s=>s.pickups.map(p=>p.item)).sort(),[0,1,2,3,4]);
    for (const stop of trip.stops.filter(s=>s.pickups.length>1)) {
      assert.equal(stop.name,'Filial conjunta');
      assert.ok(stop.pickups.every(p=>p.evidence==='quoted_pickup' && p.reportedStock===null));
    }
    assert.equal(shoppingReply(toolReply('plan_purchase',args,result)).structuredContent.nextAction,'answer_with_plan');
  }
});
