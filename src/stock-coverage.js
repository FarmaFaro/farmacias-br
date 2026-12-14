export function localCoverage(result) {
  return result.coverage ?? result.purchase?.coverage;
}

// A branch count and a pickup offer are independent observations. An offer can
// prevent widening even if that retailer's physical counts were all zero.
export function basketCoverage(results, fixed) {
  const windows = results.map(localCoverage);
  const incomplete = results.some(r => r.stockIncomplete || r.purchase?.stockIncomplete);
  const blocked = fixed || incomplete || windows.some(c => c?.expansionBlockedByCheckout);
  if (windows.length === 1 && windows[0]) {
    const coverage = windows[0];
    return blocked && coverage.canExpand ? {...coverage,canExpand:false} : coverage;
  }
  const known = windows.length > 0 && windows.every(c => Number.isInteger(c?.checkedStores) && c.checkedStores > 0);
  const stockUnknown = !known || incomplete || windows.some(c => c.stockUnknown !== false);
  const allZero = !stockUnknown && windows.every(c => c.allZero === true);
  return {checkedStores:known ? windows.reduce((sum,c) => sum + c.checkedStores,0) : null,
    radiusKm:known && windows.every(c => Number.isFinite(c.radiusKm))
      ? Math.min(...windows.map(c => c.radiusKm)) : null,
    allZero, stockUnknown, canExpand:!blocked && allZero && windows.some(c => c.canExpand === true)};
}

// Clients can read both the overall decision and each retailer's instructions.
export function scopeExpansion(result, allowed) {
  if (allowed) return result;
  if (result.coverage?.canExpand) result = {...result, coverage:{...result.coverage,canExpand:false}};
  if (result.purchase?.coverage?.canExpand) {
    result = {...result, purchase:{...result.purchase,coverage:{...result.purchase.coverage,canExpand:false}}};
  }
  return result;
}

// Keep the spelling of each published component, including shortened district names.
export function publishedAddress(address) {
  if (typeof address === 'string') return address.trim() || null;
  if (!address) return null;
  const parts = values => values.filter(v => v != null && String(v).trim() !== '');
  const city = parts([address.city, address.state ?? address.sgState]).join(' - ');
  return parts([address.street ?? address.addressLocal, address.number ?? address.addressNumber,
    address.neighborhood ?? address.district, city]).join(', ') || null;
}

function sumCounts(counts) {
  return counts.every(n => Number.isSafeInteger(n) && n >= 0) ? counts.reduce((sum,n) => sum+n,0) : null;
}

export function expandedBranches(results, attempted = false) {
  const local = results.map(localCoverage);
  const windows = results.map(group=>group.expandedSearch ?? group.purchase?.expandedSearch);
  if (!attempted && !windows.some(Boolean)) return null;
  const stores = windows.flatMap((window,index) =>
    (window?.stores ?? []).map(store=>{
      const address = publishedAddress(store.address);
      return {...store,retailerId:results[index].retailerId,...(address && {publishedAddress:address})};
    }));
  const inRange = stores.filter(store=>Number.isFinite(store.distanceKm) && store.distanceKm >= 0 && store.distanceKm <= 25);
  inRange.sort((a,b)=>a.distanceKm-b.distanceKm || a.retailerId.localeCompare(b.retailerId) || String(a.id).localeCompare(String(b.id)));
  const partial = inRange.length !== stores.length || results.some((group,index)=>
    windows[index] ? windows[index].partial : group.status==='source_failed' ||
      !(local[index]?.allZero && local[index].radiusKm >= 25));
  const checkedStores = sumCounts(results.map((group,index) => {
    if (windows[index]) return windows[index].checkedStores;
    // A larger local window proves zero inside 25 km, but counts stores outside it too.
    return local[index]?.radiusKm === 25 ? local[index].checkedStores : null;
  }));
  const totalStockedStores = partial ? null : sumCounts(windows.map(window => {
    if (!window) return 0;
    const total = window.totalStockedStores;
    return total >= window.stores.length && total <= window.checkedStores ? total : null;
  }));
  return {radiusKm:25, checkedStores, partial, totalStockedStores, stores:inRange.slice(0,10),
    advice:'Ligue para a filial antes de sair para confirmar o estoque.'};
}
