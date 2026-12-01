// Compare the same explicitly requested pack by name on both public surfaces.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {ReleaseCheckClient} from './lib/release-check-client.mjs';
import {checkPickupCoverage} from './lib/check-pickup-coverage.mjs';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const origins=process.argv.slice(2);
assert.ok(origins.length===2 && origins.every(s=>/^\d{5}-?\d{3}$/.test(s)), 'Supply two test CEPs');
const bin=file=>fileURLToPath(new URL('../bin/'+file,import.meta.url));
const query='Frontal 2 mg 30 comprimidos de liberação imediata';
const ids=['drogasil','paguemenos','drogariasaopaulo'];
const run=promisify(execFile);
const client=new ReleaseCheckClient({name:'presentations-acceptance',version:'1'});
const expected=new Map();
const fixedBranches=new Map();

function verifyPickup(product, retailer, branch) {
  const pickups = product.methods.filter(method => method.channel === 'pickup-in-point' && method.pickupPointId);
  const closest = product.closestQuotedPickup;
  if (pickups.length && pickups.every(method => Number.isFinite(method.distanceKm))) {
    assert.ok(pickups.some(method => method.pickupPointId === closest?.pickupPointId));
    assert.equal(closest.distanceKm, Math.min(...pickups.map(method => method.distanceKm)));
  } else {
    assert.equal(closest, null);
  }
  if (branch) {
    assert.equal(product.pickupAtStore === 'offered', pickups.length > 0);
    for (const method of pickups) {
      if (retailer === 'drogariasaopaulo') assert.equal(method.pickupPointId, branch.checkoutPointId);
      else assert.equal(method.pickupPointId.match(/^paguemenos0*(\d+)_/i)?.[1], String(branch.id));
    }
  }
}
function verifyProducts(group, local, fixed) {
  if (local && group.status==='no_stock') {
    assert.equal(group.retailerId,'drogasil');assert.equal(group.coverage.stockUnknown,false);return;
  }
  if (local && !fixed && group.retailerId !== 'drogasil') {
    checkPickupCoverage(group.status, 'matches', group.products, 'verified_for_cep');
  } else {
    assert.ok(group.status==='matches' || (fixed && group.status==='pickup_not_offered'),group.retailerId+' '+group.status);
  }
  if (fixed) {
    assert.equal(group.fixedStore?.status,'identified',group.retailerId);
    const id=String(group.fixedStore.branch.id);
    if (fixedBranches.has(group.retailerId)) assert.equal(id,fixedBranches.get(group.retailerId));
    else fixedBranches.set(group.retailerId,id);
  }
  const names=group.products.map(p=>p.name);
  assert.ok(names.length);
  let generic=false;
  for(const p of group.products){
    assert.match(p.name,/\b2\s*mg\b/i);
    assert.match(p.name,/\b30\s*comprimidos?/i);
    assert.doesNotMatch(p.name,/\bxr\b|prolongada|porta[- ]?comprimido/i);
    if(p.role==='generic'){
      generic=true;
      assert.equal(p.type,'Genérico');
      assert.match(p.name,/alprazolam/i);
    } else {
      assert.equal(p.role,'requested');assert.match(p.name,/frontal/i);assert.ok(!generic);
    }
    if(local && group.retailerId==='drogasil') {
      assert.equal(p.priceScope,'catalog_reference');
      if(fixed) assert.ok(p.stores.every(s=>s.id===group.fixedStore.branch.id));
      else {
        assert.ok(p.closestStore?.quantity>0 && p.stores.every(s=>s.quantity>0));
        assert.equal(p.closestStore.distanceKm,Math.min(...p.stores.map(s=>s.distanceKm)));
      }
    }
    if(local && group.retailerId!=='drogasil') {
      assert.ok(Array.isArray(p.methods));
      if (!group.purchase?.stockEvidence || group.stockEvidence==='fulfillment_quote') assert.equal(p.branchQuantity,null);
      verifyPickup(p,group.retailerId,fixed ? group.fixedStore.branch : null);
    }
  }
  if(!local) {
    assert.ok(generic,group.retailerId+' expected live generic');
    const keys=group.products.map(p=>[String(p.sku),p.sellerId??null,p.role]);
    if(expected.has(group.retailerId)) assert.deepEqual(keys,expected.get(group.retailerId));
    else expected.set(group.retailerId,keys);
  }
}
try {
  const url=process.env.FARMACIAS_TEST_MCP_URL;
  await client.connect(url ? new StreamableHTTPClientTransport(new URL(url)) :
    new StdioClientTransport({command:process.execPath,args:[bin('server.js')]}));
  console.log('MCP',client.getServerVersion().version);
  for(const mask of [1,2,4,3,5,6,7]){
    const retailers=ids.filter((_,bit)=>mask & (1<<bit));
    // Compare the same branch at a given origin as retailers are added.
    for (const mode of ['catalog','nearby','fixed']) {
      const local = mode !== 'catalog';
      const fixed = mode === 'fixed';
      const zipcode = fixed ? origins[1] : origins[0];
      const args={retailers,query,includeGenerics:true,...(local&&{zipcode}),...(fixed&&{store:'nearest'})};
      const flags=['--retailers',retailers.join(','),'--generics',...(local?['--cep',zipcode]:[]),...(fixed?['--store','nearest']:[])];
      for(const surface of ['cli','mcp']){
        let result;
        if(surface==='cli'){
          const p=await run(process.execPath,[bin('farmacias.js'),'compare',query,...flags],{timeout:240000,maxBuffer:16*1024*1024});
          result=JSON.parse(p.stdout);
        }else{
          const response=await client.callTool({name:'pharmacy_compare',arguments:args},undefined,{timeout:240000});
          assert.ok(!response.isError);result=response.structuredContent;
        }
        assert.deepEqual(result.results.map(g=>g.retailerId),retailers);
        for(const group of result.results) verifyProducts(group,local,fixed);
        if (fixed) {
          const branches = result.results.map(group => group.fixedStore?.branch);
          const measured = branches.every(branch => Number.isFinite(branch?.distanceKm));
          const nearest = result.nearestAmongSelected;
          assert.equal(nearest.status, measured ? 'identified' : 'unconfirmed');
          const minDistance = measured ? Math.min(...branches.map(branch => branch.distanceKm)) : null;
          const ties = measured ? result.results.filter(group => group.fixedStore.branch.distanceKm === minDistance) : [];
          assert.deepEqual(nearest.branches.map(b => [b.retailerId, b.id]),
            ties.map(group => [group.retailerId, group.fixedStore.branch.id]));
        }
        if(local) assert.equal(result.coverage.canExpand,false);
        console.log(surface,retailers.join('+'),mode,'passed');
      }
    }
  }
}finally{await client.close()}
