import {z} from 'zod';
import {planPurchase, resolveMedication} from 'drogasil-cli';
import {quoteChosenOffers,quoteShoppingList,shoppingSource} from 'paguemenos-cli/plan';
import {fixedStoreSource} from 'paguemenos-cli/compare';
import {crossRetailerPlans,numberedOffers} from 'paguemenos-cli/pickup-plans';
import {providers} from './providers.js';
import {basketGenericOutcomes} from './basket-generics.js';
import {basketCoverage, expandedBranches, scopeExpansion} from './stock-coverage.js';
import {distanceBasis} from './distance/text.js';
import {drivingRanks, planningDistances} from './distance/index.js';
export {basketCoverage} from './stock-coverage.js';
import {nameChoices, choiceFollowup, retailerQuestion} from './name-choices.js';

const allRetailers = Object.keys(providers);

export function tableLabel(index) {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label;
  }
  return label;
}

function selectedRetailers({retailer, retailers}) {
  return retailers ?? (retailer ? [retailer] : allRetailers);
}

const retailerId = z.enum(allRetailers);
const sku = z.string().regex(/^\d+$/);
const origin = z.union([
  z.strictObject({zipcode:z.string().regex(/^\d{5}-?\d{3}$/).refine(s=>!/^0+-?0+$/.test(s))}),
  z.strictObject({latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180)}),
]);
const item = z.object({
  query:z.string().trim().min(1).describe('Copy this item as worded by the shopper, including form, release, dose and box size. Keep those words on a change of location or generic consent.'),
  quantity:z.number().int().positive().optional(),
  chosenRetailer:retailerId.optional().describe('Retailer of an offer the shopper picked from optionTables. Restricts this item to that retailer.'),
  selectedSku:sku.optional(), selectedSkus:z.partialRecord(retailerId,sku).optional()
    .describe('Previously selected by the shopper at that retailer. Generic consent or a candidate returned by the catalog is not a selection.'),
  sellers:z.partialRecord(z.enum(['paguemenos','drogariasaopaulo']), z.string().trim().min(1).max(100)).optional()
    .describe('Seller of the previously chosen offer, keyed by its retailer.'),
  includeGenerics:z.boolean().optional(), genericOnly:z.boolean().optional(), brand:z.string().trim().min(1).optional(),
});

export const purchaseSchema = z.strictObject({
  retailer:retailerId.optional(), retailers:z.array(retailerId).min(1).max(3).optional(),
  origin, items:z.array(item).min(1), store:z.literal('nearest').optional(),
  focus:z.literal('plans').optional().describe('Use for a shopping list asking only for itineraries, fewest stops or lowest basket total. Omit when the shopper wants product options or tables.'),
  expandSearch:z.boolean().optional().describe('Use after the user accepts the wider search.'),
  distanceBasis,
}).superRefine((args,ctx)=>{
  const ids=selectedRetailers(args);
  const issue=(message,path)=>ctx.addIssue({code:'custom',message,path});
  if (args.retailer && args.retailers) issue('Use retailer ou retailers.', ['retailers']);
  if (new Set(ids).size!==ids.length) issue('Rede repetida.', ['retailers']);
  if (args.store && args.expandSearch) issue('A consulta a uma filial fixa não admite ampliação.', ['store']);
  for (const [i,line] of args.items.entries()) {
    const path=['items',i];
    if (line.genericOnly && (line.brand || line.includeGenerics===false))
      issue('Preferências de marca e genérico incompatíveis.', path);
    if (line.chosenRetailer && (!line.selectedSkus?.[line.chosenRetailer] || Object.keys(line.selectedSkus).length !== 1))
      issue('Vincule a escolha a uma única oferta da rede indicada.', [...path,'chosenRetailer']);
    if (line.selectedSku && line.selectedSkus) issue('Escolha uma apresentação por item em cada farmácia.',path);
    for (const id of Object.keys(line.sellers ?? {})) {
      const single = ids.length === 1 && (line.selectedSku || /^\d+$/.test(line.query));
      if (!ids.includes(id) || !(line.selectedSkus?.[id] || single))
        issue('Vincule a oferta à apresentação escolhida na mesma rede.', [...path,'sellers',id]);
    }
    if (Object.keys(line.selectedSkus ?? {}).some(id=>!ids.includes(id))) issue('A apresentação escolhida pertence a outra farmácia.',path);
  }
});

function localItems(items,id) {
  return items.map(({selectedSkus,selectedSku,sellers,chosenRetailer,...line})=>{
    if (chosenRetailer && chosenRetailer !== id) return {...line,excludedBySelection:true};
    const chosen=selectedSkus?.[id] ?? selectedSku;
    return {...line,...(sellers?.[id] && {sellerId:sellers[id]}),...(chosen && {selectedSku:chosen}),...(/^\d+$/.test(line.query) && selectedSkus?.[id] && {query:chosen})};
  });
}

async function planAtRetailer(id,items,{origin,store,expandSearch,includeBranchChoices,fixedOffers,rankStores},source=providers[id]) {
  if (id==='drogasil') return planPurchase(items,{origin,store,expandSearch,includeBranchChoices,confirmBrands:true,rankStores});
  if (fixedOffers) return quoteChosenOffers(id,source,items,origin.zipcode ?? origin);
  const lines=items.map(({selectedSku,quantity=1,...rest})=>({...rest,sku:selectedSku,quantity}));
  const result = await quoteShoppingList(id,source,lines,origin.zipcode ?? origin,undefined,{store,expandSearch,includeBranchChoices});
  if (!result.checkout) return result;
  const {checkout, ...inventory} = result;
  if (inventory.stockEvidence === 'retailer_branch_snapshot') return result;
  const {branchChoices, ...summary} = inventory;
  return {...checkout,purchase:summary,coverage:inventory.coverage};
}

// Different products frequently quote the same pickup points. Keep every quote
// with its fee, and include the address of each pickup point only once.
export function compactPartnerAlternatives(result) {
  if (result.planningScope !== 'one_pack_alternatives') return result;
  const {products, tables, ...summary} = result;
  const pickupPoints = new Map();
  const choices = products.map(product => {
    const {sku, gtin, sellerId, seller, name, type, currentPrice, listPrice, currency,
      productUrl, priceScope, observedAt, localStatus, requestedQuantity, matchBasis} = product;
    const methods = product.methods.map(method => {
      if (method.channel !== 'pickup-in-point' || !method.pickupPointId) return method;
      const {pickupPointId, branch, address, distanceKm, ...quote} = method;
      if (!pickupPoints.has(pickupPointId)) pickupPoints.set(pickupPointId, {pickupPointId, branch, address, distanceKm});
      return {...quote, pickupPointId};
    });
    return {sku, gtin, sellerId, seller, name, type, currentPrice, listPrice, currency,
      productUrl, priceScope, observedAt, localStatus, requestedQuantity, matchBasis,
      ...(product.manufacturer && {manufacturer:product.manufacturer}),
      ...(product.role && {role:product.role}),
      ...(product.fulfillmentReason && {fulfillmentReason:product.fulfillmentReason}),
      ...(product.pickupVerification && {pickupVerification:product.pickupVerification}),
      ...(product.pickupAtStore && {pickupAtStore:product.pickupAtStore}),
      branchQuantity:null, closestPickupPointId:product.closestQuotedPickup?.pickupPointId ?? null, methods};
  });
  return {...summary, tables:tables.map(table => ({...table, choices})), pickupPoints:[...pickupPoints.values()]};
}

function withCatalogMisses(retailerId, result, items) {
  const misses = [];
  for (const [item, table] of (result.tables ?? []).entries()) {
    if (!['no_match','no_reference','requested_brand_not_found'].includes(table.status)) continue;
    const requested = items[item];
    if (!requested) continue;
    const name = /^\d+$/.test(requested.query) ? 'Item '+(item+1) : requested.query;
    misses.push({item, retailerId, name, reason:table.status, branchStock:'unverified'});
  }
  return misses.length ? {...result, catalogMisses:misses} : result;
}

async function planBasket(args,{resolve=resolveMedication, plan:customPlan, clarify=nameChoices, providers:retailersById=providers}={}) {
  const {items,retailer}=args;
  const requestedRetailers = selectedRetailers(args);
  const eligible = (line,id) => !line.chosenRetailer || line.chosenRetailer === id;
  const ids = requestedRetailers.filter(id => items.some(line => eligible(line,id)));
  const sources = new Map();
  const storeEvidence = (id, result) => sources.get(id)?.withStoreEvidence?.(result) ?? result;
  // Drogasil chooses its branches inside planPurchase; rankStores gives it the driving rank.
  const rankStores = drivingRanks(args);
  const plan = customPlan ?? (async (id,lines,options) => {
    if (!sources.has(id)) {
      const source = shoppingSource(retailersById[id]);
      sources.set(id, options.store && id !== 'drogasil'
        ? fixedStoreSource(id, source, options.origin.zipcode ?? options.origin, options.store) : source);
    }
    const result = await planAtRetailer(id,lines,id === 'drogasil' ? {...options,rankStores} : options,sources.get(id));
    return storeEvidence(id,result);
  });
  if (ids.length > 1 && items.some(line => line.selectedSku ||
      (/^\d+$/.test(line.query) && ids.some(id => eligible(line,id) && !line.selectedSkus?.[id])))) {
    return {status:'requires_retailer', question:retailerQuestion, results:[]};
  }
  for (const [index, line] of items.entries()) {
    if (line.chosenRetailer || line.selectedSku || ids.every(id => line.selectedSkus?.[id]) || /^\d+$/.test(line.query)) continue;
    const choices = await clarify(line.query);
    if (!choices.length) continue;
    const followup = query => ({...args, items:items.map((item, i) => i === index ? {...item, query} : item)});
    const scope = retailer ? {retailer} : {retailers:ids};
    const resolution = choiceFollowup(choices, 'plan_purchase', followup, {
      ...scope, query:line.query, resumePurchase:{index, request:args},
    });
    return {status:'needs_name_confirmation', label:tableLabel(index), ...resolution, results:[]};
  }
  const localArgs = args.expandSearch && ids.length > 1
    ? {...args, expandSearch:false} : args;
  const planPickups = items.length > 1 && !localArgs.expandSearch;
  const quoteSubset = (id,indices,chosen) => chosen ? plan(id,chosen,{...localArgs,fixedOffers:true}) :
    plan(id,localItems(indices.map(i=>items[i]),id),localArgs);
  if (retailer) {
    let result = withCatalogMisses(retailer, await plan(retailer,localItems(items,retailer),localArgs), items);
    // Closest stops by driving distance when a provider answers. A no-op when distances are off.
    [result] = await planningDistances(args, [result]);
    const nativePartial = ['partial','unfilled'].includes(result.status);
    if (!planPickups || result.pendingBrands || (retailer === 'drogasil' && !nativePartial)) {
      if (!result.tables || retailer === 'drogasil') return result;
      return {...result,optionTables:numberedOffers([{...result,retailerId:retailer}],items)};
    }
    const {optionTables,...pickupPlans} = await crossRetailerPlans([{...result,retailerId:retailer}],items,quoteSubset);
    return storeEvidence(retailer,{...result,optionTables,pickupPlans});
  }

  const pendingBrands=[];
  for (const [i,line] of items.entries()) {
    if (line.chosenRetailer || line.includeGenerics!==undefined || line.brand || line.genericOnly || line.selectedSku ||
        ids.every(id=>line.selectedSkus?.[id]) || /^\d+$/.test(line.query)) continue;
    const name=await resolve(line.query);
    if (name.kind==='brand') pendingBrands.push({label:tableLabel(i),name:name.name});
  }
  if (pendingBrands.length) return {status:'needs_generic_preference',pendingBrands,results:[]};

  async function lookup(id, options) {
    try {
      const includeBranchChoices=ids.length>1 && items.length>1 && !options.store && !options.expandSearch;
      const result=await plan(id,localItems(items,id),{...options,includeBranchChoices});
      return {...withCatalogMisses(id,result,items), retailerId:id};
    } catch {
      return {retailerId:id,status:'source_failed'};
    }
  }
  let results = await Promise.all(ids.map(id => lookup(id, localArgs)));
  let coverage = basketCoverage(results, args.store);
  const expandEligible = args.expandSearch && !localArgs.expandSearch && coverage.canExpand;
  if (expandEligible) {
    results = await Promise.all(results.map(result => result.coverage?.canExpand ? lookup(result.retailerId,args) : result));
    coverage = {...basketCoverage(results, args.store), canExpand:false};
  }
  // Closest stops by driving distance when a provider answers. A no-op when distances are off.
  results = await planningDistances(args, results);
  const expandedSearch = args.expandSearch ? expandedBranches(results, expandEligible) : null;
  if (expandedSearch) coverage = {...coverage,canExpand:false};
  const nativePartial = ids.length === 1 && ['partial','unfilled'].includes(results[0].status);
  const comparison = planPickups && (requestedRetailers.length > 1 || ids[0] !== 'drogasil' || nativePartial)
    ? await crossRetailerPlans(results,items,quoteSubset) : undefined;
  const summaries = await Promise.all(results.map(async ({branchChoices,...result}) => {
    const localComparison = ids.length === 1 ? comparison : comparison?.byRetailer?.[result.retailerId];
    const {optionTables:localTables,...pickupPlans} = localComparison ?? {};
    result = scopeExpansion(result,coverage.canExpand);
    return compactPartnerAlternatives(await storeEvidence(result.retailerId,{...result,...(localComparison && {pickupPlans})}));
  }));
  const completeRetailers=summaries.filter(r=>r.status==='complete' || r.status==='fulfillable' ||
    r.checkout?.status==='fulfillable' || r.pickupPlans?.status==='complete').map(r=>r.retailerId);
  const {byRetailer,optionTables,...overall} = comparison ?? {};
  return {scope:'whole_basket_per_retailer', checkedRetailers:ids, completeRetailers, coverage,
    ...(requestedRetailers.length !== ids.length && {requestedRetailers}),
    optionTables:optionTables ?? numberedOffers(results,items),
    results:summaries, ...(expandedSearch && {expandedSearch}), ...(requestedRetailers.length > 1 && comparison && {crossRetailerPlans:overall})};
}

export async function planSelectedBaskets(args, dependencies) {
  const data = await planBasket(args, dependencies);
  const genericOutcomes = basketGenericOutcomes(data, args.items, args.retailer);
  return genericOutcomes.length ? {...data, genericOutcomes} : data;
}

export const purchaseDescription =
  'Before the catalog responds, use only the medication names supplied by the shopper, including in progress messages. For authorized alternatives say “genéricos”. Name an ingredient or generic product only once the catalog identifies it for the requested brand and presentation. ' +
  'When referencePresentationQuestion is present, ask it with its named catalog source and wait for the pack choice. ' +
  'For local shopping and stock use plan_purchase once for the entire named basket after generic preferences are settled. Copy each product phrase from the shopping request, including words such as “comuns”, “sublingual” or “caixa com 30”. Changing location or generic consent keeps the original query for each item. This tool resolves all products and obtains the checkout quotes itself. Use genericOutcomes to report the authorized generic search for each item. Incomplete presentation evidence is a final finding for this search. A second comparison is unnecessary. Make it the first shopping call, including for a refresh or an item preference from a previous table. ' +
  'No pharmacy named or “qualquer uma” means all three: omit retailer and retailers. Use retailer only for a chain the shopper actually chose, and retailers for a chosen group. ' +
  'Keep that scope through clarification of pack size, dose, and generic preferences. A catalog used for clarification does not set the shopping scope. ' +
  'For “na minha loja mais próxima” set store to nearest and check one directory branch per selected chain. Use fixedStore for the branch identity and pickupAtStore for the outcome. A missing pickup offer at that store does not establish zero units. Once a fixed branch is checked, answer for it and finish. Check additional branches only if the shopper asks for them. For the nearest place offering pickup omit store. ' +
  'Use the manufacturer as supplied, including a short name such as “Prati”, when the shopper specifically requests it. On choose_manufacturer, ask which of the returned manufacturer names they mean. Preserve one item per requested medication, with brand choices and quantity. Number choices from optionTables across the selected retailers. On a reply like “A2, B1”, use the rows from the preceding answer before refreshing. For each picked row send its retailerId as chosenRetailer, original query and quantity, and its SKU in selectedSkus under that retailer. Include its sellerId in the corresponding sellers entry when present. Report a withdrawn choice and let the shopper choose again. ' +
  'For a multi-chain basket lead with a complete crossRetailerPlans plan, naming each store and what to pick up there. Empty completeRetailers only concerns each chain alone. For a request about itineraries alone, set focus=plans and present its reply. Every proposed trip needs a returned plan with the same items at each stop. The prices in an option table apply to individual offers. When two plans differ, show the savings and extra stops. Compare verified product subtotals. When a table says needsSelection, ask about its unresolved presentation before using those rows in a different plan. '+
  'When a basket is incomplete, use partialBasket to name the confirmed stops, state how many items they cover and explain the pending items by chain. Compare subtotals only when both trips cover the same items. For each catalogMisses entry, report only the requested presentation at that retailer. Its branch stock is unverified. Wait for the shopper to request another presentation before looking it up or quoting it. For a multi-chain result use every retailer result including failures. For one partner chain lead with pickupPlans for its verified stores. Compare fewest stores and lowest product subtotal. Report searchLimited or failed quotes as partial coverage. When one chain reports zero and another has unknown shelf stock, lead with the finding for each chain. If a checkout offers no pickup, say that the site offered no pickup. Quote branch quantities only from reported stock for that branch. A partner checkout confirms pickup of the requested packs. When a branch snapshot is present, include its observation time.';
