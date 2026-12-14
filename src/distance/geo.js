// One internal point type: {lat, lng}. Each source's own order is converted
// here and nowhere else.

const EARTH_RADIUS_KM = 6371.0088;
const radians = degrees => degrees * Math.PI / 180;

function valid(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

// Mainland Brazil and its ocean islands, with a margin.
export function inBrazil(point) {
  return Boolean(point) && point.lat >= -34.5 && point.lat <= 6 && point.lng >= -74.5 && point.lng <= -28;
}

function point(lat, lng) {
  const value = {lat: Number(lat), lng: Number(lng)};
  return valid(value.lat, value.lng) && inBrazil(value) ? value : null;
}

// Accepts {lat,lng}, {latitude,longitude}, or a VTEX geoCoordinates
// array, which is [longitude, latitude].
export function toLatLng(value) {
  if (!value) return null;
  if (Array.isArray(value)) return value.length === 2 ? point(value[1], value[0]) : null;
  if (typeof value !== 'object') return null;
  if (value.lat != null && value.lng != null) return point(value.lat, value.lng);
  if (value.latitude != null && value.longitude != null) return point(value.latitude, value.longitude);
  return null;
}

// Where a branch-like object keeps its position, in the formats the chains use.
export function placeCoordinates(node) {
  return toLatLng(node.coordinates) ?? toLatLng(node.address?.geoCoordinates) ??
    toLatLng(node.geoCoordinates) ?? toLatLng(node) ?? toLatLng(node.address);
}

export function haversineKm(a, b) {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, s)));
}

export function normalizeCep(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return /^\d{8}$/.test(digits) && !/^0+$/.test(digits) ? digits : null;
}
