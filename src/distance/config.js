import {homedir} from 'node:os';
import {join} from 'node:path';

// Driving providers FarmaFaro knows how to call, in no particular order.
// DISTANCE_PROVIDERS sets the order. Straight line is always the last resort.
// "simulated" answers without a vendor and is refused in production.
export const knownProviders = ['google', 'simulated'];

export function environmentName(env = process.env) {
  return env.FARMAFARO_ENVIRONMENT || 'production';
}

// Chains whose branches get a shared-origin distance. The others keep the
// distance their own source reports, labelled as straight line.
export const distanceRetailers = ['drogasil', 'paguemenos', 'drogariasaopaulo'];

function count(env, name, fallback, {min = 0, max = Number.MAX_SAFE_INTEGER} = {}) {
  if (env[name] == null || env[name] === '') return fallback;
  const value = Number(env[name]);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

// Defaults stay below each vendor's free monthly amount, so a missing
// setting never allows paid usage. Google's free amounts on 2026-12-14:
// 10,000 Compute Route Matrix Essentials elements and 10,000 geocoding
// requests per billing account and month.
export function distanceConfig(env = process.env) {
  const names = String(env.DISTANCE_PROVIDERS ?? '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean);
  const allowed = name => knownProviders.includes(name) && !(name === 'simulated' && environmentName(env) === 'production');
  const providers = [...new Set(names.filter(allowed))];
  return {
    enabled: providers.length > 0,
    providers,
    unknownProviders: names.filter(name => !allowed(name)),
    google: {apiKey: env.GOOGLE_MAPS_API_KEY || null},
    dbPath: env.DISTANCE_DB || join(homedir(), '.local', 'share', 'farmafaro', 'distance.sqlite3'),
    shortlist: count(env, 'DISTANCE_SHORTLIST', 5, {min: 1, max: 10}),
    maxDestinations: count(env, 'DISTANCE_MAX_DESTINATIONS', 25, {min: 1, max: 25}),
    timeoutMs: count(env, 'DISTANCE_TIMEOUT_MS', 4000, {min: 500, max: 20000}),
    geocodeCacheDays: count(env, 'DISTANCE_GEOCODE_CACHE_DAYS', 30, {min: 0, max: 30}),
    budgets: {
      google: {
        routes_matrix_essentials: {
          day: count(env, 'DISTANCE_GOOGLE_MATRIX_PER_DAY', 280),
          month: count(env, 'DISTANCE_GOOGLE_MATRIX_PER_MONTH', 9000),
        },
        geocoding: {
          day: count(env, 'DISTANCE_GOOGLE_GEOCODE_PER_DAY', 90),
          month: count(env, 'DISTANCE_GOOGLE_GEOCODE_PER_MONTH', 2500),
        },
      },
    },
  };
}
