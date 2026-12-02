/* Run on the deployment host as the service account in Xvfb, with the production worker stopped.
   Only the loopback test server trusts the two locally generated OAuth test subjects. */
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {spawn} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {generateKeyPair,SignJWT} from 'jose';
import {basketCheckpoint} from 'panvel-cli';
import {hostedApp,resource} from '../src/hosted.js';
import {PanvelQueue} from '../src/panvel-queue.js';

const tmp=await mkdtemp(join(tmpdir(),'farmafaro-hosted-check-'));
const db=join(tmp,'jobs.sqlite'),queue=new PanvelQueue(db);
const issuer='https://hosted-check.invalid';
const {privateKey,publicKey}=await generateKeyPair('RS256');
const server=hostedApp({issuer,keys:publicKey,queue,requestsPerMinute:3000}).listen(0,'127.0.0.1');
await once(server,'listening');
async function identity(sub){return new SignJWT({sid:'test-session',client_id:'test-client'}).setSubject(sub).setIssuer(issuer).setAudience(resource.href).setExpirationTime('1h').setProtectedHeader({alg:'RS256'}).sign(privateKey);}
const [a,b]=await Promise.all(['user_testA','user_testB'].map(identity));
const shop='/mcp', directory='/mcp/directory';
async function rpc(path,token,name,args={}) {
 const data=await new Promise((resolve,reject)=>{
   const req=request({host:'127.0.0.1',port:server.address().port,path,method:'POST',headers:{host:resource.hostname,authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'}},async res=>{
     try{assert.equal(res.statusCode,200);const chunks=[];for await(const chunk of res)chunks.push(chunk);const line=Buffer.concat(chunks).toString().split('\n').find(s=>s.startsWith('data:'));resolve(JSON.parse(line.slice(5)));}catch(e){reject(e);}
   });req.on('error',reject);req.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}));
 });
 return data.result??data;
}
const stock=(path,user,args)=>rpc(path,user,'pharmacy_stock',args);
let child,baseline;
function start(profile) {
 child=spawn(process.execPath,['bin/panvel-worker.js'],{detached:true,env:{...process.env,FARMACIAS_SENTRY_DSN:'',FARMAFARO_PANVEL_DB:db,...(profile?{PANVEL_PROFILE:profile}:{})},stdio:['ignore','ignore','inherit']});
}
async function stop(signal='SIGTERM'){
 if(!child)return;
 const p=child;child=null;
 if(p.exitCode!==null||p.signalCode!==null)return;
 const done=once(p,'exit');process.kill(-p.pid,signal);await done;
}
async function until(fn,ms=180000){
 const end=Date.now()+ms;
 while(Date.now()<end){const x=await fn();if(x)return x;await wait(300);}
 throw Error('Timed out waiting for the live check');
}
const input={retailer:'panvel',sku:'612980',quantity:2,zipcode:'90010-190',radiusKm:50};
async function submit(token,params=input){const r=(await stock(shop,token,params)).structuredContent;assert.equal(r.status,'queued');return r.jobId;}
async function get(token,id){return (await rpc(shop,token,'pharmacy_pickup_status',{jobId:id})).structuredContent;}
async function completed(token,id){return until(async()=>{const v=await get(token,id);return ['queued','running'].includes(v.status)?null:v;});}
async function hasMutation(){
 const dir=join(homedir(),'.panvel-cli','transactions');
 for(const folder of await readdir(dir).catch(()=>[])){
   const j=await readFile(join(dir,folder,'restore.json'),'utf8').then(JSON.parse).catch(()=>null);
   if(j?.actions.some(x=>x.afterId))return true;
 }
 return false;
}
try {
 const pub=(await rpc(directory,a,'pharmacy_retailers')).structuredContent.retailers;
 const signed=(await rpc(shop,b,'pharmacy_retailers')).structuredContent.retailers;
 assert.equal(pub.length,5);assert.equal(signed.length,6);
 assert.ok(!pub.some(x=>x.id==='panvel')&&signed.some(x=>x.id==='panvel'));
 assert.ok((await stock(directory,a,input)).isError);
 const dirAll=(await stock(directory,a,{retailer:'all',skus:{drogaraia:'20485',saojoao:'4349'},quantity:2,zipcode:'90010-190'})).structuredContent;
 assert.equal(dirAll.results.length,5);
 for(const retailer of ['drogaraia','saojoao']){
   const search=(await rpc(shop,b,'pharmacy_chain_lookup',{retailer,operation:'search',query:'paracetamol',limit:2})).structuredContent;
   assert.ok(search.data && (search.data.hits??search.data).length>0,retailer+' catalog');
   const catalog=(await rpc(directory,a,'pharmacy_search',{retailer,query:'paracetamol',limit:2})).structuredContent;
   assert.ok(catalog.results.some(group => group.retailerId===retailer && group.products.length>0),retailer+' standard search');
   const product=(await rpc(directory,a,'pharmacy_product',{retailer,sku:retailer==='drogaraia'?'20485':'4349'})).structuredContent;
   assert.equal(product.status,'matches',retailer+' standard product');
   const hit=dirAll.results.find(r=>r.retailer===retailer);
   const count=retailer==='drogaraia'?hit.data?.length:hit.data?.commonPickupPoints?.length;
   console.log(retailer,'live results:',count??hit.status);assert.ok(count>0,retailer+' live stock');
 }
 assert.equal(queue.db.prepare('SELECT count(*) AS n FROM jobs').get().n,0);
 console.log('Directory: five retailers; direct: six. No Panvel jobs from directory requests.');
 if(!process.argv.includes('--chains-only')){
  baseline=await basketCheckpoint();
  const u=await submit(a);
  const v=(await stock(shop,b,{retailer:'all',skus:{panvel:'156550'},quantity:1,zipcode:'90020-021'})).structuredContent.results.find(x=>x.retailer==='panvel').jobId;
  assert.ok(v);assert.equal((await get(b,u)).status,'unknown_job');assert.equal((await get(a,v)).status,'unknown_job');
  assert.equal((await stock(shop,a,input)).structuredContent.status,'already_pending');
  start();await until(()=>queue.active()?.id===u);
  const [first,second]=await Promise.all([completed(a,u),completed(b,v)]);
  assert.equal(first.status,'quoted');assert.equal(second.status,'quoted');
  assert.equal(first.items[0].panvelCode,'612980');assert.equal(second.items[0].panvelCode,'156550');
  assert.ok(first.basketRestored&&second.basketRestored&&first.totalBranches>0&&second.totalBranches>0);
  await stop();await basketCheckpoint(baseline);
  console.log('Two subjects, FIFO, owner-only results, distinct SKUs and CEPs:',first.totalBranches,second.totalBranches);
  const crashed=await submit(a),next=await submit(b);
  start();await until(hasMutation);await stop('SIGKILL');assert.equal(queue.active().id,crashed);
  start();assert.equal((await completed(a,crashed)).status,'interrupted');assert.equal((await completed(b,next)).status,'quoted');
  await stop();await basketCheckpoint(baseline);
  console.log('Worker killed after a real basket change. Restart restored basket before the next quote.');
  const expired=await submit(a), waiting=await submit(b);
  start();await until(hasMutation);await stop('SIGKILL');
  start(join(tmp,'signed-out-profile'));
  assert.equal((await completed(a,expired)).status,'panvel_paused');
  assert.equal(queue.control().reason,'login_required');
  assert.equal((await stock(shop,b,input)).structuredContent.status,'panvel_paused');
  assert.equal((await rpc(directory,b,'pharmacy_retailers')).structuredContent.retailers.length,5);
  assert.equal((await get(b,waiting)).status,'panvel_paused');
  const other=(await rpc(shop,b,'pharmacy_product',{retailer:'saojoao',sku:'4349'})).structuredContent;
  assert.equal(other.status,'matches');
  await stop();
  const recovery=spawn(process.execPath,['bin/panvel-worker.js','--resume'],{env:{...process.env,FARMACIAS_SENTRY_DSN:'',FARMAFARO_PANVEL_DB:db},stdio:['ignore','ignore','inherit']});
  assert.equal((await once(recovery,'exit'))[0],0);
  assert.equal(queue.control().reason,null);
  assert.equal((await get(a,expired)).status,'interrupted');
  assert.equal((await get(b,waiting)).status,'queued');
  start();assert.equal((await completed(b,waiting)).status,'quoted');await stop();
  await basketCheckpoint(baseline);
  console.log('Session missing after interruption: queue paused, another chain worked, original profile recovered the basket.');
 }
}finally{
 await stop();server.close();queue.close();
 if(baseline)await basketCheckpoint(baseline);
 await rm(tmp,{recursive:true,force:true});
}
