import {distanceRetailers} from './config.js';
import {haversineKm, normalizeCep, placeCoordinates, toLatLng} from './geo.js';
import {ProviderError} from './google.js';

export const distanceBases = ['auto', 'driving', 'straight_line'];

export const unavailableNotice = 'A distância de carro está temporariamente indisponível. As distâncias abaixo são em linha reta.';

const round = (value, digits = 3) => Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null;

// Requested origin, in the shapes the tools accept.
export function requestedOrigin(args) {
  const origin = args.origin ?? (args.coordinates ? args.coordinates : args.zipcode ? {zipcode: args.zipcode} : null);
  if (!origin) return null;
  if (origin.zipcode != null) {
    const cep = normalizeCep(origin.zipcode);
    return cep ? {cep} : null;
  }
  const point = toLatLng(origin);
  return point ? {point} : null;
}

// Objects that describe one branch or pickup point and carry the distance the
// chain reported. The same place can appear many times in one result.
function placeKey(node, retailerId) {
  const id = node.branchId ?? node.id ?? node.pickupPointId;
  return id == null ? null : retailerId + ':' + id;
}

function collectPlaces(value, fallbackRetailer) {
  const places = new Map();
  const lists = [];
  function walk(node, retailerId, path) {
    if (Array.isArray(node)) {
      node.forEach(child => walk(child, retailerId, path));
      // Only lists the source already ordered nearest first are re-ranked.
      // A plan's stops are always nearest first, so the shown order follows
      // the shown distances.
      if (node.length > 1 && node.every(child => child && typeof child === 'object' && !Array.isArray(child) && 'distanceKm' in child)) {
        const km = node.map(child => child.distanceKm);
        if (/(^|\.)stops$/.test(path) || km.every((value, i) => Number.isFinite(value) && (i === 0 || value >= km[i - 1]))) lists.push(node);
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    const retailer = typeof node.retailerId === 'string' ? node.retailerId : retailerId;
    if ('distanceKm' in node && retailer && distanceRetailers.includes(retailer)) {
      const key = placeKey(node, retailer);
      if (key) {
        if (!places.has(key)) places.set(key, {key, retailerId: retailer, id: String(node.branchId ?? node.id ?? node.pickupPointId),
          nodes: [], featured: false, point: null, reportedKm: null});
        const place = places.get(key);
        place.nodes.push(node);
        place.point ??= placeCoordinates(node);
        if (place.reportedKm == null && Number.isFinite(node.distanceKm)) place.reportedKm = node.distanceKm;
        if (/(^|\.)(stops|closestQuotedPickup|fixedStore)$/.test(path)) place.featured = true;
      }
    }
    for (const [name, child] of Object.entries(node)) {
      if (child && typeof child === 'object') walk(child, retailer, path + '.' + name);
    }
  }
  walk(value, fallbackRetailer, '');
  return {places: [...places.values()], lists};
}

// The same branch can appear under two ids, such as a pickup-point id and a
// branch number. Branches at the same point share one route.
function pointKey(place) {
  return place.point ? place.retailerId + '@' + place.point.lat.toFixed(5) + ',' + place.point.lng.toFixed(5) : null;
}

function shortlist(allPlaces, k, max) {
  const unique = new Map();
  for (const place of allPlaces) {
    if (place.straightLineKm == null) continue;
    const existing = unique.get(place.pointKey);
    if (!existing) unique.set(place.pointKey, {...place});
    else existing.featured ||= place.featured;
  }
  const places = [...unique.values()];
  const chosen = new Set();
  const byRetailer = new Map();
  for (const place of places) {
    if (!byRetailer.has(place.retailerId)) byRetailer.set(place.retailerId, []);
    byRetailer.get(place.retailerId).push(place);
  }
  for (const group of byRetailer.values()) {
    group.sort((a, b) => a.straightLineKm - b.straightLineKm);
    group.slice(0, k).forEach(place => chosen.add(place));
  }
  // Branches the answer names as stops also get a driving distance.
  for (const place of places) if (place.featured && place.straightLineKm != null) chosen.add(place);
  return [...chosen].sort((a, b) => Number(b.featured) - Number(a.featured) || a.straightLineKm - b.straightLineKm).slice(0, max);
}

// Staging's simulated distances are labelled as such. Without this line,
// Claude may replace them with directions from another source.
export const simulatedGuidance = 'Este é o ambiente de testes do FarmaFaro: as distâncias de carro desta resposta são simuladas a partir da linha reta. Mostre-as como vieram, diga uma vez que são simuladas e não busque distâncias em outras fontes.';

function guidanceText({basisDelivered, drivingPlaces, straightPlaces, provider}) {
  const parts = [];
  if (drivingPlaces && provider === 'simulated') parts.push(simulatedGuidance);
  if (drivingPlaces) parts.push('Para cada filial com distance.basis igual a driving, informe a distância de carro em quilômetros com uma casa decimal e o tempo em minutos arredondado para cima, por exemplo “2,4 km de carro, cerca de 7 min”.');
  if (straightPlaces || basisDelivered === 'straight_line') parts.push('Para cada filial com distance.basis igual a straight_line, diga que a distância é em linha reta.');
  return parts.join(' ');
}

// Applies the distance chain to one tool result. Returns a new object; the
// original stays untouched so a failure here can fall back to it.
export function createDistanceLayer({config, chain, geocoders, store, directory, log = () => {}, alert = () => {}}) {
  async function originPoint(requested, attempts) {
    if (requested.point) return {point: requested.point, source: 'coordinates'};
    const key = 'cep:' + requested.cep;
    const maxAge = config.geocodeCacheDays * 86400_000;
    const cached = store?.cachedOrigin(key, maxAge);
    if (cached) return {point: {lat: cached.lat, lng: cached.lng}, source: 'geocoded', geocodedBy: cached.provider, cached: true};
    for (const geocoder of geocoders) {
      if (geocoder.configured === false) { attempts.push({provider: geocoder.id, step: 'geocode', outcome: 'not_configured'}); continue; }
      if (!store) { attempts.push({provider: geocoder.id, step: 'geocode', outcome: 'budget_store_unavailable'}); continue; }
      const reservation = store.reserve(geocoder.id, geocoder.sku, 1, config.budgets?.[geocoder.id]?.[geocoder.sku]);
      if (!reservation.ok) {
        attempts.push({provider: geocoder.id, step: 'geocode', outcome: 'budget_exhausted', detail: geocoder.sku + ' ' + reservation.period});
        alert('budget_exhausted', geocoder.id);
        continue;
      }
      const started = Date.now();
      try {
        const point = await geocoder.geocodeCep(requested.cep, config.timeoutMs);
        attempts.push({provider: geocoder.id, step: 'geocode', outcome: point ? 'ok' : 'not_found', units: 1, ms: Date.now() - started});
        if (!point) continue;
        if (config.geocodeCacheDays > 0) store.rememberOrigin(key, point, geocoder.id);
        return {point, source: 'geocoded', geocodedBy: geocoder.id};
      } catch (error) {
        const kind = error instanceof ProviderError ? error.kind : 'invalid_response';
        if (error?.notBilled) store.refund(reservation);
        attempts.push({provider: geocoder.id, step: 'geocode', outcome: kind, ...(error?.detail && {detail: error.detail}),
          units: error?.notBilled ? 0 : 1, ms: Date.now() - started});
        if (kind === 'auth') alert('auth_failed', geocoder.id, error?.detail);
      }
    }
    return null;
  }

  async function locate(places, attempts) {
    const missing = places.filter(place => !place.point && place.retailerId === 'drogasil');
    if (!missing.length || !directory) return;
    try {
      const positions = await directory();
      for (const place of missing) place.point = positions.get(place.id) ?? null;
    } catch {
      attempts.push({provider: 'drogasil_directory', step: 'coordinates', outcome: 'source_failed'});
    }
  }

  // A shopping request is measured twice: before the planner chooses stops,
  // so it can rank them by driving distance, and when the answer is labelled.
  // Both passes share one context per request, so each branch is sent to the
  // driving provider at most once.
  const contexts = new WeakMap();

  async function measure(operation, args, data) {
    const requested = requestedOrigin(args);
    if (!requested) return null;
    const fallbackRetailer = args.retailer ?? (operation === 'find_nearby_stock' ? 'drogasil' : undefined);
    const {places, lists} = collectPlaces(data, fallbackRetailer);
    if (!places.length) return null;
    let context = contexts.get(args);
    if (!context) {
      context = {attempts: [], known: new Map(), sent: new Set(), origin: undefined, provider: null, started: Date.now()};
      contexts.set(args, context);
    }
    if (context.origin === undefined) context.origin = await originPoint(requested, context.attempts);
    const {origin} = context;
    if (origin) {
      await locate(places, context.attempts);
      for (const place of places) {
        place.straightLineKm = place.point ? haversineKm(origin.point, place.point) : null;
        place.pointKey = pointKey(place);
      }
    }
    const basisRequested = distanceBases.includes(args.distanceBasis) ? args.distanceBasis : 'auto';
    if (origin && basisRequested !== 'straight_line') {
      const wanted = shortlist(places, config.shortlist, config.maxDestinations).filter(place => !context.sent.has(place.pointKey));
      if (wanted.length) {
        for (const place of wanted) context.sent.add(place.pointKey);
        const answer = await chain.driving(origin.point, wanted.map(place => ({id: place.pointKey, point: place.point, straightLineKm: place.straightLineKm})));
        context.attempts.push(...answer.attempts);
        if (answer.provider) {
          context.provider ??= answer.provider;
          for (const element of answer.elements) if (element.status === 'ok') context.known.set(element.destinationId, element);
        }
      }
    }
    return {places, lists, basisRequested, context};
  }

  function annotate(places, context, planning) {
    // Branches outside the routed shortlist rank after the farthest routed
    // branch of their chain, in straight-line order.
    const farthest = new Map();
    for (const place of places) {
      const driving = place.pointKey && context.known.get(place.pointKey);
      if (driving) farthest.set(place.retailerId, Math.max(farthest.get(place.retailerId) ?? 0, driving.drivingKm));
    }
    let drivingPlaces = 0, straightPlaces = 0;
    for (const place of places) {
      const driving = place.pointKey ? context.known.get(place.pointKey) : undefined;
      const straight = place.straightLineKm ?? place.reportedKm;
      const distance = driving ? {
        basis: 'driving', provider: context.provider, straightLineKm: round(straight), drivingKm: round(driving.drivingKm),
        drivingMin: round(driving.drivingMin, 1), trafficApplied: false, ...(driving.fallback && {computedDifferently: true}),
      } : {
        basis: 'straight_line', provider: place.straightLineKm != null ? 'straight_line' : 'retailer',
        straightLineKm: round(straight), trafficApplied: false,
        ...(place.straightLineKm == null && {origin: 'retailer_supplied'}),
      };
      driving ? drivingPlaces++ : straightPlaces++;
      const rankKm = driving ? driving.drivingKm : place.straightLineKm == null ? null :
        farthest.has(place.retailerId) ? farthest.get(place.retailerId) + place.straightLineKm : place.straightLineKm;
      for (const node of place.nodes) {
        node.distance = distance;
        if (planning) {
          // The planner ranks branches by rankKm; distanceKm stays as the retailer reported it.
          if (rankKm != null) node.rankKm = round(rankKm);
        } else {
          delete node.rankKm;
          node.distanceKm = driving ? round(driving.drivingKm) : (place.straightLineKm != null ? round(place.straightLineKm) : node.distanceKm);
        }
      }
    }
    return {drivingPlaces, straightPlaces};
  }

  return {
    // planning: annotate rankKm for the planner and leave the labels for the final pass.
    async apply(operation, args, result, {planning = false} = {}) {
      if (!config.enabled || !result || typeof result !== 'object') return result;
      const data = structuredClone(result);
      const measured = await measure(operation, args, data);
      if (!measured) return result;
      const {places, lists, basisRequested, context} = measured;
      const {drivingPlaces, straightPlaces} = annotate(places, context, planning);
      if (planning) return data;
      // Nearest-first lists: shortlisted branches by driving distance, the rest after them by straight line.
      for (const list of lists) {
        const rank = node => node.distance?.basis === 'driving' ? [0, node.distance.drivingKm] : [1, node.distance?.straightLineKm ?? Infinity];
        list.sort((a, b) => { const [x, y] = [rank(a), rank(b)]; return x[0] - y[0] || x[1] - y[1]; });
      }
      const {origin, attempts} = context;
      const basisDelivered = drivingPlaces ? 'driving' : 'straight_line';
      const info = {
        basisRequested, basisDelivered, provider: drivingPlaces ? context.provider : 'straight_line',
        origin: origin ? origin.source : 'retailer_supplied',
        ...(origin?.geocodedBy && {geocodedBy: origin.geocodedBy}),
        shortlistPerRetailer: config.shortlist, drivingPlaces, straightLinePlaces: straightPlaces,
        trafficRequested: false, trafficApplied: 'none', attempts,
        guidance: guidanceText({basisDelivered, drivingPlaces, straightPlaces, provider: drivingPlaces ? context.provider : null}),
        ...(basisRequested === 'driving' && !drivingPlaces && {notice: unavailableNotice}),
      };
      log({event: 'farmafaro.distance', operation, basisRequested, basisDelivered, provider: info.provider, origin: info.origin,
        places: places.length, drivingPlaces, attempts: attempts.map(({provider, step, outcome, detail, units, ms}) => ({provider, step, outcome, detail, units, ms})),
        ms: Date.now() - context.started});
      contexts.delete(args);
      return {...data, distanceInfo: info};
    },
  };
}
