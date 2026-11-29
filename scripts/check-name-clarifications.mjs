// Live catalog acceptance through stdio MCP. No lookup requires an origin.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const client = new ReleaseCheckClient({name:'name-clarification-check', version:'1'});
const endpoint = process.env.FARMACIAS_TEST_MCP_URL;
const transport = endpoint
  ? new StreamableHTTPClientTransport(new URL(endpoint))
  : new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../bin/server.js', import.meta.url))],env:{FARMACIAS_SENTRY_DSN:''}});
const execute = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../bin/farmacias.js', import.meta.url));
async function cli(operation, term, retailers, ...options) {
  const {stdout} = await execute(process.execPath,
    [cliEntry, operation, term, '--retailers', retailers.join(','), ...options],
    {timeout:120000, maxBuffer:8 * 1024 * 1024});
  return JSON.parse(stdout);
}

async function call(name, args) {
  const response = await client.callTool({name, arguments:args}, undefined, {timeout:120000});
  assert.ok(!response.isError, name + ' failed');
  return response.structuredContent;
}
try {
  await client.connect(transport);
  for (const [tool, args] of [
    ['search_products', {query:'predniso', page:1, limit:4}],
    ['compare_products', {query:'predniso', includeGenerics:false}],
    ['get_medication_info', {queries:['predniso','Rivotril']}],
    ['pharmacy_info', {retailer:'drogasil', queries:['predniso','Rivotril']}],
    ['pharmacy_compare', {retailer:'paguemenos', query:'predniso', includeGenerics:false}],
  ]) {
    const pending = await call(tool, args);
    assert.equal(pending.reply, 'Você quis dizer prednisona ou prednisolona?');
    assert.equal(pending.nextTool,tool);
    if (tool === 'search_products') {
      const result = await call(tool, pending.nameChoice.options[0].onSelect);
      assert.ok(result.pages >= 1 && result.products.length);
      assert.ok(result.products.every(p => p.activeIngredients.some(a => /\bprednisona\b/i.test(a))));
      const drops = await call(tool, {query:'Dimorf em gotas'});
      assert.ok(drops.products.length && drops.products.every(p => /solução|gotas/i.test(p.name) && !/comprimido/i.test(p.name)));
    }
    console.log(tool + ' passed');
  }
  const all = ['drogasil','paguemenos','drogariasaopaulo'];
  const presentations = [
    {typed:'rhibotriu sublingual', corrected:'rivotril sublingual', name:/rivotril/i,
      strength:/0[.,]25\s*mg\b/i, pack:/30\s*comprimidos?/i, form:/sublingua(?:l|is)/i},
    {typed:'Rivortil por via sublingual 0,25 mg', corrected:'rivotril por via sublingual 0.25 mg', name:/rivotril/i,
      strength:/0[.,]25\s*mg\b/i, pack:/30\s*comprimidos?/i, form:/sublingua(?:l|is)/i},
    {typed:'Rivortil caixa com 30 comprimidos', corrected:'rivotril caixa com 30 comprimidos',
      name:/rivotril/i, pack:/30\s*comprimidos?/i},
    {typed:'zoupidenn em gotas, frasco de 20 mL', corrected:'zolpidem em gotas, frasco de 20 ml', ingredient:/\bzolpidem\b/i,
      strength:/10\s*mg\s*\/\s*ml/i, pack:/20\s*ml\b/i, form:/gotas/i},
  ];
  for (let mask=1; mask<8; mask++) {
    const retailers = all.filter((_, index) => mask & (1 << index));
    const scope = retailers.length === 1 ? {retailer:retailers[0]} : {retailers};
    for (const example of presentations) {
      const question = await call('pharmacy_search',{...scope,query:example.typed});
      assert.equal(question.reply,'Você quis dizer '+example.corrected+'?');
      assert.ok(question.results.every(group => !group.products.length));
      const accepted = await call('pharmacy_search',question.confirmation.onYes);
      assert.deepEqual(accepted.results.map(group => group.retailerId),retailers);
      for (const group of accepted.results) {
        assert.equal(group.status,'matches',group.retailerId+' '+example.corrected);
        assert.ok(group.products.length);
        for (const product of group.products) {
          const label = [product.name,product.pack,product.dosageForm].filter(Boolean).join(' ');
          if (example.ingredient) assert.ok(product.activeIngredients?.some(name => example.ingredient.test(name)),group.retailerId);
          if (example.name) assert.match(product.name,example.name);
          for (const pattern of [example.strength,example.pack,example.form].filter(Boolean)) assert.match(label,pattern);
        }
      }
    }
    const misspelling = await call('pharmacy_search', {...scope, query:'dippirronnah'});
    assert.equal(misspelling.reply, 'Você quis dizer dipirona?');
    assert.ok(misspelling.results.every(group => !group.products.length));
    const alternatives = await call('pharmacy_suggest', misspelling.confirmation.onNo);
    assert.ok(!['partial','source_failed'].includes(alternatives.status));
    assert.ok(alternatives.suggestions.every(name => !/\bdipirona\b/i.test(name)));
    const confirmed = await call('pharmacy_search', misspelling.confirmation.onYes);
    assert.deepEqual(confirmed.results.map(group => group.retailerId), retailers);
    for (const group of confirmed.results) {
      assert.ok(group.products.length && group.products.every(product =>
        product.activeIngredients?.some(name => /\bdipirona\b/i.test(name))), group.retailerId);
    }
    for (const tool of ['pharmacy_search', 'pharmacy_suggest']) {
      const reply = await call(tool, {...scope, query:'dexa', limit:7});
      assert.equal(reply.interaction, 'awaiting_name_choice');
      const options = reply.nameChoice.options;
      assert.ok(options.some(o => o.term === 'dexametasona'));
      const brand = options.find(o => o.term === 'dexador');
      assert.ok(brand);
      assert.deepEqual(brand.onSelect, {...scope, query:'dexador', limit:7});
      assert.equal(reply.nextTool, 'pharmacy_search');
    }
    const ambiguous = await call('pharmacy_search', {...scope, query:'predniso', limit:3});
    assert.equal(ambiguous.reply, 'Você quis dizer prednisona ou prednisolona?');
    assert.ok(ambiguous.results.every(group => !group.products.length));
    const selected = await call('pharmacy_search', ambiguous.nameChoice.options.find(o => o.term === 'prednisona').onSelect);
    assert.deepEqual(selected.results.map(group => group.retailerId), retailers);
    for (const group of selected.results) {
      assert.ok(group.products.length && group.products.every(product =>
        product.activeIngredients?.some(name => /\bprednisona\b/i.test(name))), group.retailerId);
    }
    const first = await call('pharmacy_search', {...scope, query:'morfi'});
    assert.equal(first.reply, 'Você quis dizer morfina?');
    const declined = await call('pharmacy_suggest', first.confirmation.onNo);
    assert.ok(!['partial','source_failed'].includes(declined.status));
    assert.ok(!declined.suggestions.includes('morfina'));
    const yes = await call('pharmacy_search', first.confirmation.onYes);
    for (const group of yes.results) {
      assert.ok(group.products.length && group.products.every(product =>
        product.activeIngredients?.some(name => /\bmorfina\b/i.test(name))), group.retailerId);
    }
    if (retailers.includes('paguemenos') && retailers.includes('drogariasaopaulo')) {
      const contested = yes.results.flatMap(group => group.products).filter(row =>
        /30\s*mg.*60\s+(?:cápsulas|comprimidos)/i.test(row.name));
      if (new Set(contested.map(row => row.gtin)).size === 1 &&
          contested.some(row => /cápsulas/i.test(row.name)) && contested.some(row => /comprimidos/i.test(row.name))) {
        assert.ok(yes.presentationConflicts?.some(group => group.gtin === contested[0].gtin),
          'Divergent forms still advertised by these retailers must reach the shopper response');
      }
    }
    const proposed = await cli('search', 'morfi', retailers);
    assert.equal(proposed.confirmation.question, first.reply);
    const acceptedCli = await cli('search', proposed.confirmation.onYes.query, retailers);
    assert.deepEqual(acceptedCli.results.map(row => row.retailerId), retailers);
    for (const group of acceptedCli.results) {
      assert.ok(group.products.length && group.products.every(product =>
        product.activeIngredients?.some(name => /\bmorfina\b/i.test(name))), group.retailerId);
    }
    const no = proposed.confirmation.onNo;
    const others = await cli('suggest', no.query, retailers, '--declined-term', no.declinedTerm);
    assert.deepEqual(others.results.map(row => row.retailerId), retailers);
    assert.equal(others.status, declined.status);
    assert.deepEqual(others.suggestions, declined.suggestions);
    assert.ok(others.suggestions.every(term => !/\bmorfina\b/i.test(term)));
    console.log(retailers.join(' + ') + ' passed');
  }
  const uncertain = await call('pharmacy_search',{retailers:all,query:'Rivortil via sublingual 2 mg'});
  assert.equal(uncertain.interaction,'awaiting_confirmation');
  const rejected = await call('pharmacy_suggest',uncertain.confirmation.onNo);
  assert.ok(['no_suggestions','suggestions'].includes(rejected.status));
  assert.ok(rejected.suggestions.every(term=>!/\brivotril\b/i.test(term)));
  const incompatible = await call('pharmacy_search',uncertain.confirmation.onYes);
  assert.deepEqual(incompatible.results.map(group=>[group.status,group.products.length]),all.map(()=>['no_match',0]));
  for (const query of ['Rivotril sublingual 2 mg','Rivotril sublingual 0,25 mg 60 comprimidos','zolpidem em gotas, frasco de 30 mL']) {
    const negative = await call('pharmacy_search',{retailers:all,query});
    assert.deepEqual(negative.results.map(group => [group.status,group.products.length]),all.map(() => ['no_match',0]),query);
  }
} finally { await client.close(); }
