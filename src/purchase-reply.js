import {isDeepStrictEqual} from 'node:util';
import {compactPartnerAlternatives} from './named-baskets.js';
import {observationSources} from './monitoring.js';

// plan_purchase answers for MCP clients. The planner, the CLI and the HTTP API
// keep the complete result. Here each fact is written once.

// Catalog bookkeeping. The name, price, type, online stock and product page stay.
const catalogFields = ['retailer','retailerId','sourceUrl','categoryPaths','onlineStockSignal','isDefaultSeller','currency','ingredientEvidence'];
// Checkout bookkeeping inside a published address.
const addressFields = ['addressType','receiverName','addressId','isDisposable','country','geoCoordinates'];
// Facts about the branch, identical for every product offered there.
const pointFields = ['branch','address','distanceKm','distance','pickupHours','directoryBranchId','bannerSource'];
// Where and when the offers of one table were read. Often the same for all of them.
const sourceFields = ['seller','priceScope','matchBasis','observedAt'];

const omit = (value, fields) => Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key)));

function shortAddress(address) {
  if (!address || typeof address !== 'object') return address;
  return Object.fromEntries(Object.entries(omit(address,addressFields)).filter(([,part]) => part != null && part !== ''));
}

// distanceInfo names the provider once for the whole answer.
function shortDistance({provider, trafficApplied, ...distance}) {
  return {...distance, ...(trafficApplied && {trafficApplied})};
}

// Days with the same hours share one entry. dayOfWeek becomes a list of days.
export function groupHours(hours) {
  if (!Array.isArray(hours)) return hours;
  const groups = new Map();
  for (const {dayOfWeek, ...times} of hours) {
    const key = JSON.stringify(times);
    if (!groups.has(key)) groups.set(key, {dayOfWeek:[], ...times});
    groups.get(key).dayOfWeek.push(dayOfWeek);
  }
  return [...groups.values()];
}

// Every branch in the answer, including plan stops and option rows.
function shortPlaces(node) {
  if (Array.isArray(node)) return node.map(shortPlaces);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'rankKm').map(([key,value]) => {
    if (key === 'address') return [key, shortAddress(value)];
    if (key === 'distance' && value?.basis) return [key, shortDistance(value)];
    if (key === 'pickupHours') return [key, groupHours(value)];
    return [key, shortPlaces(value)];
  }));
}

// Offers at one chain usually share the same pickup points and delivery options.
// Each offer lists the ids; the chain's result holds the facts for each id.
function shortMethods(methods, shared) {
  const quotes = new Map();
  const add = (quote, list, id) => {
    const key = JSON.stringify([list,quote]);
    if (!quotes.has(key)) quotes.set(key, {...quote, [list]:[]});
    quotes.get(key)[list].push(id);
  };
  for (const method of methods) {
    const {pickupPointId, rankKm, ...quote} = method;
    if (method.channel !== 'pickup-in-point' || !pickupPointId) {
      // A delivery has no branch, so its empty branch fields say nothing.
      const option = Object.fromEntries(Object.entries(omit(method,['channel','rankKm'])).filter(([key,value]) =>
        value != null || !['pickupPointId',...pointFields].includes(key)));
      if (method.channel !== 'delivery') { quotes.set(quotes.size, {channel:method.channel, ...option}); continue; }
      const key = JSON.stringify(option);
      if (!shared.deliveries.has(key)) shared.deliveries.set(key, {deliveryOptionId:'entrega-'+(shared.deliveries.size+1), ...option});
      add({channel:'delivery'}, 'deliveryOptionIds', shared.deliveries.get(key).deliveryOptionId);
      continue;
    }
    if (!shared.points.has(pickupPointId)) shared.points.set(pickupPointId, {pickupPointId});
    const point = shared.points.get(pickupPointId);
    // The default source. Another source is a URL worth citing.
    if (quote.bannerSource === 'retailer_directory') delete quote.bannerSource;
    for (const field of pointFields) {
      if (!(field in quote)) continue;
      if (!(field in point)) point[field] = quote[field];
      // A value that differs from the branch's stays with this offer.
      if (isDeepStrictEqual(point[field], quote[field])) delete quote[field];
    }
    // The checkout's label for a pickup only repeats the point's own code.
    delete quote.service;
    add(quote, 'pickupPointIds', pickupPointId);
  }
  return [...quotes.values()];
}

function shortOffer(offer, shared) {
  const {itemName, closestQuotedPickup, methods, ...row} = omit(offer,catalogFields);
  return {...row, ...(itemName && itemName !== row.name && {itemName}),
    ...(closestQuotedPickup !== undefined && {closestPickupPointId:closestQuotedPickup?.pickupPointId ?? null}),
    ...(methods && {methods:shortMethods(methods,shared)})};
}

// Move a source field to the table when every offer in it has the same value.
function hoistSource(choices) {
  if (choices.length < 2) return {choices};
  const common = sourceFields.filter(field => choices.every(row => row[field] != null && row[field] === choices[0][field]));
  if (!common.length) return {choices};
  return {choices:choices.map(row => omit(row,common)),
    allChoices:Object.fromEntries(common.map(field => [field,choices[0][field]]))};
}

function shortTable(table, shared) {
  const result = {...table};
  for (const field of ['choices','candidates','comparisonOptions']) {
    if (Array.isArray(table[field])) result[field] = table[field].map(offer => shortOffer(offer,shared));
  }
  if (result.choices) Object.assign(result, hoistSource(result.choices));
  const offers = rows => rows?.map(({sku,sellerId}) => ({sku,sellerId}));
  if (table.verifiedChoices?.length && isDeepStrictEqual(offers(table.verifiedChoices),offers(table.choices))) delete result.verifiedChoices;
  return result;
}

function shortGroup(group, overall) {
  const {pickupPoints, ...result} = group.products ? compactPartnerAlternatives(group) : group;
  const points = new Map((pickupPoints ?? []).map(point => [point.pickupPointId,{...point}]));
  const shared = {points, deliveries:new Map()};
  if (result.tables) result.tables = result.tables.map(table => shortTable(table,shared));
  for (const field of ['products','items']) {
    if (Array.isArray(result[field])) result[field] = result[field].map(offer => shortOffer(offer,shared));
  }
  for (const field of ['checkout','purchase']) if (result[field]) result[field] = shortGroup(result[field]);
  // One chain can hold the best plan of the whole search.
  if (overall?.plans?.length && isDeepStrictEqual(result.pickupPlans?.plans,overall.plans)) {
    result.pickupPlans = {status:result.pickupPlans.status, sameAs:'crossRetailerPlans'};
  }
  return {...result, ...(points.size && {pickupPoints:[...points.values()]}),
    ...(shared.deliveries.size && {deliveryOptions:[...shared.deliveries.values()]})};
}

export function compactPurchaseReply(response) {
  const data = response.structuredContent;
  if (!data || !(data.results?.length || data.tables)) return response;
  const {results, ...answer} = data;
  const structuredContent = shortPlaces(results
    ? {...answer, results:results.map(group => shortGroup(group,data.crossRetailerPlans))} : shortGroup(data));
  observationSources.set(structuredContent, observationSources.get(data) ?? data);
  const full = JSON.stringify(data);
  return {...response, structuredContent, content:response.content.map(block =>
    block.type === 'text' && block.text === full ? {...block, text:JSON.stringify(structuredContent)} : block)};
}
