// Opt-in live acceptance without a shopper location or shopping lookups.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const run = promisify(execFile);
const entry = name => fileURLToPath(new URL('../bin/'+name+'.js',import.meta.url));
const ids = ['drogasil','paguemenos','drogariasaopaulo'];
const queries = ['Rivotril', 'tansulosina Eurofarma', 'morfina', 'Dimorf 30 mg 60 unidades', 'Luftal Max em gotas 15 mL'];
const client = new ReleaseCheckClient({name:'selected-facts-check',version:'1'});
const endpoint = process.env.FARMACIAS_TEST_MCP_URL;
const transport = endpoint ? new StreamableHTTPClientTransport(new URL(endpoint)) :
  new StdioClientTransport({command:process.execPath,args:[entry('server')]});

function verify(data, retailers) {
  const hasSP = retailers.includes('drogariasaopaulo');
  assert.equal(data.status,hasSP || retailers.includes('paguemenos') ? 'partial' : 'checked');
  assert.deepEqual(data.results.map(x=>x.retailerId),retailers);
  for (const group of data.results) {
    assert.deepEqual(group.results.map(row=>row.query),queries);
    const [brand, ingredient, morphine, exactPack, bottle] = group.results;
    if (group.retailerId === 'paguemenos') {
      assert.equal(bottle.status, 'partial');
      assert.deepEqual(bottle.products, []);
      const disputed = bottle.unconfirmedProducts.find(card => /luftal max/i.test(card.name));
      assert.deepEqual(disputed.packConflict, {labelMl:[15], quantityMl:[1.5]});
      assert.deepEqual(disputed.packs, []);
      assert.ok(disputed.source?.includes('paguemenos.com.br'));
    } else {
      assert.equal(bottle.status, 'matches');
      assert.ok(bottle.products.some(card => /15\s*ml/i.test([card.pack, ...card.packs ?? []].join(' '))));
    }
    if (group.retailerId !== 'drogasil') {
      assert.equal(exactPack.status,'matches',group.retailerId);
      assert.ok(exactPack.products.every(p => /30\s*mg\b/i.test(p.name) &&
        /60\s+(?:cápsulas|comprimidos)\b/i.test(p.name)));
    }
    assert.equal(morphine.status, 'matches');
    assert.ok(morphine.products.some(row => row.gtin && row.name && row.source));
    for (const row of [brand,ingredient]) {
      const conflict = row === ingredient && group.retailerId === 'drogariasaopaulo';
      assert.equal(row.status, conflict ? 'partial' : 'matches',group.retailerId);
      for (const item of row.products) {
        for (const field of ['referencePriceBRL','currentPrice','inStock','branchQuantity']) assert.ok(!(field in item));
        assert.ok(item.source);
      }
    }
    assert.ok(brand.products.every(p=>/\brivotril\b/i.test(p.name)));
    assert.ok(brand.products.some(p=>/sublingua/i.test([p.form,...p.forms??[]].join(' '))));
    assert.ok(brand.products.some(p=>/2[,.]5\s*mg\s*\/\s*ml/i.test(
      [...p.strengths??[],...p.ingredients?.map(i=>i.strength)??[]].join(' '))));
    if (group.retailerId === 'drogariasaopaulo') {
      const tablets = brand.products.find(p => p.gtin === '7898581710424');
      assert.ok(tablets, 'the 2 mg box of 30 tablets must be present');
      assert.deepEqual(tablets.routes,['Oral']);
      assert.equal(tablets.routeEvidence?.url,tablets.source);
      assert.equal(tablets.routeEvidence?.source,'retailer_pack_description');
      const pack = ingredient.unconfirmedProducts.find(p=>/^Stub\b/i.test(p.name));
      assert.ok(pack);
      const generic = ingredient.unconfirmedProducts.find(p=>p.type==='Genérico' &&
        p.manufacturerClaims?.some(claim=>claim.source==='retailer_item_title'));
      assert.ok(generic && generic.sku !== pack.sku);
      assert.equal(generic.manufacturer,null);
      assert.ok(!ingredient.products.some(p=>p.sku===generic.sku));
      assert.deepEqual(generic.manufacturerClaims.map(c=>c.name.toLowerCase()).sort(),['biolab','eurofarma']);
      assert.equal(pack.manufacturer,null);
      assert.ok(!ingredient.products.some(p=>p.sku===pack.sku));
      assert.deepEqual(pack.manufacturerClaims.map(c=>c.name.toLowerCase()).sort(),['biolab','eurofarma']);
      assert.ok(pack.manufacturerClaims.every(c=>c.url));
      assert.deepEqual([pack.prescription.required,pack.prescription.retained],[true,false]);
      assert.match(pack.prescription.stripeRule,/gov\.br\/anvisa\//);
    } else assert.ok(ingredient.products.length);
    for (const p of ingredient.products) {
      assert.match([p.name,...p.activeIngredients??[],...p.ingredients?.map(i=>i.name)??[]].join(' '),/\btansulosina\b/i);
      assert.equal(p.manufacturer?.toLowerCase(),'eurofarma');
      assert.ok(p.manufacturerSource);
      assert.doesNotMatch(p.name,/\b(biolab|bicalutamida)\b/i);
      assert.ok([true,false,null].includes(p.prescription.required));
      assert.ok([true,false,null].includes(p.prescription.retained));
      if (group.retailerId === 'paguemenos') {
        assert.match(p.activeIngredients.join(' '),/cloridrato de tansulosina/i);
        assert.equal(p.ingredientEvidence.source,'retailer_composition');
        assert.equal(p.prescriptionEvidence.url,p.source);
        assert.deepEqual([p.prescription.required,p.prescription.retained],[true,false]);
      }
    }
  }
  if (hasSP && retailers.includes('paguemenos')) {
    const exact = data.presentationConflicts?.find(row => row.queryIndex === 3);
    assert.ok(exact?.listings.some(p => /cápsulas/i.test(p.name)) &&
      exact.listings.some(p => /comprimidos/i.test(p.name)),
      'show both conflicting titles when asked about the explicit unit count');
    const rows = data.results.flatMap(group => group.results[2].products);
    const capsules = rows.find(row => /30\s*mg.*60\s+cápsulas/i.test(row.name));
    const tablets = rows.find(row => capsules?.gtin === row.gtin && /60\s+comprimidos/i.test(row.name));
    if (capsules && tablets) {
      const warning = data.presentationConflicts?.find(row => row.queryIndex === 2 && row.gtin === capsules.gtin);
      assert.ok(warning, 'the two published descriptions must be reported for this query');
      for (const row of [capsules, tablets]) assert.ok(warning.listings.some(item => item.productUrl === row.source));
    }
  }
}

let failures = 0;
try {
  await client.connect(transport);
  for (const id of ids) {
    const bin = fileURLToPath(new URL('../node_modules/.bin/'+id,import.meta.url));
    // Keep the original standalone batch; the scoped checks below include the disputed bottle.
    const standaloneQueries = id === 'drogasil' ? queries.slice(0,3) : queries.slice(0,4);
    let stdout;
    try {
      ({stdout} = await run(process.execPath,[bin,'info',...standaloneQueries],{timeout:180000,maxBuffer:4*1024*1024}));
      assert.notEqual(id,'drogariasaopaulo','expected a partial match on manufacturer');
    } catch (error) {
      if (id !== 'drogariasaopaulo' || error.code !== 2) throw error;
      stdout = error.stdout;
    }
    assert.match(stdout,/Via: Sublingual/i,id);
    assert.match(stdout,/2[,.]5\s*mg\s*\/\s*ml/i,id);
    assert.match(stdout,/Embalagem: [^\n]*20\s*ml/i,id);
    if (id === 'drogariasaopaulo') assert.match(stdout,/Fabricante não confirmado.*Biolab e Eurofarma/i,id);
    else assert.match(stdout,/Fabricante: Eurofarma/i,id);
    assert.match(stdout,/Princípios ativos: [^\n]*tansulosina/i,id);
    assert.match(stdout,/Precisa de receita\? [^\n]*A farmácia retém\? [^\n]*Qual receituário\?/i,id);
    assert.doesNotMatch(stdout,/R\$|\bSKU\b|\bCEP\b/iu,id);
    console.log('PASS standalone info',id);
  }
  for (const mask of [1,2,4,3,5,6,7]) {
    const retailers = ids.filter((_,i)=>mask & (1<<i));
    for (const surface of ['cli','mcp']) {
      try {
        let data;
        if (surface === 'cli') {
          const r = await run(process.execPath,[entry('farmacias'),'info',...queries,'--retailers',retailers.join(','),'--limit','10'],
            {maxBuffer:4*1024*1024,timeout:180000});
          data = JSON.parse(r.stdout);
        } else {
          const r = await client.callTool({name:'pharmacy_info',arguments:{queries,retailers,limit:10}},undefined,{timeout:180000});
          assert.ok(!r.isError);
          if (retailers.includes('paguemenos')) {
            const note = r.content.find(block => block.text?.includes('A causa da divergência e a embalagem entregue'));
            assert.match(note?.text ?? '', /Pague Menos.*título indica 15 mL.*ficha informa 1,5 mL/);
            if (retailers.includes('drogariasaopaulo')) assert.match(note.text,/Drogaria São Paulo.*Embalagem publicada: 15\s?ml/i);
            if (!retailers.includes('drogasil')) assert.doesNotMatch(note.text,/drogasil\.com\.br/);
          }
          data = r.structuredContent;
        }
        verify(data,retailers);
        if (surface === 'mcp') {
          const pack = await client.callTool({name:'pharmacy_info',arguments:{
            queries:['Luftal Max em gotas'], retailers, focus:'pack',
          }}, undefined, {timeout:180000});
          assert.ok(!pack.isError);
          const {reply} = pack.structuredContent;
          assert.deepEqual(pack.content,[{type:'text',text:reply}]);
          assert.doesNotMatch(JSON.stringify(pack.structuredContent),/presentationSource|GTIN|referencePriceBRL|SKU/i);
          if (retailers.includes('paguemenos')) assert.match(reply,/título indica 15 mL.*ficha informa 1,5 mL/);
          for (const [id,domain] of [['drogasil','drogasil.com.br'],['paguemenos','paguemenos.com.br'],['drogariasaopaulo','drogariasaopaulo.com.br']])
            assert.equal(reply.includes(domain),retailers.includes(id));
        }
        console.log('PASS',surface,retailers.join('+'));
      } catch (err) {
        failures++;
        console.error('FAIL',surface,retailers.join('+'),err.message);
      }
    }
  }
} finally { await client.close(); }
if (failures) process.exitCode=1;
