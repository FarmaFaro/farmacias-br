import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// The real basket planner with distances on. Google answers from a recording;
// no retailer is called.
const supported = Number(process.versions.node.split('.')[0]) >= 22;

test('the shopping planner names the branch that is closest by car', {skip: !supported}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'farmafaro-planning-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  Object.assign(process.env, {DISTANCE_PROVIDERS: 'google', GOOGLE_MAPS_API_KEY: 'test-key', DISTANCE_DB: join(dir, 'distance.sqlite3')});
  const near = {lat: -8.0390, lng: -34.9010}, far = {lat: -8.0420, lng: -34.9040};
  const origin = {latitude: -8.0360, longitude: -34.9000};
  let routeCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://routes.googleapis.com/')) throw new Error('unexpected request to ' + url);
    routeCalls++;
    const body = JSON.parse(init.body);
    // By straight line "near" is closer; by car "far" is.
    const rows = body.destinations.map((d, i) => {
      const km = d.waypoint.location.latLng.latitude === near.lat ? 2.0 : 1.5;
      return {...(i && {destinationIndex: i}), status: {}, condition: 'ROUTE_EXISTS', distanceMeters: km * 1000, duration: '420s'};
    });
    return {ok: true, status: 200, json: async () => rows};
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const {planSelectedBaskets} = await import('../src/named-baskets.js');
  const {applyDistances} = await import('../src/distance/index.js');
  const point = (id, at) => ({channel: 'pickup-in-point', pickupPointId: id, branch: 'Pague Menos ' + id,
    address: {street: 'Rua ' + id, number: '1', geoCoordinates: [at.lng, at.lat]}, distanceKm: id === 'loja900' ? 0.45 : 0.6});
  const result = {status: 'complete', planningScope: 'one_pack_alternatives',
    tables: [{query: 'loratadina 10 mg 12 comprimidos', status: 'matches', choices: []}], products: [{sku: '64805', sellerId: '1',
    name: 'Loratadina 10mg 12 Comprimidos Genérico Cimed', type: 'Genérico', localStatus: 'available', requestedQuantity: 1,
    currentPrice: 8.89, methods: [point('loja900', near), point('loja129', far)]}]};
  const args = {retailers: ['paguemenos'], origin, distanceBasis: 'driving', items: [{query: 'loratadina 10 mg 12 comprimidos'}]};
  const planned = await planSelectedBaskets(args, {plan: async () => structuredClone(result),
    resolve: async () => ({kind: 'ingredient'}), clarify: async () => []});
  const [row] = planned.optionTables[0].rows;
  assert.equal(row.store.id, 'loja129');
  assert.equal(row.store.distanceKm, 0.6);
  const answer = await applyDistances('plan', args, planned);
  assert.equal(routeCalls, 1, 'one Google call for both passes');
  const [labelled] = answer.optionTables[0].rows;
  assert.equal(labelled.store.distanceKm, 1.5);
  assert.equal(labelled.store.distance.basis, 'driving');
  assert.equal(labelled.store.rankKm, undefined);
  assert.equal(answer.distanceInfo.basisDelivered, 'driving');
  assert.equal(answer.distanceInfo.notice, undefined);
});
