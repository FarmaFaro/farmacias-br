import test from 'node:test';
import assert from 'node:assert/strict';
import {runTerminalPlan} from '../bin/terminal-plan.js';

test('single-retailer generic consent applies only to the pending brand line when names repeat',async()=>{
  const args={retailer:'paguemenos',origin:{latitude:0,longitude:0},
    items:[{query:'Marca A',includeGenerics:false},{query:'substância'},{query:'Marca A',quantity:2}]};
  const seen=[],prompts=[];
  const lookup=async request=>{
    seen.push(request);
    if (seen.length===1) return {status:'needs_generic_preference',pendingBrands:['Marca A'],
      pendingBrandItems:[{label:'C',name:'Marca A'}]};
    return {optionTables:[],results:[]};
  };
  await runTerminalPlan(args,{lookup,ask:async question=>{
    prompts.push(question);
    return prompts.length === 1 ? 'A' : 'C';
  },output:{log(){},table(){}}});
  assert.equal(prompts.length,2);
  assert.match(prompts[0],/C \(Marca A\)/);
  assert.equal(seen.length,2);
  assert.deepEqual(seen[1],{...args,items:[...args.items.slice(0,2),{...args.items[2],includeGenerics:true}]});
});

test('terminal resolves A2, B1 from the previous rows and refreshes the complete basket once',async()=>{
  const args={origin:{latitude:0,longitude:0},retailers:['drogasil','paguemenos'],
    items:[{query:'Produto A',quantity:2,includeGenerics:true},{query:'Produto B',includeGenerics:false}]};
  const store={id:'1',name:'Filial Centro',distanceKm:1};
  const a={sku:'9000',name:'Caixa A',option:'A1',retailerId:'drogasil',store,evidence:'reported_branch_stock',reportedStock:3};
  const b={...a,option:'A2',retailerId:'paguemenos',sellerId:'parceiro',evidence:'quoted_pickup',reportedStock:null};
  const c={...a,option:'B1',name:'Caixa B'};
  const first={results:[],optionTables:[{label:'A',query:'Produto A',rows:[a,b]},{label:'B',query:'Produto B',rows:[c]}]};
  const seen=[],lines=[],rows=[];
  await runTerminalPlan(args,{
    lookup:async params=>{seen.push(params);return first;},
    ask:async()=> 'A2, B1',
    output:{log:msg=>lines.push(msg),table:r=>rows.push(r)},
  });
  assert.equal(seen.length,2);
  assert.deepEqual(seen[1],{...args,items:[
    {...args.items[0],chosenRetailer:'paguemenos',selectedSkus:{paguemenos:a.sku},sellers:{paguemenos:'parceiro'}},
    {...args.items[1],chosenRetailer:'drogasil',selectedSkus:{drogasil:c.sku}},
  ]});
  assert.deepEqual(rows[0].map(r=>r['#']),['A1','A2']);
  assert.equal(rows[0][1]['Qtd. em estoque'],'A confirmar');
  assert.doesNotMatch(JSON.stringify({rows,lines}),/9000|parceiro/);
});
