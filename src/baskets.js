import { agreeOnRetailPack, planPurchase, samePack } from 'drogasil-cli';
import { retailerBasket } from 'drogasil-cli/retailer-workflows';

export async function compareBaskets({items,retailers,zipcode,coordinates}, sources, plan = planPurchase) {
  // Collect the selected catalogs before choosing a presentation or requesting a quote.
  const origin = coordinates ?? { zipcode };
  const localPriceScope = coordinates ? 'verified_for_coordinates' : 'verified_for_cep';
  const anchors=new Map(), catalogs=new Map();
  const codes=[...new Set(items.map(item=>item.gtin))];
  for(const id of retailers) {
    const catalog=new Map();
    for(const gtin of codes) {
      try {
        const rows=(await sources[id].byGtin(gtin)).filter(r=>r.gtin===gtin && samePack(r,r));
        catalog.set(gtin,rows);
      } catch { catalog.set(gtin,null); }
    }
    catalogs.set(id,catalog);
  }
  for (const gtin of codes) {
    const packs = retailers.flatMap(id => (catalogs.get(id).get(gtin) ?? []).map(row => ({...row,retailer:id})));
    anchors.set(gtin, agreeOnRetailPack(packs));
  }
  const identities = items.map(({gtin,selectedPack}) => {
    if (!selectedPack) return anchors.get(gtin);
    const rows = catalogs.get(selectedPack.retailer)?.get(gtin);
    if (!rows) return {status:'source_failed'};
    const chosen = rows.filter(row => String(row.sku) === selectedPack.sku);
    if (!chosen.length) return {status:'selected_pack_unavailable'};
    return agreeOnRetailPack(chosen);
  });
  const results=[];
  for(const retailer of retailers) {
    const lines=[],pending=[];
    for(const [i,{gtin,quantity,sellers,selectedPack}] of items.entries()) {
      const rows=catalogs.get(retailer).get(gtin);
      const identity=identities[i];
      if (selectedPack && !identity.product) {
        pending.push({gtin, ...identity, selectedPack});
        continue;
      }
      if (rows?.length && identity.status === 'presentation_unconfirmed') {
        pending.push({gtin, status:identity.status, candidates:identity.candidates, question:identity.question});
        continue;
      }
      const offers=rows?.filter(row=>identity.product && samePack(identity.product,row) &&
        (selectedPack?.retailer !== retailer || String(row.sku) === selectedPack.sku) &&
        (!sellers?.[retailer] || row.sellerId===sellers[retailer]));
      if(offers?.length===1) lines.push({sku:offers[0].sku,sellerId:offers[0].sellerId,quantity});
      else pending.push({gtin,status:!rows?'source_failed':offers?.length?'choose_offer':'no_verified_pack',
        candidates:offers?.map(({sku,sellerId,seller})=>({sku,sellerId,seller}))??[]});
    }
    if(pending.length) { results.push({retailerId:retailer,status:'unresolved_items',pending});continue; }
    try {
      if(retailer==='drogasil') {
        // The barcode already fixes the SKU. A brand-only filter would discard
        // an exact generic pack before its branch inventory was checked.
        const data=await plan(lines.map(({sku,quantity})=>({query:sku,selectedSku:sku,quantity})),{origin});
        results.push({retailerId:retailer,status:data.status,priceScope:'catalog_reference',plan:data});
      } else {
        const data=await retailerBasket({retailer,items:lines,zipcode,coordinates},sources[retailer]);
        const verified = data.status === 'fulfillable' && data.items.every(item => item.priceScope === localPriceScope);
        results.push({...data, priceScope: verified ? localPriceScope : 'unconfirmed'});
      }
    } catch { results.push({retailerId:retailer,status:'source_failed'}); }
  }
  const ranked=results.filter(r=>r.priceScope === localPriceScope && Number.isFinite(r.estimatedProductTotalBRL))
    .sort((a,b)=>a.estimatedProductTotalBRL-b.estimatedProductTotalBRL);
  return {results,rankedProductSubtotals:ranked.map(({retailerId,estimatedProductTotalBRL})=>({retailerId,estimatedProductTotalBRL})),feesIncluded:false};
}
