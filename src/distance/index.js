import {listStores} from 'drogasil-cli';
import {createDistanceChain} from './chain.js';
import {distanceConfig} from './config.js';
import {toLatLng} from './geo.js';
import {googleGeocoder, googleRoutes} from './google.js';
import {createDistanceLayer} from './layer.js';
import {simulatedRoutes} from './simulated.js';
import {openSqliteStore} from './store.js';

export {distanceBases, unavailableNotice} from './layer.js';
export {distanceConfig} from './config.js';

// The service reports configuration problems and spent budgets here.
// server.js points it at Sentry; without Sentry it stays a log line.
let alertSink = null;
export function setDistanceAlertSink(sink) { alertSink = sink; }

const lastAlert = new Map();
function alert(kind, provider, detail) {
  const reason = /([A-Z][A-Z0-9_]+)$/.exec(String(detail ?? ''))?.[1];
  const shape = reason ? kind + ':' + reason : kind;
  const key = shape + ':' + provider;
  const now = Date.now();
  if (now - (lastAlert.get(key) ?? 0) < 60 * 60_000) return;
  lastAlert.set(key, now);
  console.error(JSON.stringify({event: 'farmafaro.distance_alert', kind, provider, ...(reason && {reason})}));
  try { alertSink?.(shape, provider); } catch {}
}

const log = line => console.error(JSON.stringify(line));

// Drogasil stock results name branches by id only; the directory has their coordinates.
function drogasilDirectory(list = listStores, ttlMs = 12 * 60 * 60_000) {
  let cached = null, loadedAt = 0, pending = null;
  return async () => {
    if (cached && Date.now() - loadedAt < ttlMs) return cached;
    pending ??= list().then(stores => {
      cached = new Map(stores.flatMap(store => {
        const point = toLatLng(store.address);
        return point ? [[String(store.id), point]] : [];
      }));
      loadedAt = Date.now();
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  };
}

export async function buildDistanceService({env = process.env, store, fetch = globalThis.fetch, directory} = {}) {
  const config = distanceConfig(env);
  if (!config.enabled) return null;
  if (config.unknownProviders.length) log({event: 'farmafaro.distance_config', unknownProviders: config.unknownProviders});
  if (store === undefined) {
    try { store = await openSqliteStore(config.dbPath); }
    catch (error) {
      // Without the counters no paid call is allowed; straight line still answers.
      store = null;
      log({event: 'farmafaro.distance_config', budgetStore: 'unavailable', reason: error?.code ?? error?.name});
    }
  }
  const byId = {google: () => googleRoutes({apiKey: config.google.apiKey, fetch}), simulated: () => simulatedRoutes()};
  const providers = config.providers.map(id => byId[id]());
  // A CEP needs a real point even when routes are simulated, so Google
  // geocodes whenever it is a provider or its key is set.
  const geocoders = config.providers.includes('google') || config.google.apiKey ? [googleGeocoder({apiKey: config.google.apiKey, fetch})] : [];
  const chain = createDistanceChain({providers, store, budgets: config.budgets, timeoutMs: config.timeoutMs, alert});
  const layer = createDistanceLayer({config, chain, geocoders, store, directory: directory ?? drogasilDirectory(), log, alert});
  return {config, store, layer};
}

let service;
// Before the planner chooses stops: rank branches by driving distance (rankKm).
// The final applyDistances call for the same args reuses these results.
export async function planningDistances(args, results) {
  try {
    service ??= buildDistanceService();
    const built = await service;
    if (!built) return results;
    return (await built.layer.apply('plan', args, {results}, {planning: true}))?.results ?? results;
  } catch (error) {
    log({event: 'farmafaro.distance', operation: 'plan', outcome: 'planning_failed', reason: error?.name});
    return results;
  }
}

// For drogasil-cli, which chooses branches inside planPurchase: given the
// stocked branches, returns their rankKm by id from the same per-request
// measurement. Returns null when distances are off; the planner then keeps
// Drogasil's straight-line order.
export function drivingRanks(args, retailerId = 'drogasil') {
  return async stores => {
    try {
      service ??= buildDistanceService();
      const built = await service;
      if (!built) return null;
      const results = [{retailerId, stores: stores.map(store => ({...store, retailerId}))}];
      const planned = await built.layer.apply('plan', args, {results}, {planning: true});
      const ranks = new Map();
      for (const store of planned?.results?.[0]?.stores ?? []) if (Number.isFinite(store.rankKm)) ranks.set(store.id, store.rankKm);
      return ranks;
    } catch (error) {
      log({event: 'farmafaro.distance', operation: 'plan', outcome: 'ranking_failed', reason: error?.name});
      return null;
    }
  };
}

export async function applyDistances(operation, args, result) {
  try {
    service ??= buildDistanceService();
    const built = await service;
    return built ? await built.layer.apply(operation, args, result) : result;
  } catch (error) {
    log({event: 'farmafaro.distance', operation, outcome: 'layer_failed', reason: error?.name});
    return result;
  }
}
