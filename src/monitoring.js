import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createTransport, getEnvelopeEndpointWithUrlEncodedAuth, makeDsn } from '@sentry/core';

const release = 'farmacias-br@' + createRequire(import.meta.url)('../package.json').version;
const chains = new Map([
  ['Drogasil', 'drogasil'], ['Pague Menos', 'paguemenos'],
  ['Drogaria São Paulo', 'drogariasaopaulo'],
]);
const operations = new Set(['retailers', 'search', 'suggest', 'product', 'info', 'stores', 'compare', 'basket', 'baskets', 'snapshot', 'read_snapshot', 'stock', 'prices', 'get_medication_info',
  'plan_purchase', 'search_products', 'get_products', 'find_nearby_stock', 'compare_products',
  'compare_pharmacy_prices', 'collect_catalog_snapshot', 'read_catalog_snapshot', 'service', 'presentation_canary']);
const failures = new Set(['upstream_failure', 'lookup_miss', 'stock_unknown', 'catalog_incomplete', 'service_exit', 'handler_exception', 'timeout', 'canary_mismatch', 'pickup_unconfirmed', 'pickup_coverage_incomplete']);
const knownMiss = new Set(['no_reference', 'unknown_sku', 'unknown_gtin', 'no_match', 'no_exact_match', 'requested_brand_not_found', 'selected_presentation_unverified']);
const sourceProblems = new Set(['failed', 'source_failed', 'catalog_lookup_failed', 'location_lookup_failed',
  'generic_lookup_failed', 'reference_lookup_failed', 'lookup_failed']);
const incomplete = new Set(['incomplete_presentation', 'no_prices', 'unconfirmed_gtin', 'missing_gtin', 'presentation_unconfirmed', 'quantity_unverified']);
const clarifications = new Set(['ambiguous', 'choose_reference', 'presentation_options', 'conflicting_release',
  'needs_generic_preference', 'choose_manufacturer', 'needs_name_confirmation', 'requires_retailer', 'requires_cep', 'requires_origin', 'location_unconfirmed']);
const uuid = () => randomUUID().replaceAll('-', '');
export const releaseCheckMarker = 'farmacias-br/release-check';

function retailerId(value) {
  return chains.get(value) ?? ([...chains.values()].includes(value) ? value : 'all');
}

function queryShape(query) {
  if (typeof query !== 'string' || !query.trim()) return 'unspecified';
  if (/^\d+$/.test(query.trim())) return 'identifier';
  const text = query.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const flags = ['name'];
  if (/\d\s*(mg|mcg|ui|g)\b/.test(text)) flags.push('strength');
  if (/\b(comprimidos?|capsulas?|gotas?|solucao|tablets?|drops)\b/.test(text)) flags.push('form');
  if (/\b(liberacao|release|xr|sr|lp|retard)\b/.test(text)) flags.push('release');
  if (/\d\s*(?:ml|comprimidos?|capsulas?|tablets?)\b|\b(frasco|caixa)\b/.test(text)) flags.push('pack');
  return flags.join('.');
}

function outcome(row = {}) {
  const status = row.status ?? row.state ?? row.localStatus;
  if (sourceProblems.has(status) || row.failed?.length || row.isError) return 'upstream_failure';
  if (row.suggestionStatus === 'source_failed' || row.nationalStatus === 'source_failed' ||
      row.brazil?.lookupFailed || (status === 'partial' && row.issues?.length)) return 'upstream_failure';
  const offers = [row, ...(row.choices ?? []), ...(Array.isArray(row.products) ? row.products : []),
    ...(Array.isArray(row.items) ? row.items : [])];
  if (offers.some(option => option?.localStatus === 'lookup_failed' || option?.pickupVerification?.status === 'directory_failed')) return 'upstream_failure';
  // Another unidentified counter cannot undo a confirmed offer at the specific store.
  const unresolved = offers.filter(option => option?.pickupVerification?.status === 'incomplete' && option.pickupAtStore !== 'offered');
  if (unresolved.some(option => option.pickupAtStore === 'unconfirmed')) return 'pickup_unconfirmed';
  if (unresolved.length) return 'pickup_coverage_incomplete';
  if (row.suggestionStatus === 'suggestions') return 'clarification';
  if (knownMiss.has(status) || row.unknownSku === true) return 'lookup_miss';
  if (row.scope === 'nearest' && row.nearestStore) {
    const quantity = row.nearestStore.quantity;
    if (quantity == null) return 'stock_unknown';
    if (quantity === 0) return 'zero_stock';
    if (quantity < (row.minimumQuantity ?? 1)) return 'insufficient_stock';
  }
  if (row.expandedSearch?.partial || row.unknown?.length || status === 'stock_unknown' || row.coverage?.stockUnknown) return 'stock_unknown';
  if (['unverified','unknown'].includes(status)) return 'stock_unknown';
  if (!row.expandedSearch && row.coverage?.allZero) return 'zero_stock';
  if (status === 'unavailable') return 'unavailable';
  if (status === 'no_stock') return 'no_qualifying_stock';
  if (status === 'insufficient_stock' ||
      (row.unavailable?.length && !row.rows?.length)) return 'insufficient_stock';
  const disputedPack = offers.some(card => card?.packConflict) || row.unconfirmedProducts?.some(card => card.packConflict);
  if (disputedPack || incomplete.has(status)) return 'catalog_incomplete';
  if (clarifications.has(status)) return 'clarification';
  if (status === 'outside_local_directory') return 'outside_coverage';
  return 'ok';
}

function offerOutcome(offers, isCheckout) {
  const outcomes = offers.map(row => {
    if (isCheckout && row.localStatus === 'unavailable') return 'fulfillment_unavailable';
    return outcome({ ...row, status: row.localStatus });
  });
  if (outcomes.includes('upstream_failure')) return 'upstream_failure';
  if (outcomes.includes('pickup_unconfirmed')) return 'pickup_unconfirmed';
  const failure = outcomes.find(value => failures.has(value));
  if (failure) return failure;
  if (outcomes.includes('ok')) return 'ok';
  if (outcomes.every(value => value === outcomes[0])) return outcomes[0];
  return 'unavailable';
}

function branchInventoryOutcome(inventory, minimum) {
  if (inventory.status !== 'unavailable') return outcome(inventory);
  const coverage = inventory.coverage;
  if (!coverage?.checkedStores || coverage.unknownStores || coverage.unknownDistanceStores) return 'stock_unknown';
  // An expanded window may contain positive counts below the requested minimum.
  if ((!inventory.expanded && coverage.nearbyAllZero) || minimum === 1) return 'zero_stock';
  return 'no_qualifying_stock';
}

// The same subset can be retried for several sellers and appear in both the
// combined and per-chain plans. Count one incident per retailer and subset.
function pickupQuoteIssues(result, items = []) {
  const plans = result.crossRetailerPlans ? [result.crossRetailerPlans] :
    (result.results ?? [result]).map(row => row.pickupPlans);
  const issues = new Map();
  for (const plan of plans) for (const failure of plan?.lookupFailures ?? []) {
    const indices = [...new Set(failure.itemIndices)].sort((a,b) => a-b);
    if (!indices.length || !indices.every(i => Number.isSafeInteger(i) && i >= 0 && i < items.length)) continue;
    const retailer = retailerId(failure.retailerId);
    const key = JSON.stringify([retailer, indices]);
    const outcome = failure.reason === 'lookup_failed' ? 'upstream_failure' : 'pickup_unconfirmed';
    if (issues.get(key)?.outcome === 'upstream_failure') continue;
    issues.set(key, {operation:'pickup_quote', retailer, outcome,
      shape:indices.length === 1 ? queryShape(items[indices[0]].query) : 'joint'});
  }
  return [...issues.values()];
}

// Retain source outcomes for narrowed MCP answers without serializing the catalog.
export const observationSources = new WeakMap();

// One observation per basket line, retailer, or standalone lookup. The mapper
// only returns enumerated categories. No strings from source payloads pass through.
export function observations(operation, args, result) {
  result = observationSources.get(result) ?? result;
  if (operation.startsWith('pharmacy_')) operation = operation.slice(9);
  if (operation === 'plan') operation = 'plan_purchase';
  if (!operations.has(operation)) return [];
  const selected = args?.retailers?.length === 1 ? args.retailers[0] : undefined;
  const native = operation.includes('_') && !['plan_purchase','compare_pharmacy_prices'].includes(operation);
  const base = retailerId(args?.retailer ?? result.retailerId ?? selected ?? (native ? 'drogasil' : undefined));
  const rows = [];
  const add = (row, query, retailer = base) => rows.push({ operation, retailer, shape: queryShape(query), outcome: outcome(row) });
  function addTables(group, id) {
    for (const [i, table] of group.tables.entries()) {
      // Joint checkout deduplicates repeated offers and can return a different order.
      const choices = table.verifiedChoices ?? table.choices ?? [];
      const quoted = group.planningScope === 'whole_basket_fulfillment' && group.items?.filter(offer =>
        choices.some(choice => choice.sku === offer.sku && choice.sellerId === offer.sellerId));
      add(quoted?.length ? {...table, choices:quoted} : table, args.items?.[i]?.query, id);
    }
  }
  if (operation === 'get_products' && Array.isArray(result.products)) {
    for (const product of result.products) add({ status: product ? 'matches' : 'unknown_sku' }, '1');
  } else if (operation === 'snapshot' && Array.isArray(result.runs)) {
    for (const run of result.runs) add(run, undefined, retailerId(run.retailerId));
  } else if (result.tables?.length) {
    addTables(result,base);
  } else if (result.scope === 'whole_basket_per_retailer') {
    for (const row of result.results) {
      const id = retailerId(row.retailerId);
      if (row.tables?.length) addTables(row,id);
      else add(row, undefined, id);
    }
  } else if (result.checkedRetailers?.length) {
    for (const row of result.checkedRetailers) {
      const issue = result.issues?.find(issue => issue.retailer === row.retailer && sourceProblems.has(issue.status));
      add(issue ?? row, args.query, retailerId(row.retailer));
    }
  } else if (operation === 'info' && Array.isArray(result.retailers) && result.results) {
    for (const group of result.results) {
      for (const row of group.results) add(row, row.query, retailerId(group.retailerId));
    }
  } else if (result.results?.length) {
    result.results.forEach((row, i) => add(row, args.query ?? args.queries?.[i], row.retailerId ? retailerId(row.retailerId) : base));
  } else if (result.offers?.length) {
    const isCheckout = result.evidence === 'fulfillment_quote' || ['paguemenos','drogariasaopaulo'].includes(base);
    rows.push({ operation, retailer: base, shape: queryShape(args.sku), outcome: offerOutcome(result.offers, isCheckout) });
  } else {
    add(result, args.query ?? args.sku, result.retailerId ? retailerId(result.retailerId) : base);
  }
  if (operation === 'plan_purchase') rows.push(...pickupQuoteIssues(result, args.items));
  if (operation === 'stock' && result.branchInventory) {
    rows.push({ operation: 'branch_inventory', retailer: base, shape: queryShape(args.sku),
      outcome: branchInventoryOutcome(result.branchInventory, args.quantity ?? 1) });
  }
  return rows;
}

export function createMonitoring(dsn, { send = fetch, warn = message => console.error(message), intervalMs = 60000, journal = line => console.error(line),
  environment = process.env.FARMAFARO_ENVIRONMENT || 'production' } = {}) {
  if (!dsn) return null;
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(environment)) throw new Error('FARMAFARO_ENVIRONMENT must be a lowercase name such as staging');
  const parsed = makeDsn(dsn);
  if (!parsed || parsed.protocol !== 'https' || parsed.pass) throw new Error('Expected an HTTPS Sentry public client DSN');
  const url = getEnvelopeEndpointWithUrlEncodedAuth(parsed);
  const totals = new Map();
  let drops = 0;
  const transport = createTransport({ bufferSize: 32, recordDroppedEvent: () => { drops++; } }, async ({ body }) => {
    const response = await send(url, { method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope' },
      body, redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!response.ok && response.status !== 413) drops++;
    return { statusCode: response.status, headers: { 'retry-after': response.headers.get('retry-after'),
      'x-sentry-rate-limits': response.headers.get('x-sentry-rate-limits') } };
  });
  function submit(envelope) {
    // The SDK tracks transport failures and enforces Sentry's quota backoff.
    void Promise.resolve(transport.send(envelope)).catch(() => {});
  }
  function record(observation, releaseCheck = false) {
    const { operation, retailer, shape, outcome } = observation;
    const traffic = releaseCheck === true ? 'release_check' : 'unmarked';
    const key = JSON.stringify([operation, retailer, shape, outcome, traffic]);
    totals.set(key, (totals.get(key) ?? 0) + 1);
    if (!failures.has(outcome)) return;
    // A safe local record remains available to the operator during transport outages.
    journal(JSON.stringify({ event: 'farmacias.lookup_issue', release, ...observation, traffic }));
    const id = uuid();
    const fingerprint = ['farmacias-br', operation, retailer, outcome, shape];
    if (traffic === 'release_check') fingerprint.push(traffic);
    submit([{ event_id: id }, [[{ type: 'event' }, {
      event_id: id, timestamp: Date.now()/1000, platform: 'node', release, environment,
      level: ['service_exit','upstream_failure','timeout','handler_exception','canary_mismatch'].includes(outcome) ? 'error' : 'warning',
      message: 'FarmaFaro · ' + operation + ' · ' + outcome,
      fingerprint,
      tags: { operation, retailer, shape, outcome, traffic },
    }]]]);
  }
  function flushCounts() {
    const items = [];
    for (const [key, value] of totals) {
      const [operation, retailer, shape, outcome, traffic] = JSON.parse(key);
      const attributes = Object.fromEntries(Object.entries({ operation, retailer, shape, outcome, traffic, release, environment })
        .map(([k,v]) => [k, { type: 'string', value: v }]));
      items.push({ name: 'farmacias.lookup.outcomes', type: 'counter', value,
        timestamp: Date.now()/1000, trace_id: uuid(), attributes });
    }
    totals.clear();
    if (items.length) submit([{}, [[{ type: 'trace_metric', item_count: items.length,
      content_type: 'application/vnd.sentry.items.trace-metric+json' }, { version: 2, items }]]]);
    if (drops) { warn('FarmaFaro monitoring: ' + drops + ' dropped delivery units'); drops = 0; }
  }
  function observe(operation, args, result, releaseCheck, errorOutcome) {
    try {
      for (const entry of observations(operation, args, result)) {
        record(errorOutcome ? { ...entry, outcome: errorOutcome } : entry, releaseCheck);
      }
    } catch { drops++; }
  }
  const timer = setInterval(flushCounts, intervalMs);
  timer.unref();
  return {
    async run(operation, args, handler, releaseCheck = false) {
      let result;
      try { result = await handler(); }
      catch (error) {
        const timedOut = ['TimeoutError','AbortError'].includes(error?.name) ||
          ['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT'].includes(error?.cause?.code);
        observe(operation, args, {}, releaseCheck, timedOut ? 'timeout' : 'handler_exception');
        throw error;
      }
      observe(operation, args, result?.structuredContent ?? result ?? {}, releaseCheck);
      return result;
    },
    canary(passed, kind) {
      const shape = ['release','pack','form'].includes(kind) ? kind : 'unspecified';
      record({ operation: 'presentation_canary', retailer: 'drogasil', shape, outcome: passed ? 'ok' : 'canary_mismatch' }, true);
    },
    panvelPause(reason) { record({ operation:'panvel_queue', retailer:'Panvel', shape:reason, outcome:'upstream_failure' }); },
    // A rejected key or a spent budget for a driving-distance provider.
    distanceIssue(kind, provider) { record({ operation:'distance_provider', retailer:provider, shape:kind, outcome:'upstream_failure' }); },
    serviceExit(releaseCheck = false) { record({ operation: 'service', retailer: 'all', shape: 'unspecified', outcome: 'service_exit' }, releaseCheck); },
    async close() { clearInterval(timer); flushCounts(); return await transport.flush(4500); },
  };
}
