import {toLatLng} from './geo.js';

// A provider failure that should move the request to the next provider.
// kind: timeout, network, server, rate_limited, auth, bad_request, invalid_response.
export class ProviderError extends Error {
  constructor(kind, detail) {
    super(detail ? `${kind}: ${detail}` : kind);
    this.name = 'ProviderError';
    this.kind = kind;
  }
}

const ROUTES_URL = 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix';
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
// Google requires a field mask, and `status` must be in it or every element reads as OK.
const FIELD_MASK = 'originIndex,destinationIndex,status,condition,distanceMeters,duration,staticDuration,fallbackInfo';

function httpError(status) {
  if (status === 401 || status === 403) return new ProviderError('auth', 'HTTP ' + status);
  if (status === 429) return new ProviderError('rate_limited', 'HTTP 429');
  if (status >= 500) return new ProviderError('server', 'HTTP ' + status);
  return new ProviderError('bad_request', 'HTTP ' + status);
}

async function send(fetcher, url, init, timeoutMs) {
  let response;
  try {
    response = await fetcher(url, {...init, signal: AbortSignal.timeout(timeoutMs)});
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProviderError('timeout');
    throw new ProviderError('network', error?.cause?.code ?? error?.name);
  }
  if (!response.ok) throw httpError(response.status);
  try {
    return await response.json();
  } catch {
    throw new ProviderError('invalid_response', 'body is not JSON');
  }
}

function seconds(value) {
  const match = /^(\d+(?:\.\d+)?)s$/.exec(String(value ?? ''));
  return match ? Number(match[1]) : null;
}

function waypoint({lat, lng}) {
  return {waypoint: {location: {latLng: {latitude: lat, longitude: lng}}}};
}

// Compute Route Matrix, Essentials SKU (no traffic). One origin, one column per branch.
export function googleRoutes({apiKey, fetch: fetcher = globalThis.fetch}) {
  return {
    id: 'google',
    configured: Boolean(apiKey),
    supportsTraffic: false,
    batchLimits() { return {maxDestinations: 625}; },
    costUnits(destinationCount) { return [{sku: 'routes_matrix_essentials', units: destinationCount}]; },
    async compute({origin, destinations}, timeoutMs) {
      if (!apiKey) throw new ProviderError('auth', 'GOOGLE_MAPS_API_KEY is not set');
      const body = {
        origins: [waypoint(origin)],
        destinations: destinations.map(d => waypoint(d.point)),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
      };
      const rows = await send(fetcher, ROUTES_URL, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-goog-api-key': apiKey, 'x-goog-fieldmask': FIELD_MASK},
        body: JSON.stringify(body),
      }, timeoutMs);
      if (!Array.isArray(rows)) throw new ProviderError('invalid_response', 'expected an array of elements');
      const elements = new Map();
      for (const row of rows) {
        // JSON omits zero-valued fields, so a missing index means 0.
        const origin = row?.originIndex ?? 0;
        const index = row?.destinationIndex ?? 0;
        if (origin !== 0 || !Number.isSafeInteger(index) || index < 0 || index >= destinations.length || elements.has(index)) {
          throw new ProviderError('invalid_response', 'unexpected element index');
        }
        const id = destinations[index].id;
        if (row.status?.code) { elements.set(index, {destinationId: id, status: 'error'}); continue; }
        if (row.condition === 'ROUTE_NOT_FOUND') { elements.set(index, {destinationId: id, status: 'no_route'}); continue; }
        const meters = row.distanceMeters ?? 0;
        const duration = seconds(row.duration ?? '0s');
        if (row.condition !== 'ROUTE_EXISTS' || !Number.isFinite(meters) || meters < 0 || duration == null) {
          throw new ProviderError('invalid_response', 'element without a route');
        }
        elements.set(index, {
          destinationId: id, status: 'ok', drivingKm: meters / 1000, drivingMin: duration / 60,
          // Google computed this pair differently from what was asked.
          ...(row.fallbackInfo && {fallback: true}),
        });
      }
      if (elements.size !== destinations.length) throw new ProviderError('invalid_response', 'missing elements');
      return destinations.map((_, index) => elements.get(index));
    },
  };
}

// Geocoding API, restricted to a Brazilian postal code.
export function googleGeocoder({apiKey, fetch: fetcher = globalThis.fetch}) {
  return {
    id: 'google',
    configured: Boolean(apiKey),
    sku: 'geocoding',
    async geocodeCep(cep, timeoutMs) {
      if (!apiKey) throw new ProviderError('auth', 'GOOGLE_MAPS_API_KEY is not set');
      const url = new URL(GEOCODE_URL);
      url.searchParams.set('components', `postal_code:${cep}|country:BR`);
      url.searchParams.set('region', 'br');
      url.searchParams.set('key', apiKey);
      const data = await send(fetcher, url, {method: 'GET'}, timeoutMs);
      switch (data?.status) {
        case 'OK': {
          const point = toLatLng(data.results?.[0]?.geometry?.location);
          if (!point) throw new ProviderError('invalid_response', 'location outside Brazil or missing');
          return point;
        }
        case 'ZERO_RESULTS': return null;
        case 'OVER_QUERY_LIMIT': case 'OVER_DAILY_LIMIT': throw new ProviderError('rate_limited', data.status);
        case 'REQUEST_DENIED': throw new ProviderError('auth', data.status);
        case 'INVALID_REQUEST': throw new ProviderError('bad_request', data.status);
        default: throw new ProviderError('server', String(data?.status ?? 'no status'));
      }
    },
  };
}
