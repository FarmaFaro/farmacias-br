import {test} from 'node:test';
import assert from 'node:assert/strict';
import {searchCatalog, schemas, suggestTerms} from '../src/index.js';
import {planSelectedBaskets, purchaseSchema} from '../src/named-baskets.js';
import {medicationIntent} from 'drogasil-cli/medication-catalog';
import {nameChoices} from '../src/name-choices.js';
import {toolReply} from '../src/server.js';

const ids = ['drogasil', 'paguemenos', 'drogariasaopaulo'];
const names = ['prednisona', 'prednisolona'];
test('two distinct ingredient names remain valid choices when the live name index fails', async () => {
  for (const resolve of [async () => ({kind:'ingredient'}), async () => { throw Error('offline'); }]) {
    const result = await nameChoices('predniso 20 mg', {resolve, intentFor:async () => ({
      name:'predniso', suffix:'20 mg', suggestions:names.map(name => name + ' 20 mg'),
    })});
    assert.deepEqual(result, names.map(name => name + ' 20 mg'));
  }
  const common = await nameChoices('gel', {intentFor:async () => ({name:'gel',suffix:'',suggestions:['gelmax']})});
  assert.deepEqual(common, []);
});

test('international ingredient identity works offline before any of the three retailers are queried', async () => {
  const offline = async () => { throw Error('catalog unavailable'); };
  const clarify = query => nameChoices(query, {intentFor:term=>medicationIntent(term, offline)});
  const sources = Object.fromEntries(ids.map(id => [id, {search:assert.fail}]));
  for (const [query, expected] of [
    ['acetaminophen 750 mg','paracetamol 750 mg'],
    ['warfarin sodium 5 mg','varfarina sodica 5 mg'],
    ['dimenhydrinate','dimenidrinato'],
  ]) {
    const result = await searchCatalog({query, retailers:ids, limit:5}, sources, clarify);
    assert.deepEqual(result.confirmation.onYes, {query:expected, retailers:ids, limit:5});
    assert.ok(result.results.every(r => r.status === 'needs_name_confirmation' && !r.products.length));
    assert.equal(result.confirmation.onNo.declinedTerm, expected);
  }
});

for (let mask = 1; mask < 8; mask++) {
  const retailers = ids.filter((_, index) => mask & (1 << index));
  const scope = retailers.length === 1 ? {retailer:retailers[0]} : {retailers};
  test('catalog identity and yes/no choices retain scope: ' + retailers.join(', '), async () => {
    const searches = [];
    const sources = Object.fromEntries(ids.map(id => [id, {
      search:async query => { searches.push([id, query]); return [{name:query}]; },
      suggest:async () => ['morfina', 'outro termo'],
    }]));
    const clarify = async query => query === 'morfi' ? ['morfina'] : query === 'predniso' ? names : [];
    const ask = async query => {
      const args = {query, ...scope, limit:5};
      return toolReply('search', args, await searchCatalog(args, sources, clarify)).structuredContent;
    };
    const ambiguous = await ask('predniso');
    assert.equal(ambiguous.reply, 'Você quis dizer prednisona ou prednisolona?');
    assert.equal(ambiguous.confirmation, undefined);
    assert.deepEqual(ambiguous.nameChoice.options[1].onSelect, {query:'prednisolona', limit:5, ...scope});
    const first = await ask('morfi');
    assert.equal(first.reply, 'Você quis dizer morfina?');
    assert.deepEqual(searches, []);
    const next = first.confirmation;
    const other = await suggestTerms(schemas.suggest.parse(next.onNo), sources);
    assert.deepEqual(other.suggestions,['outro termo']);
    await searchCatalog(next.onYes, sources, clarify);
    assert.deepEqual(searches, retailers.map(id => [id,'morfina']));
  });
  test('basket clarification preserves each preference and pack before any retail lookup: ' + retailers.join(', '), async () => {
    const args = purchaseSchema.parse({...scope, origin:{latitude:0, longitude:0}, items:[
      {query:'Produto', quantity:2, includeGenerics:false}, {query:'predniso 20 mg', quantity:3, genericOnly:true},
    ]});
    let plans = 0;
    const plan = async () => { plans++; throw Error('Unexpected shopping call'); };
    const result = await planSelectedBaskets(args, {plan, resolve:assert.fail, clarify:async query =>
      query.startsWith('predniso ') ? names.map(name => name + ' 20 mg') : []});
    assert.equal(plans, 0);
    const reply = toolReply('plan_purchase', args, result).structuredContent;
    assert.equal(reply.nextTool,'plan_purchase');
    const next = reply.nameChoice.options[1].onSelect;
    assert.deepEqual(next,{...args,items:[args.items[0], {...args.items[1],query:'prednisolona 20 mg'}]});
    assert.deepEqual(purchaseSchema.parse(next), next);
  });
  test('a declined basket name resumes only the selected line: ' + retailers.join(', '), async () => {
    const args = {...scope, origin:{latitude:0,longitude:0}, store:'nearest', items:[
      {query:'Marca A 750 mg', includeGenerics:false}, {query:'amoxic', quantity:2, includeGenerics:true},
    ]};
    const first = await planSelectedBaskets(args, {plan:assert.fail, resolve:assert.fail,
      clarify:async term => term === 'amoxic' ? ['amoxicilina'] : []});
    const no = JSON.parse(JSON.stringify(first.confirmation.onNo));
    const asked = [];
    const sources = Object.fromEntries(ids.map(id => [id, {alternatives:async (...params) => {
      asked.push(id);
      assert.deepEqual(params,['amoxic','amoxicilina',50]);
      return ['amoxicilina 500 mg','Amoxil','Amoxil'];
    }}]));
    const other = toolReply('suggest',no,await suggestTerms(no,sources));
    assert.deepEqual(asked,retailers);
    assert.equal(other.structuredContent.interaction,'awaiting_alternative_name');
    const [choice] = other.structuredContent.alternatives;
    const expected = {...args,items:[args.items[0],{...args.items[1],query:'Amoxil'}]};
    assert.deepEqual(other.structuredContent.suggestions,['Amoxil']);
    assert.deepEqual(choice,{term:'Amoxil',tool:'plan_purchase',onSelect:expected});
    assert.deepEqual(purchaseSchema.parse(choice.onSelect),expected);
    assert.ok(other.content.some(block=>block.text?.includes('plan_purchase')));
    assert.equal(schemas.suggest.safeParse({...no,query:'Outra consulta'}).success,false);
    assert.equal(schemas.suggest.safeParse({...no,declinedTerm:undefined}).success,false);
    assert.equal(schemas.suggest.safeParse({...no,resumePurchase:{...no.resumePurchase,index:0}}).success,false);
    assert.equal(schemas.suggest.safeParse({...no,retailer:undefined,retailers:
      retailers.length === 1 ? ids : [...retailers].reverse()}).success,false);
  });
}

test('a title can supply a missing ingredient while a conflicting catalog field vetoes it', async () => {
  const {withMedicationNames} = await import('../src/providers.js');
  const adapter = withMedicationNames({search:async () => [
    {name:'Prednisona 20mg 10 comprimidos', facts:{NomeSubstanciaPrincipioAtivo:['Antimicrobiano']}},
    {name:'Prednisona', facts:{NomeSubstanciaPrincipioAtivo:['Prednisolona']}},
    {name:'Xarope sem prednisona'},
    {name:'Produto da marca', facts:{NomeSubstanciaPrincipioAtivo:['Prednisona']}},
  ]}, assert.fail, async () => ({kind:'ingredient', name:'prednisona', suffix:''}));
  const hits = await adapter.searchCatalog('prednisona',1,10);
  assert.deepEqual(hits.map(hit => hit.ingredientEvidence.source), ['retailer_title','retailer_field']);
  assert.deepEqual(hits.map(hit => hit.activeIngredients[0].toLowerCase()), ['prednisona','prednisona']);
});

test('an explicit choice resumes its originating tool and preserves other factual queries and location options', async () => {
  const {clarifyLookup} = await import('../src/name-choices.js');
  const queries = ['Rivotril', 'predniso'];
  const clarify = async term => term === 'predniso' ? names : [];
  for (const tool of ['get_medication_info','pharmacy_info','search_products','compare_products','pharmacy_prices','pharmacy_compare']) {
    const info = tool.includes('info');
    const args = info ? {queries, scope:'brazil'} : {query:'predniso', origin:{latitude:0, longitude:0}, includeGenerics:false};
    const value = await clarifyLookup(tool, args, {retailer:'drogasil'}, clarify);
    const reply = toolReply(tool, args, value).structuredContent;
    assert.equal(reply.reply,'Você quis dizer prednisona ou prednisolona?');
    assert.equal(reply.nextTool,tool);
    assert.deepEqual(reply.nameChoice.options[0].onSelect, info ? {...args,queries:['Rivotril','prednisona']} : {...args,query:'prednisona'});
    const one = await clarifyLookup(tool, args, {retailer:'drogasil'}, async term => term==='predniso' ? ['prednisona'] : []);
    const {resumeInfo, ...decline} = one.confirmation.onNo;
    assert.deepEqual(decline,{query:'predniso',retailer:'drogasil',declinedTerm:'prednisona'});
    assert.equal(resumeInfo?.tool,info ? tool : undefined);
    assert.equal(one.confirmation.onYesTool,tool);
  }
});


test('when a fact lookup is declined, choosing another name resumes only that factual query', async () => {
  const {clarifyLookup} = await import('../src/name-choices.js');
  for (const tool of ['pharmacy_info','get_medication_info']) {
    const partner = tool === 'pharmacy_info';
    const retailers = ['paguemenos','drogariasaopaulo'];
    const lookupScope = partner ? {retailers} : {retailer:'drogasil'};
    const args = {queries:['Produto confirmado','Trecho incerto'], scope:'brazil',
      ...(partner && {retailers, page:2, limit:10})};
    const ask = await clarifyLookup(tool, args, lookupScope, async term =>
      term === 'Trecho incerto' ? ['Nome provável'] : []);
    const no = schemas.suggest.parse(JSON.parse(JSON.stringify(ask.confirmation.onNo)));
    const next = toolReply('suggest', no, {status:'suggestions', suggestions:['Outra marca','Outro nome']});
    assert.equal(next.structuredContent.interaction,'awaiting_alternative_name');
    assert.deepEqual(next.structuredContent.alternatives.map(({term,tool:action,onSelect}) => ({
      term, action, args:onSelect,
    })), ['Outra marca','Outro nome'].map(term => ({term, action:tool, args:{...args,
      queries:['Produto confirmado',term]}})));
    if (partner) assert.ok(schemas.info.safeParse(next.structuredContent.alternatives[1].onSelect).success);
    assert.equal(toolReply('suggest',no,{status:'no_suggestions',suggestions:[]}).structuredContent.alternatives,undefined);
    assert.equal(schemas.suggest.safeParse({...no,query:'Outro trecho'}).success,false);
    assert.equal(schemas.suggest.safeParse({...no,declinedTerm:undefined}).success,false);
    assert.equal(schemas.suggest.safeParse({...no,resumeInfo:{...no.resumeInfo,index:20}}).success,false);
  }
});

test('different forms under one barcode remain separate catalog listings before any price or stock query', async () => {
  const ids = ['paguemenos','drogariasaopaulo'];
  const gtin = '7899547543766';
  const titles = ['Produto 30 mg 60 cápsulas de liberação prolongada','Produto 30 mg 60 comprimidos'];
  const sources = Object.fromEntries(ids.map((id,i) => [id,{
    search:async () => [{sku:String(i+1),gtin,name:titles[i],productUrl:'https://example.org/'+id}],
  }]));
  const search = async retailers => searchCatalog({retailers,query:'Produto'}, sources, async () => []);
  for (const order of [ids, [...ids].reverse()]) {
    const result = await search(order);
    assert.deepEqual(result.results.map(group => group.products.length), [1,1]);
    assert.deepEqual(result.presentationConflicts[0].listings.map(row => row.retailerId),order);
    const message = toolReply('search', {query:'Produto'}, result).content[0].text;
    assert.ok(titles.every(title => message.includes(title)));
    assert.match(message,/equivalência.*a confirmar/);
    assert.ok(!message.includes(gtin));
  }
  assert.equal((await search([ids[0]])).presentationConflicts, undefined);
  titles[1] = titles[0];
  assert.equal((await search(ids)).presentationConflicts, undefined);
});
