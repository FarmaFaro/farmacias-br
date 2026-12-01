import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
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
  const server = hostedApp({issuer, owner, keys:publicKey, ...options}).listen(0, '127.0.0.1');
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

test('only unexpired, signed user access tokens for this MCP are accepted', async t => {
  const send = await client(t);
  for (const claims of [{aud:resource.origin}, {iss:'https://elsewhere.example'}, {exp:1}, {exp:undefined},
    {sub:'client_id'}, {sid:undefined}, {client_id:undefined}, {sub_profile:'ai_agent'}]) {
    assert.equal((await send({token:await sign(claims)})).status, 401);
  }
  const other = await generateKeyPair('RS256');
  assert.equal((await send({token:await sign({},other.privateKey)})).status, 401);
});

test('a signed-in member discovers only the directory and cannot invoke a private tool directly', async t => {
  const send = await client(t);
  const memberToken = await sign();
  const call = (token, method, params) => send({token, rpc:{method, params}}).then(result);
  const listed = await call(memberToken, 'tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['pharmacy_retailers']);
  const directory = await call(memberToken, 'tools/call', {name:'pharmacy_retailers', arguments:{}});
  assert.deepEqual(directory.result.structuredContent.retailers.map(row => row.retailer), ['Drogasil', 'Pague Menos', 'Drogaria São Paulo']);
  const ownerList = await call(await sign({sub:owner}), 'tools/list', {});
  for (const name of ['plan_purchase','pharmacy_snapshot','read_catalog_snapshot','pharmacy_read_snapshot','collect_catalog_snapshot']) {
    assert.ok(ownerList.result.tools.some(tool => tool.name === name), name);
    const denied = await call(memberToken, 'tools/call', {name, arguments:{}});
    assert.ok(denied.error || denied.result.isError, name);
  }
  assert.equal((await send({token:memberToken})).status, 405);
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
