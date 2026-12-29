// Caller supplies both origins. Verify the selected branch against a fresh, independent checkout.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';
import {pickupIds} from './lib/pickup-ids.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createRetailer} from 'paguemenos-cli/vtex';
import {getNearbyStockByZipCode, stockQuantity} from 'drogasil-cli';
import {providers} from '../src/providers.js';

const ceps=process.argv.slice(2);
assert.ok(ceps.length === 2 && ceps.every(s=>/^\d{5}-?\d{3}$/.test(s)), 'Informe dois CEPs de teste');
const query='paracetamol Prati 750 mg 20 comprimidos';
const presentation='7899547543766';
const run=promisify(execFile);
const client=new ReleaseCheckClient({name:'check-fixed-branch-pickup',version:'1'});
const endpoint=process.env.FARMACIAS_TEST_MCP_URL;
const path = file => fileURLToPath(new URL(file,import.meta.url));
async function cli(bin,args) {
  let output;
  try {output=await run(process.execPath,[bin,...args],{maxBuffer:5_000_000});}
  catch(error) {if(error.code!==3) throw error; output=error;}
  return JSON.parse(output.stdout);
}
async function tool(name,args) {
  const res=await client.callTool({name,arguments:args},undefined,{timeout:180000});
  assert.ok(!res.isError,name);
  return res.structuredContent;
}
async function partnerEvidence(retailer, cep) {
  const source=providers[retailer];
  const [directory,offers]=await Promise.all([source.stores(cep),source.byGtin(presentation)]);
  const [branch]=directory.filter(s=>Number.isFinite(s.distanceKm)).sort((a,b)=>a.distanceKm-b.distanceKm || a.id.localeCompare(b.id));
  assert.ok(branch && offers.length);
  const checkout = createRetailer({name:source.name,site:source.site});
  const direct=new Map();
  if (retailer==='drogariasaopaulo') assert.ok(branch.checkoutPointId, 'A filial precisa publicar sua conta e código');
  const isBranch = id => retailer==='drogariasaopaulo' ? id===branch.checkoutPointId :
    new RegExp('^paguemenos0*'+branch.id+'_','i').test(id);
  const locality = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim();
  for(const offer of offers) {
    const quote=await checkout.local(offer,cep,1);
    assert.ok(['available','unavailable'].includes(quote.localStatus),'Direct checkout must establish a delivery or pickup outcome');
    const points=quote.methods.filter(m=>m.channel==='pickup-in-point' && isBranch(m.pickupPointId));
    const verified=points.filter(p=>{
      if (p.pickupAddressConflict) return false;
      const city=locality(p.address?.city), state=locality(p.address?.state);
      const storeCity=locality(branch.address?.city), storeState=locality(branch.address?.state);
      return (!city || !storeCity || city===storeCity) &&
        (!/^[A-Z]{2}$/.test(state) || !/^[A-Z]{2}$/.test(storeState) || state===storeState);
    });
    direct.set(offer.sku+':'+offer.sellerId,{ids:verified.map(p=>p.pickupPointId),
      status:verified.length ? 'offered' : points.length ? 'unconfirmed' : 'not_offered'});
  }
  return {branch, direct};
}

function checkPartner(result, {branch, direct}, label) {
  assert.equal(result.fixedStore?.branch?.id,branch.id,label);
  const rows=result.products ?? result.tables?.[0]?.choices;
  assert.ok(rows?.length,label);
  for(const row of rows) {
    assert.equal(row.gtin,presentation,label);
    const expected=direct.get(row.sku+':'+row.sellerId);
    assert.ok(expected,label);
    assert.equal(row.branchQuantity,null,label);
    assert.equal(row.pickupAtStore,expected.status,label);
    assert.deepEqual([...new Set(pickupIds(row))].sort(),[...new Set(expected.ids)].sort(),label);
  }
}

async function drogasilEvidence(cep) {
  const offers=await providers.drogasil.byGtin(presentation);
  assert.ok(offers.length,'Drogasil must identify the exact pack');
  const direct=new Map();
  for(const offer of offers) {
    const window=await getNearbyStockByZipCode({zipcode:cep,sku:offer.sku});
    const nearest=window.filter(row=>row.branch?.distanceKMFromSearch != null &&
      Number.isFinite(Number(row.branch.distanceKMFromSearch)))
      .sort((a,b)=>Number(a.branch.distanceKMFromSearch)-Number(b.branch.distanceKMFromSearch))[0];
    assert.ok(nearest,'Drogasil must report at least one located branch');
    const quantity=stockQuantity(nearest,offer.sku);
    assert.ok(Number.isSafeInteger(quantity) && quantity>=0,'Drogasil must report the branch quantity for this fixture');
    direct.set(offer.sku,{branch:String(nearest.branch.id),quantity});
  }
  return direct;
}

function checkDrogasil(result, direct) {
  const rows=result.tables[0]?.rows;
  assert.ok(rows?.length,'Drogasil must return the named presentation');
  for(const row of rows) {
    const expected=direct.get(row.sku);
    assert.ok(expected,'Drogasil must return the same pack as the direct catalog');
    assert.equal(String(result.fixedBranchId),expected.branch);
    assert.equal(String(row.store?.id),expected.branch);
    assert.equal(row.store.quantity,expected.quantity,'Drogasil quantity differs from the direct branch observation');
    assert.match(row.name,/prati[ -]+donaduzzi/i);
    assert.match(row.name,/750\s*mg/i);
    assert.match(row.name,/20\s*comprimidos/i);
  }
}

try {
  await client.connect(endpoint ? new StreamableHTTPClientTransport(new URL(endpoint)) :
    new StdioClientTransport({command:process.execPath,args:[path('../bin/server.js')]}));
  for(const [i,retailer] of ['paguemenos','drogariasaopaulo'].entries()) {
    const cep=ceps[i];
    const evidence = await partnerEvidence(retailer, cep);
    const bin=fileURLToPath(new URL('cli.js',import.meta.resolve(retailer+'-cli')));
    const scope=['--cep',cep,'--store','nearest'];
    const plan={retailer,origin:{zipcode:cep},store:'nearest',items:[{query,brand:'Prati',includeGenerics:false}]};
    const compare={retailer,query,zipcode:cep,store:'nearest',includeGenerics:false};
    for(const [label,lookup] of [
      ['standalone plan',()=>cli(bin,['plan',query,'--brand','A=Prati','--brand-only','A',...scope,'--json'])],
      ['standalone compare',()=>cli(bin,['compare',query,'--brand-only',...scope,'--json'])],
      ['Farmácias CLI plan',()=>cli(path('../bin/farmacias.js'),['plan',query,'--brand','A=Prati','--brand-only','A','--retailer',retailer,...scope])],
      ['Farmácias CLI compare',()=>cli(path('../bin/farmacias.js'),['compare',query,'--retailer',retailer,...scope])],
      ['MCP plan_purchase',()=>tool('plan_purchase',plan)],
      ['MCP pharmacy_compare',()=>tool('pharmacy_compare',compare)],
    ]) {
      checkPartner(await lookup(),evidence,label);
      console.log(retailer,label,'matched direct pickup evidence');
    }
  }
  const all = ['drogasil','paguemenos','drogariasaopaulo'];
  const selections = [1,2,4,3,5,6,7].map(mask => all.filter((_, i) => (1 << i) & mask));
  const items = [{query,brand:'Prati',includeGenerics:false}];
  for (const [i,retailers] of selections.entries()) {
    const zipcode=ceps[i%ceps.length];
    const evidence=new Map(await Promise.all(retailers.map(async id=>[id,id==='drogasil'
      ? await drogasilEvidence(zipcode) : await partnerEvidence(id,zipcode)])));
    const cliResult=await cli(path('../bin/farmacias.js'),['plan',query,'--brand','A=Prati','--brand-only','A',
      '--store','nearest','--retailers',retailers.join(','),'--cep',zipcode]);
    const mcpResult=await tool('plan_purchase',{retailers,origin:{zipcode},store:'nearest',items});
    for (const [surface,result] of [['CLI',cliResult],['MCP',mcpResult]]) {
      assert.deepEqual(result.checkedRetailers,retailers);
      assert.deepEqual(result.results.map(r=>r.retailerId),retailers);
      for (const group of result.results) {
        if(group.retailerId==='drogasil') checkDrogasil(group,evidence.get('drogasil'));
        else checkPartner(group,evidence.get(group.retailerId),surface+' '+group.retailerId);
      }
      console.log(surface,retailers.join('+'),'matched the fixed branch and its reported stock or pickup evidence');
    }
  }
} finally {await client.close();}
