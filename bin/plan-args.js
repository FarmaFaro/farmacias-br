import {parseArgs} from 'node:util';
import {tableLabel} from '../src/named-baskets.js';
import {shoppingItems} from 'paguemenos-cli/plan';

export const planUsage='farmacias plan "medicamento A" "medicamento B" [--retailer ID | --retailers ID,ID] (--cep CEP | --lat LAT --lon LON) [--brand-only A] [--include-generics B] [--quantity A=2] [--offer A=rede:caixa@vendedor] [--store nearest | --expand]';

export function coordinateArgs(argv) {
  const args=[];
  for (let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if (['--lat','--lon'].includes(arg) && /^-\d+(?:\.\d+)?$/.test(argv[i+1] ?? '')) {
      args.push(arg+'='+argv[++i]);
    } else args.push(arg);
  }
  return args;
}

export function planArgs(argv) {
  const {values:v,positionals}=parseArgs({args:coordinateArgs(argv),allowPositionals:true,options:{
    retailer:{type:'string'},retailers:{type:'string'},cep:{type:'string'},lat:{type:'string'},lon:{type:'string'},
    store:{type:'string'},expand:{type:'boolean'},json:{type:'boolean'},
    ...Object.fromEntries(['quantity','sku','offer','brand','generic','brand-only','include-generics'].map(name=>[name,{type:'string',multiple:true}])),
  }});
  if(v.cep!==undefined && (v.lat!==undefined || v.lon!==undefined)) throw Error('Informe apenas uma origem.');
  const origin=v.cep!==undefined ? {zipcode:v.cep} : {
    latitude:v.lat?.trim()?Number(v.lat):NaN,longitude:v.lon?.trim()?Number(v.lon):NaN,
  };
  const scoped=[],bare=[];
  for (const choice of v.sku ?? []) {
    const match=/^([A-Z]+)=([a-z]+):(\d+)(?:@([^\s@]{1,100}))?$/i.exec(choice);
    if (match) scoped.push(match); else bare.push(choice);
  }
  const items=shoppingItems(positionals,{...v,sku:bare});
  const byLabel = new Map(items.map((item,i)=>[tableLabel(i),item]));
  const retailers = v.retailers?.split(',').map(s=>s.trim());
  const single = v.retailer ?? (retailers?.length === 1 ? retailers[0] : undefined);
  for(const [,label,id,sku,seller] of scoped) {
    const line=byLabel.get(label.toUpperCase());
    if(!line || line.selectedSkus?.[id]) throw Error('Seleção de SKU inválida para '+label+'.');
    line.selectedSkus={...line.selectedSkus,[id]:sku};
    if (seller) line.sellers={...line.sellers,[id]:seller};
  }
  for (const choice of v.offer ?? []) {
    const match = /^([A-Z]+)=([a-z]+):(\d+)(?:@([^\s@]{1,100}))?$/i.exec(choice);
    const line = match && byLabel.get(match[1].toUpperCase());
    if (!line || line.sku || line.selectedSkus) throw Error('Oferta inválida ou repetida.');
    const [, , id, sku, seller] = match;
    line.chosenRetailer=id;
    line.selectedSkus={[id]:sku};
    if (seller) line.sellers={[id]:seller};
  }
  const lines = items.map(({sku,sellerId,...line}) => {
    if (sellerId && !single) throw Error('Indique a rede da oferta escolhida.');
    return {...line,...(sku && {selectedSku:sku}),...(sellerId && {sellers:{[single]:sellerId}})};
  });
  return {origin,items:lines,retailer:v.retailer,retailers,store:v.store,expandSearch:v.expand};
}
