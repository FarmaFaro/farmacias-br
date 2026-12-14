// Smoke-test the published MCP without sending a shopper's location or placing an order.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';

const client = new ReleaseCheckClient({name:'product-identity-check',version:'1'});
const endpoint = process.env.FARMACIAS_TEST_MCP_URL;
const transport = endpoint ? new StreamableHTTPClientTransport(new URL(endpoint)) :
  new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../bin/server.js',import.meta.url))]});

async function ask(name, args) {
  const result = await client.callTool({name,arguments:args},undefined,{timeout:90000});
  assert.ok(!result.isError,name);
  return result;
}

try {
  await client.connect(transport);
  const retailers = ['paguemenos','drogariasaopaulo'];
  const query = '41283';
  for (const [name,args] of [
    ['pharmacy_prices',{query}],['pharmacy_info',{queries:[query]}],
    ['pharmacy_compare',{query,includeGenerics:false}],
  ]) {
    const result = await ask(name,{retailers,...args});
    assert.equal(result.structuredContent.status,'requires_retailer',name);
    const question = result.content[0].text;
    assert.equal(question,result.structuredContent.question);
    assert.match(question,/qual farmácia/i);
    assert.doesNotMatch(question,/41283|c[oó]digo|SKU|EAN|GTIN/i);
  }
  const result = await ask('pharmacy_prices',{query:'Paracetamol Prati 750 mg 20 comprimidos',retailer:'paguemenos'});
  const prices = result.structuredContent;
  assert.equal(prices.status,'matched','The live catalog must identify the exact pack to pass the smoke test');
  assert.deepEqual(prices.checkedRetailers.map(row=>row.retailer),['Pague Menos']);
  assert.ok(prices.onlineOffers.length && prices.onlineOffers.every(offer=>offer.retailer==='Pague Menos' && Number.isFinite(offer.currentPrice)));
  const chosen = await ask('pharmacy_prices',{query:'81128',retailer:'drogasil',retailers});
  const offers = chosen.structuredContent.onlineOffers;
  assert.equal(chosen.structuredContent.status,'matched');
  assert.deepEqual(new Set(offers.map(row=>row.retailer)),new Set(['Pague Menos','Drogaria São Paulo']));
  const partner = offers.find(row => row.retailer === 'Pague Menos');
  const again = await ask('pharmacy_prices',{query:partner.sku,retailer:'paguemenos',retailers});
  const refreshed = again.structuredContent;
  assert.equal(refreshed.reference.retailer,partner.retailer);
  assert.equal(refreshed.reference.sku,partner.sku);
  assert.equal(refreshed.reference.name,partner.name);
  assert.deepEqual(new Set(refreshed.onlineOffers.map(row=>row.retailer)),new Set(offers.map(row=>row.retailer)));
  const originByName = await ask('pharmacy_prices',{query:'paracetamol Prati 750 mg 20 comprimidos',retailer:'paguemenos',retailers});
  assert.equal(originByName.structuredContent.reference.sku,partner.sku);
  assert.deepEqual(new Set(originByName.structuredContent.onlineOffers.map(row=>row.retailer)),new Set(offers.map(row=>row.retailer)));
  const answer = chosen.content[0].text;
  assert.match(answer,/paracetamol/i);
  assert.doesNotMatch(answer,/81128|código|\bDrogasil\b/i);
  assert.ok(offers.every(row=>answer.includes(row.retailer)));
  const facts = await ask('pharmacy_info',{retailers,queries:['Patz GTS em gotas']});
  const evidence = facts.content[0].text;
  assert.doesNotMatch(evidence,/c[oó]digo de barras|\b(?:SKU|EAN|GTIN)\b/i);
  for (const group of facts.structuredContent.results) {
    const card = group.results[0].products.find(row =>
      row.strengths.some(value=>/10\s*mg\s*\/\s*ml/i.test(value)) && row.packs.some(value=>/20\s*ml/i.test(value)));
    assert.ok(card?.presentationSource && card.source,group.retailerId);
    assert.ok([card.name,card.source,card.presentationSource].every(value=>evidence.includes(value)));
  }
  assert.deepEqual(facts.structuredContent.results.map(row=>row.retailerId),retailers);
  console.log('MCP',client.getServerVersion().version,'confirmed owner clarification, a single-retailer price and source-linked medication facts at both partner chains.');
} finally {
  await client.close();
}
