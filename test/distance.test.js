import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {distanceConfig} from '../src/distance/config.js';
import {haversineKm, placeCoordinates, toLatLng} from '../src/distance/geo.js';
import {googleGeocoder, googleRoutes, ProviderError} from '../src/distance/google.js';
import {CircuitBreaker, createDistanceChain} from '../src/distance/chain.js';
import {MemoryStore, windowKeys} from '../src/distance/store.js';
import {createDistanceLayer, unavailableNotice} from '../src/distance/layer.js';
import {describeDistance} from '../src/distance/text.js';
import {applyDistances, buildDistanceService} from '../src/distance/index.js';
import {simulatedRoutes} from '../src/distance/simulated.js';
import {itineraryText} from '../src/basket-display.js';

// Public places in central Recife. No shopper locations in fixtures.
const marcoZero = {lat: -8.0631, lng: -34.8711};
const condeBoaVista = {lat: -8.0604, lng: -34.8842};
const derby = {lat: -8.0569, lng: -34.8987};
const boaViagem = {lat: -8.1190, lng: -34.9008};

function response(body, {status = 200} = {}) {
  return {ok: status >= 200 && status < 300, status, json: async () => typeof body === 'string' ? JSON.parse(body) : body};
}

function fakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({url: String(url), init}); return handler(String(url), init, calls.length); };
  return {fetch, calls};
}

// Elements in the shape Compute Route Matrix streams back. Zero-valued
// indexes are omitted from JSON, as Google does.
function matrixElements(destinations, {kmFactor = 1.35, minutesPerKm = 2.5} = {}) {
  return destinations.map((point, index) => {
    const km = haversineKm(marcoZero, point) * kmFactor;
    return {...(index && {destinationIndex: index}), status: {}, condition: 'ROUTE_EXISTS',
      distanceMeters: Math.round(km * 1000), duration: Math.round(km * minutesPerKm * 60) + 's', staticDuration: Math.round(km * minutesPerKm * 60) + 's'};
  });
}

test('coordinates normalize to {lat, lng} from every source order and stay inside Brazil', () => {
  assert.deepEqual(toLatLng([-34.8842, -8.0604]), {lat: -8.0604, lng: -34.8842});
  assert.deepEqual(toLatLng({latitude: -8.0604, longitude: -34.8842}), {lat: -8.0604, lng: -34.8842});
  assert.equal(toLatLng([-8.0604, -34.8842]), null, 'a swapped VTEX pair lands outside Brazil');
  assert.equal(toLatLng({lat: 40.7, lng: -74}), null);
  assert.deepEqual(placeCoordinates({address: {geoCoordinates: [-34.8842, -8.0604]}}), {lat: -8.0604, lng: -34.8842});
  assert.ok(Math.abs(haversineKm(marcoZero, condeBoaVista) - 1.48) < 0.05);
});

test('distance settings default to off and to limits below the free monthly amounts', () => {
  const off = distanceConfig({});
  assert.equal(off.enabled, false);
  const on = distanceConfig({DISTANCE_PROVIDERS: ' Google, mapbox ', GOOGLE_MAPS_API_KEY: 'k'});
  assert.deepEqual(on.providers, ['google']);
  assert.deepEqual(on.unknownProviders, ['mapbox']);
  assert.equal(on.shortlist, 5);
  assert.deepEqual(on.budgets.google.routes_matrix_essentials, {day: 280, month: 9000});
  assert.ok(31 * on.budgets.google.routes_matrix_essentials.day <= 10000);
  assert.deepEqual(distanceConfig({DISTANCE_PROVIDERS: 'google', DISTANCE_GOOGLE_MATRIX_PER_DAY: 'lots'}).budgets.google.routes_matrix_essentials.day, 280);
});

test('Google route matrix request uses coordinates, the Essentials preference and a field mask with status', async () => {
  const destinations = [{id: 'a', point: condeBoaVista}, {id: 'b', point: derby}, {id: 'c', point: boaViagem}];
  const elements = matrixElements([condeBoaVista, derby, boaViagem]);
  elements[2] = {destinationIndex: 2, status: {}, condition: 'ROUTE_NOT_FOUND'};
  const {fetch, calls} = fakeFetch(() => response(JSON.stringify([elements[1], elements[0], elements[2]])));
  const result = await googleRoutes({apiKey: 'test-key', fetch}).compute({origin: marcoZero, destinations}, 1000);
  const [{url, init}] = calls;
  assert.equal(url, 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
  assert.equal(init.headers['x-goog-api-key'], 'test-key');
  assert.ok(init.headers['x-goog-fieldmask'].split(',').includes('status'));
  const body = JSON.parse(init.body);
  assert.equal(body.routingPreference, 'TRAFFIC_UNAWARE');
  assert.equal(body.travelMode, 'DRIVE');
  assert.equal(body.departureTime, undefined);
  assert.deepEqual(body.origins[0].waypoint.location.latLng, {latitude: -8.0631, longitude: -34.8711});
  assert.deepEqual(body.destinations[1].waypoint.location.latLng, {latitude: -8.0569, longitude: -34.8987});
  assert.equal(result[0].destinationId, 'a');
  assert.equal(result[0].status, 'ok');
  assert.ok(result[0].drivingKm > haversineKm(marcoZero, condeBoaVista));
  assert.ok(result[0].drivingMin > 0);
  assert.deepEqual(result[2], {destinationId: 'c', status: 'no_route'});
});

test('Google responses that cannot be trusted become provider failures', async () => {
  const destinations = [{id: 'a', point: condeBoaVista}];
  const cases = [
    [() => response({error: 'denied'}, {status: 403}), 'auth'],
    [() => response({}, {status: 429}), 'rate_limited'],
    [() => response({}, {status: 503}), 'server'],
    [() => response({}, {status: 400}), 'bad_request'],
    [() => ({ok: true, status: 200, json: async () => { throw new SyntaxError('x'); }}), 'invalid_response'],
    [() => response({not: 'an array'}), 'invalid_response'],
    [() => response([]), 'invalid_response'],
    [() => response([{status: {}, condition: 'ROUTE_EXISTS', duration: 'soon'}]), 'invalid_response'],
    [() => { throw Object.assign(new Error('timed out'), {name: 'TimeoutError'}); }, 'timeout'],
    [() => { throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}}); }, 'network'],
  ];
  for (const [handler, kind] of cases) {
    const {fetch} = fakeFetch(handler);
    await assert.rejects(googleRoutes({apiKey: 'k', fetch}).compute({origin: marcoZero, destinations}, 1000),
      error => error instanceof ProviderError && error.kind === kind, kind);
  }
  await assert.rejects(googleRoutes({apiKey: null}).compute({origin: marcoZero, destinations}, 1000), error => error.kind === 'auth');
  // Without a key the chain skips Google before reserving any units.
  const store = new MemoryStore();
  const alerts = [];
  const chain = createDistanceChain({store, budgets, alert: kind => alerts.push(kind), providers: [googleRoutes({apiKey: null})]});
  const answer = await chain.driving(marcoZero, destinationsFor([condeBoaVista]));
  assert.deepEqual(answer.attempts, [{provider: 'google', outcome: 'not_configured'}]);
  assert.deepEqual(alerts, ['not_configured']);
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 0);
});

test('Google geocoding asks for a Brazilian postal code and reports misses and refusals', async () => {
  const {fetch, calls} = fakeFetch(() => response({status: 'OK', results: [{geometry: {location: {lat: -8.0631, lng: -34.8711}}}]}));
  assert.deepEqual(await googleGeocoder({apiKey: 'k', fetch}).geocodeCep('50030230', 1000), marcoZero);
  const url = new URL(calls[0].url);
  assert.equal(url.searchParams.get('components'), 'postal_code:50030230|country:BR');
  const miss = fakeFetch(() => response({status: 'ZERO_RESULTS', results: []}));
  assert.equal(await googleGeocoder({apiKey: 'k', fetch: miss.fetch}).geocodeCep('50030230', 1000), null);
  const denied = fakeFetch(() => response({status: 'REQUEST_DENIED'}));
  await assert.rejects(googleGeocoder({apiKey: 'k', fetch: denied.fetch}).geocodeCep('50030230', 1000), error => error.kind === 'auth');
  const abroad = fakeFetch(() => response({status: 'OK', results: [{geometry: {location: {lat: 40.7, lng: -74}}}]}));
  await assert.rejects(googleGeocoder({apiKey: 'k', fetch: abroad.fetch}).geocodeCep('50030230', 1000), error => error.kind === 'invalid_response');
});

test('usage windows follow the vendor calendar and limits apply per day and per month', () => {
  // 02:00 UTC on Dec 15 is still Dec 14 in California.
  assert.deepEqual(windowKeys(new Date('2026-12-15T02:00:00Z'), 'America/Los_Angeles'), {day: '2026-12-14', month: '2026-12'});
  const store = new MemoryStore();
  const limits = {day: 10, month: 12};
  const day1 = new Date('2026-12-14T12:00:00Z'), day2 = new Date('2026-12-16T12:00:00Z');
  assert.equal(store.reserve('google', 'routes_matrix_essentials', 8, limits, day1).ok, true);
  assert.deepEqual(store.reserve('google', 'routes_matrix_essentials', 3, limits, day1), {ok: false, period: 'day', used: 8, limit: 10});
  assert.equal(store.reserve('google', 'routes_matrix_essentials', 2, limits, day1).ok, true);
  assert.deepEqual(store.reserve('google', 'routes_matrix_essentials', 3, limits, day2), {ok: false, period: 'month', used: 10, limit: 12});
  assert.deepEqual(store.usage('google', 'routes_matrix_essentials', day1), {day: 10, month: 10});
  assert.equal(store.reserve('google', 'geocoding', 1, {day: 0}, day1).ok, false);
});

const sqlite = Number(process.versions.node.split('.')[0]) >= 22;
test('the SQLite store keeps counters and cached origins across reopenings', {skip: !sqlite}, async t => {
  const {openSqliteStore} = await import('../src/distance/store.js');
  const dir = await mkdtemp(join(tmpdir(), 'farmafaro-distance-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'nested', 'distance.sqlite3');
  const first = await openSqliteStore(path);
  assert.equal(first.reserve('google', 'routes_matrix_essentials', 6, {day: 10, month: 100}).ok, true);
  first.rememberOrigin('cep:50030230', marcoZero, 'google', 1000);
  first.close();
  const second = await openSqliteStore(path);
  assert.equal(second.reserve('google', 'routes_matrix_essentials', 5, {day: 10, month: 100}).ok, false);
  assert.equal(second.reserve('google', 'routes_matrix_essentials', 4, {day: 10, month: 100}).ok, true);
  assert.deepEqual(second.cachedOrigin('cep:50030230', 5000, 2000), {...marcoZero, provider: 'google'});
  assert.equal(second.cachedOrigin('cep:50030230', 5000, 9000), null);
  second.close();
});

function provider({id = 'google', compute, maxDestinations = 625}) {
  return {id, supportsTraffic: false, batchLimits: () => ({maxDestinations}), costUnits: n => [{sku: 'routes_matrix_essentials', units: n}], compute};
}
const destinationsFor = points => points.map((point, i) => ({id: 'p' + i, point, straightLineKm: haversineKm(marcoZero, point)}));
const budgets = {google: {routes_matrix_essentials: {day: 100, month: 1000}}};

test('the chain answers with the first provider and counts its units in batches', async () => {
  const store = new MemoryStore();
  const batches = [];
  const chain = createDistanceChain({store, budgets, providers: [provider({maxDestinations: 2, compute: async ({destinations}) => {
    batches.push(destinations.length);
    return destinations.map(d => ({destinationId: d.id, status: 'ok', drivingKm: d.straightLineKm * 1.3, drivingMin: 5}));
  }})]});
  const answer = await chain.driving(marcoZero, destinationsFor([condeBoaVista, derby, boaViagem]));
  assert.equal(answer.provider, 'google');
  assert.deepEqual(batches, [2, 1]);
  assert.equal(answer.elements.length, 3);
  assert.deepEqual(answer.attempts.map(a => [a.outcome, a.units]), [['ok', 3]]);
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 3);
});

test('every kind of provider failure moves the request on and is recorded', async () => {
  for (const kind of ['timeout', 'server', 'rate_limited', 'auth', 'invalid_response', 'network']) {
    const alerts = [];
    const chain = createDistanceChain({store: new MemoryStore(), budgets, alert: (k, p) => alerts.push([k, p]),
      providers: [provider({compute: async () => { throw new ProviderError(kind); }})]});
    const answer = await chain.driving(marcoZero, destinationsFor([condeBoaVista]));
    assert.equal(answer.provider, null, kind);
    assert.equal(answer.attempts[0].outcome, kind);
    assert.deepEqual(alerts, kind === 'auth' ? [['auth_failed', 'google']] : []);
  }
});

test('a spent budget or a missing counter store blocks the call before it is sent', async () => {
  let called = 0;
  const compute = async ({destinations}) => { called++; return destinations.map(d => ({destinationId: d.id, status: 'ok', drivingKm: 9, drivingMin: 9})); };
  const store = new MemoryStore();
  const alerts = [];
  const tight = {google: {routes_matrix_essentials: {day: 2, month: 10}}};
  const chain = createDistanceChain({store, budgets: tight, alert: k => alerts.push(k), providers: [provider({compute})]});
  assert.equal((await chain.driving(marcoZero, destinationsFor([condeBoaVista, derby]))).provider, 'google');
  const refused = await chain.driving(marcoZero, destinationsFor([boaViagem]));
  assert.equal(refused.provider, null);
  assert.deepEqual(refused.attempts, [{provider: 'google', outcome: 'budget_exhausted', detail: 'routes_matrix_essentials day', units: 0}]);
  assert.deepEqual(alerts, ['budget_exhausted']);
  const unguarded = createDistanceChain({store: null, budgets, providers: [provider({compute})]});
  assert.equal((await unguarded.driving(marcoZero, destinationsFor([boaViagem]))).attempts[0].outcome, 'budget_store_unavailable');
  assert.equal(called, 1);
});

test('repeated failures open the circuit so later requests skip the provider', async () => {
  let now = 0, called = 0;
  const breakers = new Map([['google', new CircuitBreaker({threshold: 3, cooldownMs: 1000, now: () => now})]]);
  const chain = createDistanceChain({store: new MemoryStore(), budgets, breakers,
    providers: [provider({compute: async () => { called++; throw new ProviderError('server'); }})]});
  for (let i = 0; i < 3; i++) await chain.driving(marcoZero, destinationsFor([condeBoaVista]));
  const skipped = await chain.driving(marcoZero, destinationsFor([condeBoaVista]));
  assert.equal(skipped.attempts[0].outcome, 'skipped_circuit_open');
  assert.equal(called, 3);
  now = 2000;
  await chain.driving(marcoZero, destinationsFor([condeBoaVista]));
  assert.equal(called, 4);
});

test('driving distances shorter than the straight line reject the response', async () => {
  // Swapped coordinates put every branch in the ocean, or report impossible shortcuts.
  const chain = createDistanceChain({store: new MemoryStore(), budgets, providers: [provider({
    compute: async ({destinations}) => destinations.map(d => ({destinationId: d.id, status: 'ok', drivingKm: d.straightLineKm / 3, drivingMin: 1})),
  })]});
  const answer = await chain.driving(marcoZero, destinationsFor([condeBoaVista, derby, boaViagem]));
  assert.equal(answer.provider, null);
  assert.equal(answer.attempts[0].outcome, 'invalid_response');
});

// A plan_purchase result in the shapes the chains return: Drogasil names a
// branch by id only, Pague Menos carries VTEX coordinates.
function planResult() {
  const drogasilStore = {id: '1964', name: 'CONDE BOA VISTA', address: {addressLocal: 'CONDE DA BOA VISTA', addressNumber: '605'}, distanceKm: 1.711, quantity: 7};
  const pmStore = (id, point, km) => ({id: 'paguemenos' + id, branchId: id, name: 'Pague Menos ' + id,
    address: {street: 'Rua ' + id, number: '1', geoCoordinates: [point.lng, point.lat]}, distanceKm: km});
  return {
    scope: 'whole_basket_per_retailer', checkedRetailers: ['drogasil', 'paguemenos'],
    results: [
      {retailerId: 'drogasil', tables: [{rows: [{store: drogasilStore}]}], plans: [{stops: [{...drogasilStore, pickups: []}]}]},
      {retailerId: 'paguemenos', stores: [pmStore('1', condeBoaVista, 1.31), pmStore('2', derby, 3.1), pmStore('3', boaViagem, 6.2)]},
    ],
    crossRetailerPlans: {plans: [{stops: [{retailerId: 'paguemenos', ...pmStore('2', derby, 3.1), pickups: []}, {retailerId: 'paguemenos', ...pmStore('1', condeBoaVista, 1.31), pickups: []}]}]},
    otherChain: {retailerId: 'panvel', stores: [{id: 'x', distanceKm: 2, address: {geoCoordinates: [derby.lng, derby.lat]}}]},
  };
}

function layerWith({compute, geocode = async () => marcoZero, store = new MemoryStore(), directory, shortlist = 5} = {}) {
  const config = {...distanceConfig({DISTANCE_PROVIDERS: 'google', GOOGLE_MAPS_API_KEY: 'k'}), shortlist};
  const lines = [];
  const chain = createDistanceChain({store, budgets: config.budgets, providers: [provider({compute: compute ?? (async ({destinations}) =>
    destinations.map(d => ({destinationId: d.id, status: 'ok', drivingKm: d.straightLineKm * 1.4 + 0.3, drivingMin: d.straightLineKm * 3 + 1})))})]});
  const geocoders = [{id: 'google', sku: 'geocoding', geocodeCep: geocode}];
  const layer = createDistanceLayer({config, chain, geocoders, store, log: line => lines.push(line),
    directory: directory ?? (async () => new Map([['1964', condeBoaVista]]))});
  return {layer, lines, store};
}

test('distances are off unless a provider is configured', async () => {
  const result = planResult();
  assert.equal(await applyDistances('plan', {origin: {zipcode: '50030-230'}}, result), result);
});

test('plan results get driving distances from one geocoded origin, labelled per branch', async () => {
  const {layer, lines, store} = layerWith();
  const input = planResult();
  const output = await layer.apply('plan', {origin: {zipcode: '50030-230'}}, input);
  assert.notEqual(output, input);
  assert.equal(input.results[0].tables[0].rows[0].store.distance, undefined, 'the original result is untouched');
  const drogasil = output.results[0].tables[0].rows[0].store;
  assert.equal(drogasil.distance.basis, 'driving');
  assert.equal(drogasil.distance.provider, 'google');
  assert.equal(drogasil.distanceKm, drogasil.distance.drivingKm);
  assert.ok(drogasil.distance.drivingKm >= drogasil.distance.straightLineKm);
  assert.equal(drogasil.distance.trafficApplied, false);
  assert.deepEqual(output.results[0].plans[0].stops[0].distance, drogasil.distance, 'every copy of a branch gets the same distance');
  const stops = output.crossRetailerPlans.plans[0].stops;
  assert.deepEqual(stops.map(s => s.branchId), ['1', '2'], 'a plan shows its stops nearest first by the distance it shows');
  assert.ok(stops.every(s => s.distance.basis === 'driving' && s.distanceKm === s.distance.drivingKm));
  assert.equal(output.otherChain.stores[0].distance, undefined, 'chains outside the scope keep their own distance');
  const info = output.distanceInfo;
  assert.equal(info.basisRequested, 'auto');
  assert.equal(info.basisDelivered, 'driving');
  assert.equal(info.origin, 'geocoded');
  assert.equal('roundTripBasis' in info, false);
  assert.doesNotMatch(info.guidance, /ida e volta/);
  assert.doesNotMatch(info.guidance, /simulad|ambiente de testes/, 'real providers get no staging note');
  assert.equal(info.notice, undefined);
  assert.match(info.guidance, /de carro/);
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 4, 'a branch listed under two ids is routed once');
  assert.equal(store.usage('google', 'geocoding').day, 1);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(JSON.stringify(lines), /50030|-8\.06/, 'logs carry no origin');
  // The second search reuses the cached origin.
  await layer.apply('plan', {origin: {zipcode: '50030230'}}, planResult());
  assert.equal(store.usage('google', 'geocoding').day, 1);
});

test('only the closest branches per chain are routed and nearest-first lists follow driving order', async () => {
  const {layer, store} = layerWith({shortlist: 2, compute: async ({destinations}) => destinations.map(d => ({
    destinationId: d.id, status: 'ok', drivingMin: 5,
    // By road, the second-closest Pague Menos is nearer than the closest.
    drivingKm: d.id.startsWith('paguemenos@') && d.point.lat === condeBoaVista.lat ? 4.5 : d.straightLineKm * 1.2,
  }))});
  const output = await layer.apply('plan', {origin: {latitude: marcoZero.lat, longitude: marcoZero.lng}}, planResult());
  const stores = output.results[1].stores;
  assert.deepEqual(stores.map(s => s.branchId), ['2', '1', '3']);
  assert.deepEqual(stores.map(s => s.distance.basis), ['driving', 'driving', 'straight_line']);
  assert.equal(output.distanceInfo.origin, 'coordinates');
  assert.equal(store.usage('google', 'geocoding').day, 0);
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 3, 'two Pague Menos and one Drogasil branch');
});

test('when no driving provider answers, an explicit driving request gets the notice and straight-line results', async () => {
  const failing = async () => { throw new ProviderError('server'); };
  const asked = await layerWith({compute: failing}).layer.apply('plan', {origin: {zipcode: '50030-230'}, distanceBasis: 'driving'}, planResult());
  assert.equal(asked.distanceInfo.basisDelivered, 'straight_line');
  assert.equal(asked.distanceInfo.notice, unavailableNotice);
  assert.deepEqual(asked.distanceInfo.attempts.map(a => a.outcome), ['ok', 'server']);
  const store = asked.results[1].stores[0];
  assert.equal(store.distance.basis, 'straight_line');
  assert.equal(store.distanceKm, store.distance.straightLineKm);
  const silent = await layerWith({compute: failing}).layer.apply('plan', {origin: {zipcode: '50030-230'}}, planResult());
  assert.equal(silent.distanceInfo.basisDelivered, 'straight_line');
  assert.equal(silent.distanceInfo.notice, undefined, 'the default basis falls back silently');
  assert.match(silent.distanceInfo.guidance, /linha reta/);
});

test('a straight-line request makes no driving call', async () => {
  let called = 0;
  const {layer} = layerWith({compute: async () => { called++; return []; }});
  const output = await layer.apply('plan', {origin: {zipcode: '50030-230'}, distanceBasis: 'straight_line'}, planResult());
  assert.equal(called, 0);
  assert.equal(output.distanceInfo.basisDelivered, 'straight_line');
  assert.equal(output.distanceInfo.notice, undefined);
});

test('without a geocoded origin each chain keeps its own straight-line distance', async () => {
  const {layer} = layerWith({geocode: async () => { throw new ProviderError('auth'); }});
  const output = await layer.apply('plan', {origin: {zipcode: '50030-230'}, distanceBasis: 'driving'}, planResult());
  assert.equal(output.distanceInfo.origin, 'retailer_supplied');
  assert.equal(output.distanceInfo.notice, unavailableNotice);
  const drogasil = output.results[0].tables[0].rows[0].store;
  assert.equal(drogasil.distanceKm, 1.711);
  assert.deepEqual(drogasil.distance, {basis: 'straight_line', provider: 'retailer', straightLineKm: 1.711, trafficApplied: false, origin: 'retailer_supplied'});
});

test('reply text names the kind of distance for each stop', () => {
  assert.equal(describeDistance({basis: 'driving', drivingKm: 2.44, drivingMin: 6.2}), '2,4 km de carro, cerca de 7 min');
  assert.equal(describeDistance({basis: 'straight_line', straightLineKm: 1.307}), '1,3 km em linha reta');
  const stop = {retailerId: 'paguemenos', name: 'Pague Menos 1', address: {street: 'Rua 1', number: '1'}, pickups: []};
  const plan = {objective: 'both', stopCount: 1, totalBRL: 5, stops: [stop]};
  const without = itineraryText({plans: [plan]});
  assert.doesNotMatch(without, /de carro|cerca de|km/);
  assert.match(itineraryText({plans: [{...plan, stops: [{...stop, distanceKm: 1.307}]}]}), /Rua 1, 1 \(1,3 km em linha reta\)/,
    'without the distance layer a stop shows the straight line the retailer reported');
  const withDriving = itineraryText({plans: [{...plan, stops: [{...stop, distance: {basis: 'driving', drivingKm: 2.44, drivingMin: 6.2}}]}]});
  assert.match(withDriving, /Pague Menos 1 — Rua 1, 1 \(2,4 km de carro, cerca de 7 min\)/);
  assert.doesNotMatch(withDriving, /ida e volta/);
  assert.match(withDriving, /1 loja, subtotal estimado de R\$\s5,00\./);
});

test('a refused Google request keeps the reason code and returns its units', async () => {
  const blocked = {error: {code: 403, message: 'Requests from 2604:a880::1 are blocked.', status: 'PERMISSION_DENIED',
    details: [{'@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_IP_ADDRESS_BLOCKED', domain: 'googleapis.com'}]}};
  const {fetch} = fakeFetch(() => response(blocked, {status: 403}));
  const store = new MemoryStore();
  const alerts = [];
  const chain = createDistanceChain({store, budgets, alert: (...args) => alerts.push(args), providers: [googleRoutes({apiKey: 'k', fetch})]});
  const answer = await chain.driving(marcoZero, destinationsFor([condeBoaVista, derby]));
  assert.equal(answer.provider, null);
  assert.equal(answer.attempts[0].outcome, 'auth');
  assert.equal(answer.attempts[0].detail, 'HTTP 403 API_KEY_IP_ADDRESS_BLOCKED');
  assert.equal(answer.attempts[0].units, 0);
  assert.doesNotMatch(JSON.stringify(answer.attempts), /2604/, 'the message with addresses is dropped');
  assert.deepEqual(store.usage('google', 'routes_matrix_essentials'), {day: 0, month: 0});
  assert.deepEqual(alerts, [['auth_failed', 'google', 'HTTP 403 API_KEY_IP_ADDRESS_BLOCKED']]);
  // A server error may have been computed, so its units stay counted.
  const failing = fakeFetch(() => response({}, {status: 503}));
  const counted = createDistanceChain({store, budgets, providers: [googleRoutes({apiKey: 'k', fetch: failing.fetch})]});
  assert.equal((await counted.driving(marcoZero, destinationsFor([condeBoaVista]))).attempts[0].units, 1);
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 1);
  const denied = fakeFetch(() => response({status: 'REQUEST_DENIED', error_message: 'This IP, site or mobile application is not authorized to use this API key. Request received from IP address 2604:a880::1, with empty referer'}));
  await assert.rejects(googleGeocoder({apiKey: 'k', fetch: denied.fetch}).geocodeCep('50030230', 1000),
    error => error.kind === 'auth' && error.notBilled && error.detail === 'REQUEST_DENIED API_KEY_IP_ADDRESS_BLOCKED');
  const disabled = fakeFetch(() => response({status: 'REQUEST_DENIED', error_message: 'This API project is not authorized to use this API.'}));
  await assert.rejects(googleGeocoder({apiKey: 'k', fetch: disabled.fetch}).geocodeCep('50030230', 1000),
    error => error.detail === 'REQUEST_DENIED SERVICE_DISABLED');
});

test('tool descriptions offer distanceBasis and no longer promise straight-line distances', async () => {
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport} = await import('@modelcontextprotocol/sdk/inMemory.js');
  const {createServer} = await import('../src/server.js');
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  const client = new Client({name: 'distance-check', version: '1'});
  await client.connect(clientSide);
  const {tools} = await client.listTools();
  const plan = tools.find(tool => tool.name === 'plan_purchase');
  assert.doesNotMatch(plan.description, /straight-line distances/);
  assert.match(plan.description, /distanceInfo\.guidance/);
  for (const name of ['plan_purchase', 'find_nearby_stock', 'pharmacy_stores', 'pharmacy_stock']) {
    assert.deepEqual(tools.find(tool => tool.name === name).inputSchema.properties.distanceBasis.enum, ['auto', 'driving', 'straight_line'], name);
  }
  await client.close();
});

test('the planning pass ranks by driving distance and the final pass reuses the same Google answer', async () => {
  let calls = 0;
  const {layer, store} = layerWith({shortlist: 2, compute: async ({destinations}) => {
    calls++;
    return destinations.map(d => ({destinationId: d.id, status: 'ok', drivingMin: 5,
      drivingKm: d.id.startsWith('paguemenos@') && d.point.lat === condeBoaVista.lat ? 4.5 : d.straightLineKm * 1.2}));
  }});
  const args = {origin: {latitude: marcoZero.lat, longitude: marcoZero.lng}};
  const planned = await layer.apply('plan', args, {results: planResult().results}, {planning: true});
  const stores = planned.results[1].stores;
  assert.equal(planned.distanceInfo, undefined);
  assert.deepEqual(stores.map(s => s.branchId), ['1', '2', '3'], 'the planner, not this pass, orders its options');
  const byId = Object.fromEntries(stores.map(s => [s.branchId, s]));
  assert.equal(byId['1'].rankKm, 4.5);
  assert.ok(byId['2'].rankKm < byId['1'].rankKm, 'closer by car ranks first');
  assert.ok(byId['3'].rankKm > 4.5, 'a branch outside the shortlist ranks after the routed ones');
  assert.equal(byId['3'].distance.basis, 'straight_line');
  assert.equal(byId['2'].distanceKm, 3.1, 'distanceKm stays as the retailer reported it');
  const final = await layer.apply('plan', args, planned);
  assert.equal(calls, 1);
  assert.equal(final.results[1].stores.find(s => s.branchId === '2').rankKm, undefined);
  assert.equal(final.distanceInfo.basisDelivered, 'driving');
  assert.equal(store.usage('google', 'routes_matrix_essentials').day, 3);
});

test('simulated routes answer without a vendor or budget, only outside production', async () => {
  const production = distanceConfig({DISTANCE_PROVIDERS: 'simulated'});
  assert.equal(production.enabled, false);
  assert.deepEqual(production.unknownProviders, ['simulated']);
  const staging = distanceConfig({DISTANCE_PROVIDERS: 'simulated', FARMAFARO_ENVIRONMENT: 'staging'});
  assert.deepEqual(staging.providers, ['simulated']);
  assert.throws(() => distanceConfig({DISTANCE_PROVIDERS: 'simulated', FARMAFARO_ENVIRONMENT: 'stagin'}), /production or staging/);
  const chain = createDistanceChain({providers: [simulatedRoutes()], store: null, budgets: staging.budgets});
  const answer = await chain.driving(marcoZero, [{id: 'a', point: marcoZero, straightLineKm: 2}]);
  assert.equal(answer.provider, 'simulated');
  assert.deepEqual(answer.elements.map(e => [e.status, e.drivingKm, Math.round(e.drivingMin)]), [['ok', 3, 7]]);
  assert.equal(answer.attempts[0].units, 0);
});

test('staging geocodes a CEP with Google and simulates the routes', async () => {
  let geocodes = 0;
  const fetch = async url => {
    assert.match(String(url), /maps\.googleapis\.com\/maps\/api\/geocode/, 'only geocoding reaches Google');
    geocodes++;
    return new Response(JSON.stringify({status: 'OK', results: [{geometry: {location: marcoZero}, types: ['postal_code']}]}));
  };
  const service = await buildDistanceService({env: {DISTANCE_PROVIDERS: 'simulated', FARMAFARO_ENVIRONMENT: 'staging',
    GOOGLE_MAPS_API_KEY: 'k'}, store: new MemoryStore(), fetch, directory: async () => new Map([['1964', condeBoaVista]])});
  const output = await service.layer.apply('plan', {origin: {zipcode: '50030-230'}}, planResult());
  assert.equal(geocodes, 1);
  assert.equal(output.distanceInfo.provider, 'simulated');
  assert.equal(output.distanceInfo.geocodedBy, 'google');
  const stop = output.results[0].tables[0].rows[0].store;
  assert.equal(stop.distance.basis, 'driving');
  assert.equal(stop.distance.provider, 'simulated');
  assert.match(output.distanceInfo.guidance, /^Este é o ambiente de testes do FarmaFaro: as distâncias de carro desta resposta são simuladas/);
  assert.match(output.distanceInfo.guidance, /não busque distâncias em outras fontes/);
});
