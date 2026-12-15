import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {collectSnapshot} from 'drogasil-cli';
import {providers} from '../src/providers.js';
import {generateKeyPair, SignJWT} from 'jose';
import {hostedApp, resource} from '../src/hosted.js';

const issuer = 'https://example.authkit.app';
const {privateKey, publicKey} = await generateKeyPair('RS256');
const owner = 'user_owner';
const member = 'user_member';

function sign(claims = {}, key = privateKey) {
  return new SignJWT({iss:issuer, aud:resource.href, sub:member, sid:'consent', client_id:'client', exp:Math.floor(Date.now()/1000)+300, ...claims})
    .setProtectedHeader({alg:'RS256'}).sign(key);
}

async function client(t, options) {
  const server = hostedApp({issuer, legacySnapshotSubject:owner, keys:publicKey, ...options}).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return ({path='/mcp', method='GET', token, rpc, headers} = {}) => new Promise((resolve, reject) => {
    const req = request({host:'127.0.0.1', port:server.address().port, path, method:rpc ? 'POST' : method,
      headers:{host:resource.hostname, accept:'application/json, text/event-stream', 'content-type':'application/json',
        ...(token && {authorization:'Bearer ' + token}), ...headers},
    }, async res => {
      const parts = [];
      for await (const chunk of res) parts.push(chunk);
      resolve(new Response(Buffer.concat(parts), {status:res.statusCode, headers:res.headers}));
    });
    req.on('error', reject);
    req.end(rpc ? JSON.stringify({jsonrpc:'2.0', id:1, ...rpc}) : undefined);
  });
}

async function result(response) {
  assert.equal(response.status, 200);
  const event = (await response.text()).split('\n').find(line => line.startsWith('data:'));
  return JSON.parse(event.slice(5));
}

test('hosted discovery advertises its exact protected resource and validates host and origin', async t => {
  const send = await client(t);
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    assert.deepEqual(await (await send({path})).json(), {resource:resource.href, authorization_servers:[issuer], bearer_methods_supported:['header']});
  }
  const protectedResponse = await send();
  assert.equal(protectedResponse.status, 401);
  assert.match(protectedResponse.headers.get('www-authenticate'), /oauth-protected-resource\/mcp"/);
  assert.equal((await send({path:'/api/v1/retailers'})).status, 404);
  assert.equal((await send({headers:{origin:'https://other.example'}})).status, 403);
  assert.equal((await send({headers:{host:'other.example'}})).status, 403);
  assert.throws(() => hostedApp({issuer:'http://example.org'}));
});

test('another environment serves its own address and refuses tokens for production', async t => {
  const staging = 'https://mcp-staging.farmafaro.com/mcp';
  const send = await client(t, {resourceUrl:staging});
  const host = {host:'mcp-staging.farmafaro.com'};
  assert.deepEqual(await (await send({path:'/.well-known/oauth-protected-resource/mcp', headers:host})).json(),
    {resource:staging, authorization_servers:[issuer], bearer_methods_supported:['header']});
  const challenge = await send({headers:host});
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'),
    /resource_metadata="https:\/\/mcp-staging\.farmafaro\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await send({headers:{host:resource.hostname}})).status, 403, 'the production hostname is refused');
  assert.equal((await send({headers:{...host, origin:resource.origin}})).status, 403, 'the production origin is refused');
  assert.equal((await send({headers:host, token:await sign({sub:owner})})).status, 401, 'a token for production is refused');
  const listed = await send({headers:host, token:await sign({sub:owner, aud:staging}), rpc:{method:'tools/list', params:{}}});
  assert.ok((await result(listed)).result.tools.length > 0);
  for (const bad of ['http://mcp-staging.farmafaro.com/mcp', 'https://mcp-staging.farmafaro.com/other',
    'https://mcp-staging.farmafaro.com/mcp?x=1', 'not a url']) {
    assert.throws(() => hostedApp({issuer, keys:publicKey, resourceUrl:bad}));
  }
});

test('only unexpired, signed user access tokens for this MCP are accepted', async t => {
  const send = await client(t);
  for (const claims of [{aud:resource.origin}, {iss:'https://elsewhere.example'}, {exp:1}, {exp:undefined},
    {sub:'client_id'}, {sid:undefined}, {client_id:undefined}, {sub_profile:'ai_agent'}]) {
    assert.equal((await send({token:await sign(claims)})).status, 401);
  }
  const other = await generateKeyPair('RS256');
  assert.equal((await send({token:await sign({},other.privateKey)})).status, 401);
});

test('independent accounts discover the same complete pharmacy tools and can invoke them', async t => {
  const send = await client(t);
  const call = (token, method, params) => send({token, rpc:{method, params}}).then(result);
  const memberToken = await sign();
  const memberList = await call(memberToken, 'tools/list', {});
  const ownerList = await call(await sign({sub:owner}), 'tools/list', {});
  const names = memberList.result.tools.map(tool => tool.name);
  assert.deepEqual(names, ownerList.result.tools.map(tool => tool.name));
  for (const name of ['pharmacy_prices', 'compare_pharmacy_prices', 'find_nearby_stock', 'pharmacy_stock',
    'plan_purchase', 'collect_catalog_snapshot', 'read_catalog_snapshot', 'pharmacy_snapshot', 'pharmacy_read_snapshot']) {
    assert.ok(names.includes(name), name);
  }
  const directory = await call(memberToken, 'tools/call', {name:'pharmacy_retailers', arguments:{}});
  assert.deepEqual(directory.result.structuredContent.retailers.map(row => row.retailer), ['Drogasil', 'Pague Menos', 'Drogaria São Paulo','Droga Raia','Farmácias São João']);
  assert.equal((await send({token:memberToken})).status, 405);
});

test('hosted snapshot aliases respect account ownership and preserve migrated runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'farmafaro-hosted-accounts-'));
  const previous = process.env.DROGASIL_SNAPSHOT_DB;
  process.env.DROGASIL_SNAPSHOT_DB = join(dir, 'migrated.sqlite3');
  t.after(async () => {
    if (previous === undefined) delete process.env.DROGASIL_SNAPSHOT_DB;
    else process.env.DROGASIL_SNAPSHOT_DB = previous;
    await rm(dir, {recursive:true, force:true});
  });
  const legacy = await collectSnapshot(['fixture'], {}, {search:async () => ({hits:[], nbPages:1})});
  const send = await client(t, {snapshotRoot:join(dir,'accounts')});
  const call = (token, name, args) => send({token, rpc:{method:'tools/call',params:{name, arguments:args}}}).then(result);
  const first = await sign();
  const second = await sign({sub:'user_other'});
  const migrated = await sign({sub:owner});
  t.mock.method(providers.paguemenos, 'search', async () => []);
  const started = await call(first, 'pharmacy_snapshot', {retailer:'paguemenos', queries:['fixture'], maxItems:1});
  const runId = started.result.structuredContent.runId;
  assert.ok(runId);
  for (const name of ['read_catalog_snapshot', 'pharmacy_read_snapshot']) {
    let saved;
    for (let attempt = 0; attempt < 50; attempt++) {
      saved = (await call(first, name, {runId})).result.structuredContent;
      if (saved.state !== 'running') break;
      await delay(25);
    }
    assert.equal(saved.state, 'succeeded');
    assert.ok((await call(second, name, {runId})).result.isError);
    assert.ok((await call(migrated, name, {runId})).result.isError);
    assert.ok((await call(first, name, {runId:legacy.runId})).result.isError);
    assert.equal((await call(migrated, name, {runId:legacy.runId})).result.structuredContent.state, 'succeeded');
  }
});

test('connection limits survive new tokens and are independent for different users', async t => {
  const send = await client(t, {connectionRequestsPerMinute:1});
  assert.equal((await send({token:await sign()})).status, 405);
  const limited = await send({token:await sign({sid:'fresh'})});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await send({token:await sign({sub:owner})})).status, 405);
});

test('desktop discovery and pharmacy calls have independent per-account limits', async t => {
  const send = await client(t, {connectionRequestsPerMinute:3, requestsPerMinute:1});
  const token = await sign();
  const list = () => send({token, rpc:{method:'tools/list', params:{}}});
  const call = token => send({token, rpc:{method:'tools/call', params:{name:'pharmacy_retailers', arguments:{}}}});
  assert.equal((await list()).status, 200);
  assert.equal((await call(token)).status, 200);
  assert.equal((await call(await sign({sid:'new-session'}))).status, 429);
  assert.equal((await list()).status, 200);
  assert.equal((await list()).status, 200);
  assert.equal((await list()).status, 429);
  const other = await sign({sub:owner});
  for (let i = 0; i < 3; i++) assert.equal((await send({token:other})).status, 405);
  assert.equal((await send({token:other})).status, 429);
  assert.equal((await call(other)).status, 200);
});

test('directory rejects direct requests and mixed maps before reaching the shared basket', async t => {
  const calls = [];
  const queue = {enqueue(owner, input) { calls.push({owner,input}); return {status:'queued'}; }};
  const send = await client(t,{queue});
  const token = await sign();
  const invoke = (path, name, args) => send({path, token, rpc:{method:'tools/call',params:{name,arguments:args}}}).then(result);
  const directory = '/mcp/directory';
  const listed = await send({path:directory,token,rpc:{method:'tools/list',params:{}}}).then(result);
  assert.doesNotMatch(JSON.stringify(listed.result.tools), /panvel/i);
  for (const tool of listed.result.tools) {
    assert.ok(tool.title?.trim(), tool.name + ' needs a directory display title');
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', tool.name);
  }
  const stock = {sku:'100',quantity:2,zipcode:'90010-190'};
  assert.equal((await invoke(directory,'pharmacy_stock',{retailer:'panvel',...stock})).result.isError,true);
  assert.equal((await invoke(directory,'pharmacy_stock',{retailer:'all',skus:{panvel:'100'},zipcode:stock.zipcode})).result.isError,true);
  const all = (await invoke(directory,'pharmacy_stock',{retailer:'all',skus:{},zipcode:stock.zipcode})).result.structuredContent;
  assert.equal(all.results.length,5);
  assert.doesNotMatch(JSON.stringify(all),/panvel/i);
  assert.equal(calls.length,0);
  assert.equal((await invoke('/mcp','pharmacy_stock',{retailer:'panvel',...stock})).result.structuredContent.status,'queued');
  assert.equal(calls.length,1);
  assert.match(calls[0].owner,/^[a-f0-9]{64}$/);
});
