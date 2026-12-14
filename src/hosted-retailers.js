import {execFile} from 'node:child_process';
import {distanceBasis} from './distance/text.js';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {z} from 'zod';
import {getProductsBySku, productInfo, searchProducts} from 'drogaraia-cli';
import {retailer as saoJoao} from 'saojoao-cli';
import {getProduct, request, schemas, searchCatalog, suggestTerms} from './index.js';
import {catalogRow, providers} from './providers.js';

const run=promisify(execFile);
const siblings={
  drogaraia:{name:'Droga Raia',entry:new URL('../bin/drogaraia.js',import.meta.resolve('drogaraia-cli')), evidence:'branch_quantity'},
  saojoao:{name:'Farmácias São João',entry:new URL('./cli.js',import.meta.resolve('saojoao-cli')), evidence:'fulfillment_quote'},
};
export const directoryRetailers=['drogasil','paguemenos','drogariasaopaulo','drogaraia','saojoao'];
const sku=z.string().regex(/^[1-9]\d{0,14}$/);
const zipcode=z.string().regex(/^\d{5}-?\d{3}$/).optional();
const coordinates=z.strictObject({latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180)}).optional();
const format=value=>({structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]});
const entries=Object.keys(siblings);
const operations=['search','product','info','compare','stores','stock','plan'];
const lookup=z.strictObject({retailer:z.enum(entries),operation:z.enum(operations),
  query:z.string().trim().min(1).max(150).optional(),items:z.array(z.strictObject({sku,quantity:z.number().int().min(1).max(1000).default(1)})).min(1).max(20).optional(),
  zipcode,coordinates,limit:z.number().int().min(1).max(50).optional()});

async function siblingLookup(args) {
  const {retailer,operation,items=[],query,limit}=args;
  if(args.zipcode && args.coordinates)throw Error('Escolha CEP ou coordenadas.');
  const needsOrigin=['stock','plan','stores'].includes(operation);
  if(needsOrigin && !args.zipcode && !args.coordinates)throw Error('Informe uma origem para esta consulta.');
  const bySku=['product','stock','plan'].includes(operation);
  if(bySku && (!items.length || (operation==='stock' && items.length!==1)))throw Error('Informe os SKUs desta rede.');
  if(!bySku && operation!=='stores' && (!query || query.startsWith('-')))throw Error('Informe o nome ou SKU.');
  const argv=[fileURLToPath(siblings[retailer].entry),operation,...(bySku?items.map(i=>i.sku):operation==='stores'?[]:[query]),'--json'];
  if(needsOrigin || operation==='compare'){
    if(args.zipcode)argv.push('--cep',args.zipcode);
    if(args.coordinates)argv.push('--lat='+args.coordinates.latitude,'--lon='+args.coordinates.longitude);
  }
  if(operation==='plan')items.forEach((i,n)=>argv.push('--quantity',String.fromCharCode(65+n)+'='+i.quantity));
  if(operation==='stock'){
    if(args.includeAll)argv.push('--all');else argv.push('--min-qty',String(items[0].quantity));
    if(args.expandSearch)argv.push('--expand');
    if(args.maxBranches)argv.push('--max-branches',String(args.maxBranches));
  }
  if(operation==='search')argv.push('--limit',String(limit??15));
  let stdout;
  try {({stdout}=await run(process.execPath,argv,{timeout:90_000,maxBuffer:8*1024*1024}));}
  catch(error){if(error.code===3 && error.stdout?.trim())stdout=error.stdout;else return {retailer,status:'source_failed'};}
  const data=JSON.parse(stdout);
  return {retailer,operation,checkedAt:new Date().toISOString(),...(operation==='stock' && {evidence:siblings[retailer].evidence}),data};
}

const raiaRow = hit => catalogRow(hit, 'Droga Raia', 'https://www.drogaraia.com.br', productInfo(hit));
const catalogs = {...providers, saojoao:saoJoao, drogaraia:{
  async search(query, page, limit) {
    const {hits} = await searchProducts(query, {page:page - 1, hitsPerPage:limit});
    return hits.map(raiaRow);
  },
  async product(sku) {
    return (await getProductsBySku([sku])).filter(Boolean).map(raiaRow);
  },
  async byGtin(gtin) {
    const {hits} = await searchProducts(gtin, {hitsPerPage:100});
    return hits.filter(hit => String(hit.eanCode) === gtin).map(raiaRow);
  },
}};
const catalogId = z.enum(directoryRetailers);
const catalogSelection = {
  retailer:catalogId.optional(),
  retailers:z.array(catalogId).min(1).max(directoryRetailers.length)
    .refine(ids => new Set(ids).size === ids.length, 'Rede repetida').optional(),
};
const catalogSchemas = {
  search:schemas.search.safeExtend(catalogSelection),
  product:schemas.product.safeExtend({retailer:catalogId}),
  suggest:schemas.suggest.safeExtend(catalogSelection),
};

function pageQuote(quote,offset=0,limit=20) {
  if(!quote.branches)return quote;
  return {...quote,totalBranches:quote.branches.length,branches:quote.branches.slice(offset,offset+limit),
    nextOffset:offset+limit<quote.branches.length?offset+limit:null};
}

export function hostedTools(registry,{queue,owner,edition,descriptions,toolReply}) {
  const direct=edition==='direct' && Boolean(queue);
  const allowed=direct?[...directoryRetailers,'panvel']:[...directoryRetailers];
  const ids=z.enum(allowed);
  const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:true};
  const handlers = {
    search:args => searchCatalog(args, catalogs, undefined, catalogSchemas.search, directoryRetailers),
    product:args => getProduct(args, catalogs, catalogSchemas.product),
    suggest:args => suggestTerms(args, catalogs, catalogSchemas.suggest),
  };
  for (const [name, handler] of Object.entries(handlers)) {
    registry.registerTool('pharmacy_' + name, {description:descriptions[name],inputSchema:catalogSchemas[name],annotations},
      async args => toolReply(name, args, await handler(args)));
  }
  registry.registerTool('pharmacy_retailers',{title:'Redes disponíveis',description:'List retailers available on this endpoint and their evidence.',inputSchema:schemas.retailers,annotations},async()=>{
    const base=await request('retailers',{});
    const retailers=[...base.filter(r=>allowed.includes(r.id)),...entries.map(id=>({id,retailer:siblings[id].name,stockEvidence:siblings[id].evidence,operations})),
      ...(direct?[{id:'panvel',retailer:'Panvel',stockEvidence:'pickup_quote',operations:['stock']}]:[])];
    return format({retailers});
  });
  registry.registerTool('pharmacy_chain_lookup',{title:'Consultar Raia ou São João',description:'Search products, look up a SKU, compare, read product information, find stores, check stock or plan a basket at Droga Raia or Farmácias São João. Use local SKUs for product, stock and plan.',inputSchema:lookup,annotations},
    async args=>format(await siblingLookup(args)));
  const stock=z.strictObject({retailer:z.enum([...allowed,'all']),sku:sku.optional(),skus:z.partialRecord(ids,sku).optional(),
    quantity:z.number().int().min(1).max(1000).optional(),zipcode,coordinates,...(direct?{radiusKm:z.number().positive().max(250).optional()}:{}),
    includeAll:z.boolean().optional(),expandSearch:z.boolean().optional(),maxBranches:z.number().int().min(3).max(30).optional(),distanceBasis})
    .refine(a=>Boolean(a.zipcode)!==Boolean(a.coordinates),'Informe CEP ou coordenadas.')
    .refine(a=>a.retailer==='all'?!!a.skus&&!a.sku:!!a.sku&&!a.skus,'Use sku para uma rede ou skus por rede para all.');
  registry.registerTool('pharmacy_stock',{title:'Consultar disponibilidade',description:'Check one retailer by its SKU or use all with a map of retailer-specific SKUs. Missing product identifiers are reported separately.'+
    (direct?' Panvel uses the service basket and returns a job ID. Read pharmacy_pickup_status until completed. radiusKm applies to Panvel.':''),
    inputSchema:stock,annotations:{...annotations,readOnlyHint:!direct}},async args=>{
    const all=args.retailer==='all';
    async function one(retailer){
      const itemSku=all?args.skus[retailer]:args.sku;
      if(!itemSku)return {retailer,status:'retailer_sku_required'};
      if(!all && args.radiusKm!==undefined && retailer!=='panvel')throw Error('Esta rede não oferece raio configurável.');
      if(retailer==='panvel'){
        if(args.maxBranches||args.includeAll||args.expandSearch)throw Error('Opção incompatível com retirada Panvel.');
        return {retailer,...queue.enqueue(owner,{sku:itemSku,quantity:args.quantity??1,zipcode:args.zipcode,coordinates:args.coordinates,radiusKm:args.radiusKm})};
      }
      const {skus,radiusKm,...base}=args;
      const input={...base,retailer,sku:itemSku};
      if(siblings[retailer]){
        if(retailer==='saojoao'&&(args.maxBranches||args.includeAll||args.expandSearch))throw Error('A rede oferece cotação de retirada.');
        return siblingLookup({...input,operation:'stock',items:[{sku:itemSku,quantity:args.quantity??1}]});
      }
      return request('stock',schemas.stock.parse(input));
    }
    if(!all){
      const value=await one(args.retailer);
      return !siblings[args.retailer] && args.retailer!=='panvel' ? toolReply('stock',args,value) : format(value);
    }
    return format({results:await Promise.all(allowed.map(async id=>{try{return await one(id);}catch{return {retailer:id,status:'source_failed'};}}))});
  });
  if(direct)registry.registerTool('pharmacy_pickup_status',{title:'Resultado da retirada Panvel',description:'Read only the signed-in shopper’s Panvel lookup. Poll queued or running jobs. Page branches using nextOffset.',
    inputSchema:z.strictObject({jobId:z.string().uuid(),offset:z.number().int().nonnegative().default(0),limit:z.number().int().positive().max(100).default(20)}),annotations},
    async ({jobId,offset,limit})=>format(pageQuote(queue.status(owner,jobId),offset,limit)));
}
