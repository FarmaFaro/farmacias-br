import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js';
import {medicationInfo, schemas} from '../src/index.js';
import {observations} from '../src/monitoring.js';
import {toolReply} from '../src/server.js';

const ids = ['drogasil','paguemenos','drogariasaopaulo'];
const queries = ['Primeira marca','Segunda marca'];
function sourcesFor(calls, failing = () => false) {
  function products(id, term) {
    calls.push([id, term]);
    if (failing(id, term)) throw Error('lookup failed');
    return [1,2,3].map(n => ({sku:String(n), name:term+' '+n, productUrl:'https://example.com/'+n}));
  }
  return Object.fromEntries(ids.map(id => [id, id === 'drogasil' ? {
    info:async ([term], {scope}) => ({results:[{query:term,status:'matches',products:products(id, term),
      ...(scope === 'brazil' && {brazil:{presentations:[]}})}]}),
  } : {
    facts:async (term,page,limit) => products(id,term).slice((page-1)*limit,page*limit),
  }]));
}

test('the seven factual selections contact only their selected catalogs and page each query separately', async () => {
  for (let mask = 1; mask < 8; mask++) {
    const retailers = ids.filter((id, i) => mask & (1 << i)).reverse();
    const calls = [];
    const result = await medicationInfo({retailers,queries,page:2,limit:1}, sourcesFor(calls));
    assert.equal(result.status, 'checked');
    assert.deepEqual(result.results.map(group => group.retailerId), retailers);
    assert.deepEqual(calls.sort(), retailers.flatMap(id => queries.map(term => [id,term])).sort());
    for (const group of result.results) {
      assert.deepEqual(group.results.map(row => row.query), queries);
      assert.deepEqual(group.results.map(row => row.products.map(p => p.sku)), [['2'],['2']]);
    }
  }
});

test('one failed drug or retailer retains the other cards and anonymous failure observations', async () => {
  const failure = (id, term) => id === 'paguemenos' || (id === 'drogasil' && term === queries[1]);
  const args = {retailers:ids, queries};
  const result = await medicationInfo(args,sourcesFor([],failure));
  assert.equal(result.status,'partial');
  assert.deepEqual(result.results.map(group => group.status),['partial','source_failed','checked']);
  const records = observations('pharmacy_info',args,result);
  assert.equal(records.length,6);
  assert.deepEqual(records.map(row => row.outcome),['ok','upstream_failure','upstream_failure','upstream_failure','ok','ok']);
  assert.ok(queries.every(term => !JSON.stringify(records).includes(term)));
  const allFailed = await medicationInfo(args,sourcesFor([],() => true));
  assert.equal(allFailed.status,'source_failed');
});

test('a retailer-specific identifier is never sent to multiple catalogs', async () => {
  const calls = [];
  const sources = sourcesFor(calls);
  const refusal = await medicationInfo({retailers:ids, queries:['42']},sources);
  assert.equal(refusal.status,'requires_retailer');
  assert.deepEqual(calls,[]);
  for (const selector of [{retailer:'paguemenos'}, {retailers:['paguemenos']}]) {
    await medicationInfo({...selector, queries:['42']},sources);
  }
  assert.deepEqual(calls,[['paguemenos','42'],['paguemenos','42']]);
  for (const scope of [{}, {retailer:ids[0], retailers:ids}, {retailers:[ids[0],ids[0]]}]) {
    assert.equal(schemas.info.safeParse({...scope,queries}).success,false);
  }
});

test('national corroboration runs once per name in a request while each retailer supplies its own cards', async () => {
  const calls = [];
  const result = await medicationInfo({retailers:ids, queries, scope:'brazil'},sourcesFor(calls));
  assert.equal(result.status,'checked');
  assert.deepEqual(calls.filter(([id]) => id === 'drogasil').map(([,q]) => q),queries);
  for (const group of result.results) {
    assert.ok(group.results.every(row => row.products.length && row.brazil));
  }
});

test('an empty local catalog remains a completed check even if another returns products', async () => {
  const sources = sourcesFor([]);
  sources.paguemenos.facts = async () => [];
  const result = await medicationInfo({retailers:ids,queries},sources);
  assert.equal(result.status,'checked');
  assert.deepEqual(result.results[1].results.map(row => row.status),['no_match','no_match']);
});

test('factual comparisons retain source labels for each query and each selected pharmacy', async () => {
  const gtin = '012345678905';
  const terms = ['Cápsulas', 'Comprimidos', 'Escassa', 'Sem código', 'Ausente'];
  const card = (id, term) => ({
    sku:'12', gtin:term === 'Sem código' ? null : gtin,
    name:term === 'Escassa' ? 'Marca' : 'Marca 10 mg 30 ' +
      (term === 'Cápsulas' && id === 'drogariasaopaulo' ? 'cápsulas' : 'comprimidos'),
    productUrl:'https://example.com/' + id,
  });
  for (let mask = 1; mask < 8; mask++) {
    const retailers = ids.filter((_, i) => mask & (1 << i)).reverse();
    const calls = [];
    const rows = (id, term) => { calls.push([id, term]); return term === 'Ausente' ? [] : [card(id, term)]; };
    const sources = Object.fromEntries(retailers.map(id => [id, id === 'drogasil' ? {
      info: async ([q]) => ({results:[{query:q, products:rows(id,q).map(row => ({...row,source:row.productUrl}))}]}),
    } : {facts:async q => rows(id,q)}]));
    const args = {queries:terms,retailers};
    const result = await medicationInfo(args,sources);
    assert.deepEqual(calls.sort(), retailers.flatMap(id => terms.map(term => [id,term])).sort());
    assert.equal(result.status,'checked');
    const conflicts = result.presentationConflicts ?? [];
    const hasMismatch = retailers.length > 1 && retailers.includes('drogariasaopaulo');
    assert.deepEqual(conflicts.map(c => c.queryIndex), [
      ...(hasMismatch ? [0] : []), ...(retailers.length > 1 ? [2] : []),
    ]);
    for (const c of conflicts) {
      assert.equal(c.query, terms[c.queryIndex]);
      assert.deepEqual(c.listings.map(row => row.retailerId),retailers);
      assert.ok(c.listings.every(row => row.productUrl === 'https://example.com/' + row.retailerId));
    }
    if (hasMismatch) {
      const reply = toolReply('info',args,result).content[0].text;
      assert.match(reply,/30 cápsulas/);
      assert.match(reply,/30 comprimidos/);
      assert.match(reply,/equivalência.*a confirmar/);
      assert.ok(!reply.includes(gtin));
    }
    if (retailers.length > 1) assert.equal(conflicts.at(-1).reason,'incomplete_evidence');
  }
});

test('a release conflict in the published fields survives identical titles and an unavailable third catalog', async () => {
  const row = {sku:'27', gtin:'012345678905', name:'Exemplo 40 mg 30 comprimidos'};
  const sources = {
    paguemenos:{facts:async () => [{...row, facts:{'Tipo de Liberação':['Liberação prolongada']}}]},
    drogariasaopaulo:{facts:async () => [{...row, facts:{'Tipo de Liberação':['Liberação imediata']}}]},
    drogasil:{info:async () => {throw new Error('unavailable');}},
  };
  const args = {retailers:ids,queries:['Exemplo']};
  const result = await medicationInfo(args,sources);
  assert.equal(result.status,'partial');
  assert.deepEqual(result.presentationConflicts[0].listings.map(row=>row.retailerId),ids.slice(1));
  const response = toolReply('info',args,result);
  const reply = response.content[0].text;
  assert.ok(reply.startsWith(response.structuredContent.presentationConclusion));
  assert.match(response.structuredContent.presentationConclusion,/em aberto.*mesma caixa.*exclusiva/);
  assert.match(reply,/Liberação prolongada/);
  assert.match(reply,/Liberação imediata/);
});


test('medication facts explain a disputed volume and record an anonymous catalog discrepancy', async () => {
  const retailer = 'paguemenos';
  const queries = ['Marca'];
  const row = {sku:'123', name:'Marca 10 mg/mL gotas 15 mL', facts:{Quantidade:['1,5 mL']}, productUrl:'https://example.com/marca'};
  const source = {[retailer]:{facts:async () => [row]}};
  for (const args of [{retailer,queries},{retailers:[retailer],queries}]) {
    const value = await medicationInfo(args,source);
    const r = toolReply('info',args,value);
    assert.match(r.content[0].text,/Pague Menos.*título indica 15 mL.*ficha informa 1,5 mL/);
    assert.ok(r.content[0].text.includes(row.productUrl));
    const events = observations('pharmacy_info',args,value);
    assert.deepEqual(events.map(e=>e.outcome),['catalog_incomplete']);
    assert.ok(!JSON.stringify(events).includes(row.name));
  }
});


test('the shopper summary cites each requested pharmacy for volume, including when only one can confirm it', () => {
  const query = 'Marca em gotas';
  const card = {name:'Marca gotas 15 mL', gtin:'012345678905', source:'https://a.example/frasco'};
  const results = [
    {retailerId:'paguemenos', results:[{query, products:[], unconfirmedProducts:[{...card, packs:[], packConflict:{labelMl:[15],quantityMl:[1.5]}}]}]},
    {retailerId:'drogariasaopaulo', results:[{query, products:[{...card, source:'https://b.example/frasco', packs:['15 mL'],presentationSource:'https://reference.example/brand'}]}]},
  ];
  const reply = toolReply('info',{queries:[query],retailers:results.map(g=>g.retailerId)},{results});
  assert.deepEqual(reply.structuredContent.results,results);
  const text = reply.content.slice(0,-1).map(block=>block.text).join('\n');
  assert.match(text,/Pague Menos.*título indica 15 mL.*ficha informa 1,5 mL/);
  assert.match(text,/Drogaria São Paulo.*Embalagem publicada: 15 mL/);
  for(const url of ['https://a.example/frasco','https://b.example/frasco']) assert.ok(text.includes(url));
  assert.doesNotMatch(text,/reference\.example|012345678905/);
  assert.match(text,/causa da divergência.*desconhecidas/);
});

test('size-only answers contain the selected listings and retain the full monitoring outcomes', () => {
  const card = {name:'Marca em gotas', source:'https://loja.example/frasco', gtin:'012345678905',
    presentationSource:'https://outra.example', prescription:{required:true}};
  const queries = ['Marca em gotas','987654321'];
  const groups = [
    {retailerId:'paguemenos', results:[
      {query:queries[0],status:'partial',products:[],unconfirmedProducts:[{...card,packConflict:{labelMl:[15],quantityMl:[1.5]}}]},
      {query:queries[1],status:'no_match',products:[]},
    ]},
    {retailerId:'drogariasaopaulo', results:[
      {query:queries[0],status:'matches',products:[{...card,packs:['15 mL']}]},
      {query:queries[1],status:'source_failed',products:[]},
    ]},
  ];
  for (const value of [...groups,{results:groups}]) {
    const args = {queries,focus:'pack',...(value.retailerId ? {retailer:value.retailerId} : {retailers:groups.map(g=>g.retailerId)})};
    const result = toolReply('info', args, value);
    const {reply} = result.structuredContent;
    assert.doesNotThrow(() => CallToolResultSchema.parse(result));
    assert.deepEqual(result.content,[{type:'text',text:reply}]);
    assert.ok(reply.includes(card.source));
    if (value !== groups[1]) assert.match(reply,/título indica 15 mL.*1,5 mL.*sem confirmação/s);
    if (value !== groups[0]) assert.match(reply,/embalagem publicada de 15 mL/);
    if (value === groups[0]) assert.match(reply,/Nenhuma apresentação encontrada/);
    if (value === groups[1]) assert.match(reply,/consulta à ficha falhou/);
    assert.doesNotMatch(JSON.stringify(result),/012345678905|987654321|outra\.example|prescription/);
    assert.deepEqual(observations('pharmacy_info',args,result.structuredContent),observations('pharmacy_info',args,value));
  }
  const unknown = toolReply('info',{retailer:'drogasil',queries:['Exemplo'],focus:'pack'},{
    retailerId:'drogasil',results:[{status:'partial',unconfirmedProducts:[{...card,manufacturerClaims:[{}]}]}],
  });
  assert.match(unknown.structuredContent.reply,/tamanho da embalagem não informado.*correspondência.*por confirmar/);
});

test('pack focus survives name confirmation, rejection and selecting a new term', async () => {
  const {clarifyLookup} = await import('../src/name-choices.js');
  const args = {focus:'pack', queries:['Mar'], retailer:'paguemenos'};
  assert.ok(schemas.info.safeParse(args).success);
  assert.equal(schemas.info.safeParse({...args,scope:'brazil'}).success,false);
  const scope = {retailer:args.retailer};
  const pending = await clarifyLookup('pharmacy_info',args,scope,async () => ['Marca']);
  assert.equal(toolReply('info',args,pending).structuredContent.confirmation.onYes.focus,'pack');
  const no = schemas.suggest.parse(JSON.parse(JSON.stringify(pending.confirmation.onNo)));
  const r = toolReply('suggest',no,{status:'suggestions',suggestions:['Outra']});
  assert.deepEqual(r.structuredContent.alternatives[0].onSelect,{...args,queries:['Outra']});
});
