import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// drogasil-cli chooses its branches inside planPurchase. drivingRanks gives it
// the driving rank from the same per-request measurement the answer shows.
// Google answers from a recording; no retailer is called.
const supported = Number(process.versions.node.split('.')[0]) >= 22;

test('Drogasil gets the driving rank of its stocked branches, measured once per request', {skip: !supported}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'farmafaro-drogasil-rank-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  Object.assign(process.env, {DISTANCE_PROVIDERS: 'google', GOOGLE_MAPS_API_KEY: 'test-key', DISTANCE_DB: join(dir, 'distance.sqlite3')});
  const near = {latitude: -8.0390, longitude: -34.9010}, far = {latitude: -8.0420, longitude: -34.9040};
  const origin = {latitude: -8.0360, longitude: -34.9000};
  let routeCalls = 0, destinations = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://routes.googleapis.com/')) throw new Error('unexpected request to ' + url);
    routeCalls++;
    const body = JSON.parse(init.body);
    destinations += body.destinations.length;
    // By straight line branch 1 is closer; by car branch 2 is.
    const rows = body.destinations.map((d, i) => {
      const km = d.waypoint.location.latLng.latitude === near.latitude ? 2.0 : 1.5;
      return {...(i && {destinationIndex: i}), status: {}, condition: 'ROUTE_EXISTS', distanceMeters: km * 1000, duration: '420s'};
    });
    return {ok: true, status: 200, json: async () => rows};
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const {drivingRanks, applyDistances} = await import('../src/distance/index.js');
  const args = {retailer: 'drogasil', origin, items: [{query: 'loratadina'}]};
  const stores = [{id: 1, name: 'Perto em linha reta', distanceKm: 0.35, coordinates: near},
    {id: 2, name: 'Perto de carro', distanceKm: 0.7, coordinates: far}];
  const ranks = await drivingRanks(args)(structuredClone(stores));
  assert.ok(ranks instanceof Map);
  assert.equal(ranks.get(1), 2.0);
  assert.equal(ranks.get(2), 1.5);
  assert.equal(routeCalls, 1);

  // The answer for the same request reuses that measurement.
  const chosen = {...stores[1], retailerId: 'drogasil'};
  const answer = await applyDistances('plan', args, {status: 'complete', plans: [{stops: [chosen]}], tables: [{rows: [{store: chosen}]}]});
  assert.equal(routeCalls, 1, 'no second Google call');
  assert.equal(destinations, 2);
  assert.equal(answer.plans[0].stops[0].distance.basis, 'driving');
  assert.equal(answer.plans[0].stops[0].distanceKm, 1.5);
  assert.equal(answer.distanceInfo.basisDelivered, 'driving');
});
